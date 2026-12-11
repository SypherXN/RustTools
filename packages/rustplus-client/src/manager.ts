import fs from "node:fs";
import RustPlus from "@liamcottle/rustplus.js";
import type { CompanionAuth, EntityType, RustPlusEvent } from "@rusttools/shared";
import { EventBus } from "./event-bus.js";
import { FcmListener, type FcmConfig, type ParsedFcmNotification } from "./fcm-listener.js";
import { getCompanionAuth } from "./fcm-status.js";
import { JobScheduler } from "./job-scheduler.js";
import { createNotificationService, type NotificationService } from "./notification-service.js";

export interface ServerCredentials {
  id: string;
  ip: string;
  port: number;
  playerId: string;
  playerToken: string;
  name: string;
  /** Companion relay server GUID. When present, ip/port are never dialled. */
  companionServerId?: string | null;
  companionAuth?: CompanionAuth;
}

export type ServerConnectionCredentials = Pick<
  ServerCredentials,
  "ip" | "port" | "playerId" | "playerToken"
> &
  Partial<Pick<ServerCredentials, "companionServerId" | "companionAuth">>;

export class RustPlusConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RustPlusConnectionError";
  }
}

const COMPANION_GUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ZERO_COMPANION_GUID = "00000000-0000-0000-0000-000000000000";
const PLAYER_TOKEN_MIN = -2_147_483_648; // signed int32
const PLAYER_TOKEN_MAX = 2_147_483_647;
const RELAY_HANDSHAKE_TIMEOUT_MS = 20_000;

function companionServerId(credentials: ServerConnectionCredentials): string | null {
  return credentials.companionServerId == null
    ? null
    : String(credentials.companionServerId).trim().toLowerCase();
}

function normalizePlayerToken(value: unknown): number {
  const raw = String(value).trim();
  if (!/^-?[0-9]+$/.test(raw)) {
    throw new RustPlusConnectionError("Rust+ player token must be a signed decimal integer");
  }
  const token = Number(raw);
  if (!Number.isSafeInteger(token) || token < PLAYER_TOKEN_MIN || token > PLAYER_TOKEN_MAX) {
    throw new RustPlusConnectionError("Rust+ player token is out of range");
  }
  return token;
}

/** Validate relay metadata before any socket is constructed. Never echoes secrets. */
function validateCompanionConnection(
  credentials: ServerConnectionCredentials,
  serverId: string,
  now = Date.now(),
): CompanionAuth {
  if (!COMPANION_GUID_PATTERN.test(serverId) || serverId === ZERO_COMPANION_GUID) {
    throw new RustPlusConnectionError("Invalid Rust+ companion server id");
  }
  const playerId = String(credentials.playerId).trim();
  if (!/^[0-9]{17}$/.test(playerId)) {
    throw new RustPlusConnectionError("Rust+ companion player id is invalid");
  }
  try {
    return getCompanionAuth({ companion: credentials.companionAuth }, playerId, now);
  } catch (error) {
    throw new RustPlusConnectionError(
      error instanceof Error ? error.message : "Rust+ companion auth is invalid",
    );
  }
}

/**
 * Build a Rust+ client for either the legacy ip:port protocol or the fixed
 * companion relay. Relay mode never falls back to ip:port.
 */
export function createRustPlusClient(
  credentials: ServerConnectionCredentials,
  now = Date.now(),
): InstanceType<typeof RustPlus> {
  const serverId = companionServerId(credentials);
  const playerToken = normalizePlayerToken(credentials.playerToken);
  if (serverId !== null) {
    const auth = validateCompanionConnection(credentials, serverId, now);
    try {
      return new RustPlus("", 0, credentials.playerId, playerToken, false, {
        serverId,
        authToken: auth.authToken,
      });
    } catch {
      throw new RustPlusConnectionError("Rust+ relay client setup failed");
    }
  }
  const ip = typeof credentials.ip === "string" ? credentials.ip.trim() : "";
  if (ip.length === 0) {
    throw new RustPlusConnectionError("Rust+ legacy server address is invalid");
  }
  if (
    !Number.isInteger(credentials.port) ||
    credentials.port < 1 ||
    credentials.port > 65535
  ) {
    throw new RustPlusConnectionError("Rust+ legacy server port is invalid");
  }
  return new RustPlus(ip, credentials.port, credentials.playerId, playerToken);
}

export interface EntityPairingPayload {
  serverId: string;
  entityId: number;
  entityType: EntityType;
  name: string;
}

export interface RustPlusManagerOptions {
  fcmConfigPath?: string;
  notificationService?: NotificationService;
  onFcmNotification?: (notification: ParsedFcmNotification) => void;
}

/**
 * Optional binding for a queued entity request. `serverId` makes the request
 * fail rather than run against whichever server is active when it is finally
 * sent; `signal` drops it if the caller cancels before the send (or a retry).
 */
export interface RustRequestTarget {
  serverId?: string;
  signal?: AbortSignal;
  /**
   * Connection epoch captured when the caller's evidence was gathered. Checked at every actual
   * send and retry, so an A -> B -> A selection (same server id again) is still rejected.
   */
  epoch?: number;
}

interface ActiveConnection {
  credentials: ServerCredentials;
  client: InstanceType<typeof RustPlus>;
  subscribedEntities: Set<number>;
}

const BASE_RECONNECT_MS = 5000;
const MAX_RECONNECT_DELAY_MS = 5 * 60 * 1000;
const WATCHDOG_INTERVAL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const MAP_REQUEST_TIMEOUT_MS = 90_000;
/** Serve last good Rust+ reads for up to 30 minutes when the socket is slow. */
const STALE_READ_MAX_MS = 30 * 60 * 1000;

/** Avoid hammering Rust+ when the UI and background jobs request the same data. */
const READ_CACHE_TTL_MS = {
  serverInfo: 60_000,
  // Keep team positions fresh enough to feel "live" on
  // the map while still de-duplicating bursts of concurrent requests.
  teamInfo: 10_000,
  map: 300_000,
  time: 30_000,
  teamChat: 30_000,
} as const;

/** Short TTL for entity reads — list endpoints hit many entities at once. */
const ENTITY_INFO_CACHE_TTL_MS = 8_000;

type ReadCacheKey = keyof typeof READ_CACHE_TTL_MS;

type CachedMap = {
  jpgImage?: Buffer;
  width?: number;
  height?: number;
  oceanMargin?: number;
  monuments?: Array<{ token?: string; x?: number; y?: number }>;
};

type RustPlusMessage = {
  response?: {
    error?: { error?: string };
    info?: unknown;
    teamInfo?: unknown;
    time?: unknown;
    map?: unknown;
    entityInfo?: unknown;
  };
};

function extractRustPlusErrorCode(err: unknown): string | null {
  if (typeof err === "string" && err.length > 0) return err;
  if (err instanceof Error && err.message.length > 0) return err.message;
  if (typeof err === "object" && err != null) {
    const direct = (err as { error?: unknown }).error;
    if (typeof direct === "string" && direct.length > 0) return direct;
    if (typeof direct === "object" && direct != null && "error" in direct) {
      const nested = (direct as { error?: unknown }).error;
      if (typeof nested === "string" && nested.length > 0) return nested;
    }
  }
  return null;
}

function normalizeRustPlusError(err: unknown, fallback: string): Error {
  const code = extractRustPlusErrorCode(err);
  if (code?.toLowerCase() === "rate_limit") {
    return new Error("Rust+ rate limit hit — wait a few seconds and try again.");
  }
  if (code) return new Error(code);
  return new Error(fallback);
}

/** Turn Rust+ camera subscribe errors into actionable UI text. */
export function formatCameraSubscribeError(err: unknown): string {
  const message =
    err instanceof Error
      ? err.message
      : typeof err === "object" && err != null && "error" in err
        ? String((err as { error?: unknown }).error ?? "")
        : "";

  if (/timeout/i.test(message)) {
    return (
      "Camera subscribe timed out. Check the camera ID, confirm the server owner ran " +
      "`cctvrender.enabled true` in the server console, and make sure no one else is viewing that camera in-game."
    );
  }

  const code = extractRustPlusErrorCode(err)?.toLowerCase() ?? "";

  if (code === "not_found") {
    return (
      "Camera not found. Check the ID, confirm the monument exists on this map, or ask the server owner to run " +
      "`cctvrender.enabled true` in the server console (CCTV streaming is off by default on most servers)."
    );
  }
  if (code === "busy" || code === "occupied" || code === "in_use") {
    return "That camera is already in use (in-game or another Rust+ client). Disconnect the other viewer first.";
  }
  if (code === "rate_limit") {
    return "Rust+ rate limit hit — wait a few seconds and try again.";
  }
  if (code.includes("disabled") || code.includes("cctv")) {
    return (
      "CCTV streaming is disabled on this server. The owner must run `cctvrender.enabled true` in the server console."
    );
  }

  const fallback = normalizeRustPlusError(err, "Camera subscribe failed").message;
  return fallback === "Camera subscribe failed"
    ? `${fallback} (no details from server — CCTV may be disabled; try \`cctvrender.enabled true\` on the server).`
    : fallback;
}

function withRustTimeout<T>(
  label: string,
  send: (callback: (message: RustPlusMessage) => void) => void,
  pick: (message: RustPlusMessage) => T,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      reject(new Error(`${label} timed out`));
    }, timeoutMs);

    send((message) => {
      // A late answer after the timeout (or a duplicate callback) must not reach `pick`: pickers
      // may write caches or emit events for a request that was already reported as failed.
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (message.response?.error) {
        reject(normalizeRustPlusError(message.response.error.error, `${label} failed`));
        return;
      }
      resolve(pick(message));
    });
  });
}

function isRetriableRustError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const lower = msg.toLowerCase();
  return lower.includes("rate limit") || lower.includes("timed out");
}

async function withRustRetry<T>(label: string, fn: () => Promise<T>, maxAttempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isRetriableRustError(err) || attempt === maxAttempts - 1) throw err;
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      console.warn(`[RustPlus] ${label} failed — retry ${attempt + 2}/${maxAttempts}`);
    }
  }
  throw lastErr;
}

export class RustPlusManager {
  readonly eventBus = new EventBus();
  readonly jobScheduler = new JobScheduler();
  readonly notifications: NotificationService;

  private connections = new Map<string, ActiveConnection>();
  private fcmListener: FcmListener | null = null;
  private fcmListening = false;
  private fcmNotificationHandler: ((notification: ParsedFcmNotification) => void) | null = null;
  private activeServerId: string | null = null;
  private readCache = new Map<ReadCacheKey, { at: number; value: unknown }>();
  private readInflight = new Map<ReadCacheKey, Promise<unknown>>();
  private entityInfoCache = new Map<number, { at: number; value: unknown }>();
  /** Rust+ websocket handles one request poorly when several are in flight. */
  private rustQueue: Array<{
    priority: number;
    run: () => Promise<void>;
    reject: (err: Error) => void;
  }> = [];
  private rustQueueDraining = false;
  /** Keep credentials so reconnect works after the socket entry is torn down. */
  private storedCredentials = new Map<string, ServerCredentials>();
  private subscribedEntitiesByServer = new Map<string, Set<number>>();
  private reconnectAttemptsByServer = new Map<string, number>();
  /** Keep ownership of a scheduled retry until its handshake finishes. */
  private reconnectTimersByServer = new Map<string, ReturnType<typeof setTimeout>>();
  private connectingByServer = new Map<string, AbortController>();
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private options: RustPlusManagerOptions = {}) {
    this.notifications = options.notificationService ?? createNotificationService();
  }

  getStatus() {
    const connected =
      this.activeServerId != null && this.connections.has(this.activeServerId);
    return {
      connected,
      reconnectPending: this.storedCredentials.size > 0 && !connected,
      activeServerId: this.activeServerId,
      fcmListening: this.fcmListening,
      serverCount: this.connections.size,
    };
  }

  /** Periodically retry when the bot should be connected but the socket dropped. */
  startConnectionWatchdog(): void {
    if (this.watchdogTimer) return;
    this.watchdogTimer = setInterval(() => {
      for (const serverId of this.storedCredentials.keys()) {
        if (
          this.connections.has(serverId) ||
          this.connectingByServer.has(serverId) ||
          this.reconnectTimersByServer.has(serverId)
        ) {
          continue;
        }
        console.warn(`[RustPlus] Watchdog reconnecting to ${serverId}…`);
        this.reconnectAttemptsByServer.set(serverId, 0);
        this.scheduleReconnect(serverId);
      }
    }, WATCHDOG_INTERVAL_MS);
  }

  stopConnectionWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  getCachedServerInfo(): unknown | null {
    return (this.readCache.get("serverInfo")?.value as unknown | undefined) ?? null;
  }

  getCachedMap(): CachedMap | null {
    return (this.readCache.get("map")?.value as CachedMap | undefined) ?? null;
  }

  private getStaleRead(key: ReadCacheKey): unknown | null {
    const cached = this.readCache.get(key);
    if (!cached) return null;
    if (Date.now() - cached.at > STALE_READ_MAX_MS) return null;
    return cached.value;
  }

  private enqueueRustRequest<T>(fn: () => Promise<T>, priority = 10): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.rustQueue.push({
        priority,
        reject,
        run: async () => {
          try {
            resolve(await fn());
          } catch (err) {
            reject(err);
          }
        },
      });
      this.rustQueue.sort((a, b) => b.priority - a.priority);
      void this.drainRustQueue();
    });
  }

  /** Device subscribe/read — lower priority so team/map/info stay responsive. */
  private enqueueEntityRustRequest<T>(fn: () => Promise<T>): Promise<T> {
    return this.enqueueRustRequest(fn, 1);
  }

  private async drainRustQueue(): Promise<void> {
    if (this.rustQueueDraining) return;
    this.rustQueueDraining = true;
    try {
      while (this.rustQueue.length > 0) {
        const task = this.rustQueue.shift()!;
        await task.run();
      }
    } finally {
      this.rustQueueDraining = false;
    }
  }

  private clearRustQueue(): void {
    const pending = this.rustQueue.splice(0);
    const err = new Error("Rust+ connection closed");
    for (const task of pending) {
      task.reject(err);
    }
  }

  /**
   * Bumped whenever the active server or any connection changes (connect, drop, removal, active
   * server selection). Lets a caller detect that work started under one connection is stale.
   */
  private connectionEpoch = 0;

  getConnectionEpoch(): number {
    return this.connectionEpoch;
  }

  /**
   * Start a new epoch. Caches and in-flight reads are not keyed by server, so they are dropped
   * with every epoch change; a request that started under an older epoch must check
   * `connectionEpoch` before writing its result back (see cachedRead / subscribeEntity).
   */
  private bumpEpoch(): void {
    this.connectionEpoch += 1;
    this.readCache.clear();
    this.readInflight.clear();
    this.entityInfoCache.clear();
  }

  private clearConnectionState(): void {
    this.bumpEpoch();
    this.clearRustQueue();
  }

  /** Run a read; when bound, validate the target before and after (cached or fresh alike). */
  private async withTarget<T>(
    target: RustRequestTarget | undefined,
    read: () => Promise<T>,
  ): Promise<T> {
    if (!target) return read();
    this.getActiveConnection(target);
    const result = await read();
    this.getActiveConnection(target);
    return result;
  }

  private async cachedReadWithStale<T>(
    key: ReadCacheKey,
    fetch: () => Promise<T>,
    isUsable: (value: T) => boolean = () => true,
    onStale?: () => void,
  ): Promise<T> {
    try {
      return await this.cachedRead(key, fetch);
    } catch (err) {
      const stale = this.getStaleRead(key) as T | null;
      if (stale != null && isUsable(stale)) {
        console.warn(
          `[RustPlus] ${key} failed — serving stale cache:`,
          err instanceof Error ? err.message : err,
        );
        onStale?.();
        return stale;
      }
      throw err;
    }
  }

  private cachedRead<T>(key: ReadCacheKey, fetch: () => Promise<T>): Promise<T> {
    const ttl = READ_CACHE_TTL_MS[key];
    const cached = this.readCache.get(key);
    if (cached && Date.now() - cached.at < ttl) {
      return Promise.resolve(cached.value as T);
    }

    const inflight = this.readInflight.get(key);
    if (inflight) return inflight as Promise<T>;

    // A late answer from before an epoch change must neither refill the (cleared) cache nor
    // remove a newer in-flight read for the same key.
    const epoch = this.connectionEpoch;
    const promise: Promise<T> = fetch()
      .then((value) => {
        if (epoch === this.connectionEpoch) this.readCache.set(key, { at: Date.now(), value });
        if (this.readInflight.get(key) === promise) this.readInflight.delete(key);
        return value;
      })
      .catch((err) => {
        if (this.readInflight.get(key) === promise) this.readInflight.delete(key);
        throw err;
      });
    this.readInflight.set(key, promise);
    return promise;
  }

  async connectServer(credentials: ServerCredentials): Promise<void> {
    await this.openConnection(credentials);
  }

  private async openConnection(
    credentials: ServerCredentials,
    reconnecting = false,
  ): Promise<ActiveConnection> {
    // Validate before tearing down an existing connection; relay auth failures
    // must never fall back to ip:port or leave a retry loop behind.
    const client = createRustPlusClient(credentials);
    const relay = companionServerId(credentials) !== null;
    const { id } = credentials;

    if (!reconnecting) {
      if (this.connections.has(id)) {
        this.removeServer(id, false);
      } else {
        this.cancelConnectionAttempt(id);
      }
      this.storedCredentials.set(id, credentials);
    }

    const attempt = new AbortController();
    this.connectingByServer.set(id, attempt);
    const subscribedEntities = this.subscribedEntitiesByServer.get(id) ?? new Set<number>();
    this.subscribedEntitiesByServer.set(id, subscribedEntities);

    // Terminate can emit an error while a cancelled handshake is being torn down.
    client.on("error", (err: Error) => {
      if (this.connections.get(id)?.client === client) {
        console.error(`[RustPlus] WebSocket error (${credentials.name}):`, err.message);
      }
    });

    const closeFailedHandshake = () => {
      try {
        client.disconnect();
      } catch {
        // ignore cleanup errors
      }
    };
    try {
      await this.waitForConnection(
        client,
        RELAY_HANDSHAKE_TIMEOUT_MS,
        relay ? "Rust+ relay handshake timed out" : "Rust+ connection timed out",
        attempt.signal,
      );
      attempt.signal.throwIfAborted();
    } catch (err) {
      // Protobuf loading can outlast cancellation. `connecting` fires just
      // before socket creation, so close again after that callback if needed.
      client.once("connecting", () => queueMicrotask(closeFailedHandshake));
      closeFailedHandshake();
      throw err;
    } finally {
      if (this.connectingByServer.get(id) === attempt) {
        this.connectingByServer.delete(id);
      }
    }

    client.on("disconnected", () => {
      if (this.connections.get(id)?.client !== client) return;
      this.connections.delete(id);
      this.clearConnectionState();
      // A connectionLost listener may intentionally disconnect this server.
      this.scheduleReconnect(id);
      this.eventBus.emit({
        type: "connectionLost",
        serverId: id,
        reason: "disconnected",
      });
    });

    client.on("message", (message: { broadcast?: Record<string, unknown> }) => {
      if (this.connections.get(id)?.client === client) this.handleClientMessage(id, message);
    });

    const conn = { credentials, client, subscribedEntities };
    this.connections.set(id, conn);
    this.bumpEpoch();
    this.reconnectAttemptsByServer.set(id, 0);
    this.clearReconnectTimer(id);

    if (!this.activeServerId) {
      this.activeServerId = id;
    }

    this.eventBus.emit({ type: "connectionRestored", serverId: id });
    return conn;
  }

  private waitForConnection(
    client: InstanceType<typeof RustPlus>,
    timeoutMs?: number,
    timeoutMessage = "Rust+ connection timed out",
    signal?: AbortSignal,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      function settle(error?: Error): void {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        client.removeListener("connected", onConnected);
        // Managed connections already have a permanent error listener.
        // For one-off clients, absorb late errors from terminate() on failure.
        if (!error || signal) client.removeListener("error", onError);
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      }
      function onConnected(): void {
        settle();
      }
      function onError(err: Error): void {
        settle(err);
      }
      function onAbort(): void {
        settle(signal?.reason);
      }
      if (timeoutMs != null) {
        timer = setTimeout(() => {
          settle(new Error(timeoutMessage));
        }, timeoutMs);
      }
      client.on("connected", onConnected);
      client.on("error", onError);
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        client.connect();
      } catch (err) {
        settle(err instanceof Error ? err : new Error("Rust+ connection failed"));
      }
    });
  }

  private handleClientMessage(
    serverId: string,
    message: { broadcast?: Record<string, unknown> },
  ): void {
    const broadcast = message.broadcast;
    if (!broadcast) return;

    if (broadcast.entityChanged) {
      const payload = broadcast.entityChanged as { entityId?: number; payload?: unknown };
      if (payload.entityId != null) {
        // entityInfoCache is keyed by entity id only, so only the active server may feed it.
        if (payload.payload != null && serverId === this.activeServerId) {
          this.entityInfoCache.set(payload.entityId, {
            at: Date.now(),
            value: payload.payload,
          });
        }
        this.eventBus.emit({
          type: "entityChanged",
          serverId,
          entityId: payload.entityId,
          payload: payload.payload,
        });
      }
    }

    const wrapper = broadcast.teamMessage as
      | {
          message?: {
            steamId?: number | string;
            name?: string;
            message?: string;
            time?: number;
          };
        }
      | undefined;
    const teamMessage = wrapper?.message;
    if (teamMessage?.message) {
      this.readCache.delete("teamChat");
      this.eventBus.emit({
        type: "teamChat",
        serverId,
        message: teamMessage.message,
        steamId: String(teamMessage.steamId ?? ""),
        name: teamMessage.name?.trim() || "Unknown",
        sentAt: teamMessage.time ?? Math.floor(Date.now() / 1000),
      });
    }

    const teamChanged = broadcast.teamChanged as { teamInfo?: unknown } | undefined;
    if (teamChanged?.teamInfo) {
      this.eventBus.emit({
        type: "teamChanged",
        serverId,
        teamInfo: teamChanged.teamInfo,
      });
    }
  }

  private scheduleReconnect(serverId: string): void {
    const credentials = this.storedCredentials.get(serverId);
    if (!credentials || this.connections.has(serverId) || this.connectingByServer.has(serverId)) {
      return;
    }
    this.clearReconnectTimer(serverId);

    // A stale relay auth must not queue endless retries. Drop it and wait for
    // the backend to supply freshly written credentials.
    const relay = companionServerId(credentials);
    if (relay !== null) {
      try {
        validateCompanionConnection(credentials, relay);
      } catch {
        this.storedCredentials.delete(serverId);
        this.reconnectAttemptsByServer.delete(serverId);
        return;
      }
    }

    const attempts = this.reconnectAttemptsByServer.get(serverId) ?? 0;
    const delay = Math.min(BASE_RECONNECT_MS * 2 ** Math.min(attempts, 8), MAX_RECONNECT_DELAY_MS);
    this.reconnectAttemptsByServer.set(serverId, attempts + 1);

    const timer = setTimeout(() => {
      if (this.reconnectTimersByServer.get(serverId) !== timer) return;
      void this.reconnectServer(credentials).catch((err) => {
        if (this.reconnectTimersByServer.get(serverId) !== timer) return;
        if (err instanceof RustPlusConnectionError) {
          this.clearReconnectTimer(serverId);
          this.storedCredentials.delete(serverId);
          this.reconnectAttemptsByServer.delete(serverId);
          console.warn(`[RustPlus] Reconnect paused for ${serverId}: credentials need refresh.`);
          return;
        }
        console.error(`[RustPlus] Reconnect failed for ${serverId}:`, err);
        this.scheduleReconnect(serverId);
      });
    }, delay);

    this.reconnectTimersByServer.set(serverId, timer);
  }

  private async reconnectServer(credentials: ServerCredentials): Promise<void> {
    const serverId = credentials.id;
    const newConn = await this.openConnection(credentials, true);
    if (this.connections.get(serverId) !== newConn) return;

    const entityIds = [...newConn.subscribedEntities];
    newConn.subscribedEntities.clear();
    // subscribeEntity only talks to the active connection. Re-subscribe on this server only
    // while it is the active one, bound to this server and the epoch it came back in; if the
    // selection or connection changes mid-loop, stop rather than subscribe this server's entity
    // ids on whichever server is active now. (Entities are then re-subscribed on demand.)
    if (this.activeServerId !== serverId) return;
    const target: RustRequestTarget = { serverId, epoch: this.connectionEpoch };
    for (const entityId of entityIds) {
      if (this.connections.get(serverId) !== newConn || this.connectionEpoch !== target.epoch) return;
      try {
        await this.subscribeEntity(entityId, target);
      } catch (err) {
        console.error(`[RustPlus] Failed to re-subscribe entity ${entityId}:`, err);
      }
    }
  }

  async disconnectServer(
    serverId: string,
    opts?: { dropCredentials?: boolean },
  ): Promise<void> {
    this.removeServer(serverId, opts?.dropCredentials !== false);
  }

  private clearReconnectTimer(serverId: string): void {
    const timer = this.reconnectTimersByServer.get(serverId);
    if (timer !== undefined) clearTimeout(timer);
    this.reconnectTimersByServer.delete(serverId);
  }

  private cancelConnectionAttempt(serverId: string): void {
    this.clearReconnectTimer(serverId);
    const attempt = this.connectingByServer.get(serverId);
    this.connectingByServer.delete(serverId);
    attempt?.abort(new Error("Rust+ connection closed"));
  }

  private removeServer(serverId: string, dropCredentials: boolean): void {
    this.cancelConnectionAttempt(serverId);
    this.reconnectAttemptsByServer.delete(serverId);
    if (dropCredentials) {
      this.storedCredentials.delete(serverId);
      this.subscribedEntitiesByServer.delete(serverId);
    }
    const conn = this.connections.get(serverId);
    this.connections.delete(serverId);
    if (this.activeServerId === serverId) {
      this.activeServerId = this.connections.keys().next().value ?? null;
      this.bumpEpoch();
    }
    if (conn) {
      this.clearConnectionState();
      // Detach first: either a synchronous or a late close is intentional.
      conn.client.disconnect();
    }
  }

  async disconnectAll(): Promise<void> {
    this.stopConnectionWatchdog();
    this.stopFcmListener();
    const serverIds = new Set([
      ...this.connections.keys(),
      ...this.storedCredentials.keys(),
      ...this.reconnectTimersByServer.keys(),
      ...this.connectingByServer.keys(),
      ...this.subscribedEntitiesByServer.keys(),
    ]);
    try {
      await Promise.all([...serverIds].map((serverId) => this.disconnectServer(serverId)));
    } finally {
      this.jobScheduler.stopAll();
    }
  }

  setActiveServer(serverId: string): void {
    if (!this.connections.has(serverId)) {
      throw new Error(`Server ${serverId} is not connected`);
    }
    this.activeServerId = serverId;
    // Also drops every cache/in-flight read: none of them is keyed by server.
    this.bumpEpoch();
  }

  private getActiveConnection(target?: RustRequestTarget): ActiveConnection {
    target?.signal?.throwIfAborted();
    if (!this.activeServerId) {
      throw new Error("No active Rust+ server connection");
    }
    if (target?.serverId !== undefined && this.activeServerId !== target.serverId) {
      throw new Error(`Rust+ server ${target.serverId} is not the active connection`);
    }
    if (target?.epoch !== undefined && target.epoch !== this.connectionEpoch) {
      throw new Error("Rust+ connection changed since this request was bound");
    }
    const conn = this.connections.get(this.activeServerId);
    if (!conn) {
      throw new Error("Active server connection not found");
    }
    return conn;
  }

  async subscribeEntity(entityId: number, target?: RustRequestTarget): Promise<void> {
    const conn = this.getActiveConnection(target);
    if (conn.subscribedEntities.has(entityId)) return;

    await this.enqueueEntityRustRequest(() => {
      // Re-bind at the real send: the active server may have changed while queued.
      const activeConn = this.getActiveConnection(target);
      if (activeConn.subscribedEntities.has(entityId)) return Promise.resolve();
      return withRustRetry("subscribeEntity", () => {
        const attemptConn = this.getActiveConnection(target);
        const sentEpoch = this.connectionEpoch;
        return withRustTimeout(
          "subscribeEntity",
          (cb) => attemptConn.client.getEntityInfo(entityId, cb),
          (m) => {
            // A response that outlived its epoch (server switch, reconnect) belongs to a
            // connection state that no longer exists: it must not fill the cache, mark the
            // entity subscribed on a replaced connection, or seed anyone's baseline.
            if (sentEpoch !== this.connectionEpoch) return;
            const entityInfo = m.response?.entityInfo;
            if (entityInfo != null) {
              this.entityInfoCache.set(entityId, { at: Date.now(), value: entityInfo });
            }
            attemptConn.subscribedEntities.add(entityId);
            if (entityInfo != null) {
              this.eventBus.emit({
                type: "entityBaseline",
                serverId: attemptConn.credentials.id,
                entityId,
                epoch: sentEpoch,
                info: entityInfo,
              });
            }
          },
        );
      });
    });
  }

  async getEntityInfo(entityId: number, target?: RustRequestTarget): Promise<unknown> {
    return this.withTarget(target, async () => {
      const cached = this.readEntityInfoCache(entityId);
      if (cached != null) return cached;

      await this.subscribeEntity(entityId, target);

      const afterSubscribe = this.readEntityInfoCache(entityId);
      if (afterSubscribe != null) return afterSubscribe;

      const read = await this.enqueueEntityRustRequest(() => {
        // Connection and epoch are captured together, once, at the real send and never
        // refreshed on retry: a retry after a server switch must neither go out on the newly
        // active server nor stamp this connection's answer with the new epoch.
        const conn = this.getActiveConnection(target);
        const sentEpoch = this.connectionEpoch;
        return withRustRetry("getEntityInfo", () => {
          // A bound caller is re-validated on every attempt (throws once server/epoch moved);
          // an unbound caller keeps its original connection.
          if (target) this.getActiveConnection(target);
          return withRustTimeout(
            "getEntityInfo",
            (cb) => conn.client.getEntityInfo(entityId, cb),
            (m) => m.response?.entityInfo,
          );
        }).then((info) => ({ info, sentEpoch }));
      });
      if (read.info != null && read.sentEpoch === this.connectionEpoch) {
        this.entityInfoCache.set(entityId, { at: Date.now(), value: read.info });
      }
      return read.info;
    });
  }

  private readEntityInfoCache(entityId: number): unknown | null {
    const cached = this.entityInfoCache.get(entityId);
    if (cached && Date.now() - cached.at < ENTITY_INFO_CACHE_TTL_MS) {
      return cached.value;
    }
    return null;
  }

  async toggleSwitch(
    entityId: number,
    value: boolean,
    target?: RustRequestTarget,
  ): Promise<void> {
    await this.subscribeEntity(entityId, target);

    await this.enqueueEntityRustRequest(() => {
      this.getActiveConnection(target);
      return withRustRetry("setEntityValue", () => {
        // Each attempt re-checks the target so a retry cannot hit another server
        // or a job cancelled while waiting.
        const conn = this.getActiveConnection(target);
        return withRustTimeout(
          "setEntityValue",
          (cb) => conn.client.setEntityValue(entityId, value, cb),
          () => undefined,
        );
      });
    });
    this.entityInfoCache.delete(entityId);
  }

  /**
   * `target` binds the read to a server and epoch: it is validated before, at each real send or
   * retry, and after the read, so a source-bound caller never receives (or caches) another
   * server's answer. Without a target the behaviour is unchanged.
   */
  async getServerInfo(target?: RustRequestTarget): Promise<unknown> {
    return this.withTarget(target, () =>
      this.cachedReadWithStale("serverInfo", async () => {
        const conn = this.getActiveConnection(target);
        return this.enqueueRustRequest(() =>
          withRustRetry("getInfo", () => {
            const attemptConn = target ? this.getActiveConnection(target) : conn;
            return withRustTimeout("getInfo", (cb) => attemptConn.client.getInfo(cb), (m) => m.response?.info);
          }),
        );
      }),
    );
  }

  async getTeamInfo(target?: RustRequestTarget): Promise<unknown> {
    return this.withTarget(target, () =>
      this.cachedReadWithStale("teamInfo", async () => {
        const conn = this.getActiveConnection(target);
        return this.enqueueRustRequest(() =>
          withRustRetry("getTeamInfo", () => {
            const attemptConn = target ? this.getActiveConnection(target) : conn;
            return withRustTimeout(
              "getTeamInfo",
              (cb) => attemptConn.client.getTeamInfo(cb),
              (m) => m.response?.teamInfo,
            );
          }),
        );
      }),
    );
  }

  async getTeamChat(): Promise<unknown[]> {
    return this.cachedReadWithStale("teamChat", async () => {
      const conn = this.getActiveConnection();
      type RequestClient = {
        sendRequest: (
          data: { getTeamChat: Record<string, never> },
          callback: (message: RustPlusMessage) => boolean | void,
        ) => void;
      };
      return this.enqueueRustRequest(() =>
        withRustRetry("getTeamChat", () =>
          withRustTimeout(
            "getTeamChat",
            (cb) => {
              (conn.client as unknown as RequestClient).sendRequest({ getTeamChat: {} }, (message) => {
                cb(message);
                return true;
              });
            },
            (m) => {
              const teamChat = (m.response as { teamChat?: { messages?: unknown[] } } | undefined)
                ?.teamChat;
              return teamChat?.messages ?? [];
            },
          ),
        ),
      );
    });
  }

  /** Calls onStale before returning the fallback, not on a fresh cache hit. */
  async getTime(onStale?: () => void, target?: RustRequestTarget): Promise<unknown> {
    return this.withTarget(target, () =>
      this.cachedReadWithStale(
        "time",
        async () => {
          const conn = this.getActiveConnection(target);
          return this.enqueueRustRequest(() =>
            withRustRetry("getTime", () => {
              const attemptConn = target ? this.getActiveConnection(target) : conn;
              return withRustTimeout("getTime", (cb) => attemptConn.client.getTime(cb), (m) => m.response?.time);
            }),
          );
        },
        undefined,
        onStale,
      ),
    );
  }

  async getMap(): Promise<CachedMap> {
    return this.cachedReadWithStale(
      "map",
      async () => {
        const conn = this.getActiveConnection();
        const map = await this.enqueueRustRequest(() =>
          withRustRetry("getMap", () =>
            withRustTimeout(
              "getMap",
              (cb) => conn.client.getMap(cb),
              (m) => m.response?.map,
              MAP_REQUEST_TIMEOUT_MS,
            ),
          ),
        );
        const data = map as {
          jpgImage?: Uint8Array | Buffer;
          width?: number;
          height?: number;
          oceanMargin?: number;
          monuments?: Array<{ token?: string; x?: number; y?: number }>;
        };
        return {
          jpgImage: data?.jpgImage ? Buffer.from(data.jpgImage) : undefined,
          width: data?.width,
          height: data?.height,
          oceanMargin: data?.oceanMargin,
          monuments: data?.monuments,
        };
      },
      (map) => map.width != null && map.jpgImage != null,
    );
  }

  async sendTeamMessage(message: string, target?: RustRequestTarget): Promise<void> {
    await this.enqueueRustRequest(() => {
      // Bound at the real send: a queued message must not go out on another server.
      const conn = this.getActiveConnection(target);
      // Chat is not idempotent: never retry. The server may accept the message
      // and lose the ack, so a retry would send it twice.
      return withRustTimeout(
        "sendTeamMessage",
        (cb) => conn.client.sendTeamMessage(message, cb),
        () => undefined,
      );
    });
  }

  async promoteToLeader(steamId: string): Promise<void> {
    const conn = this.getActiveConnection();
    await this.promoteOnClient(conn.client, steamId);
  }

  async promoteToLeaderWithCredentials(
    credentials: ServerConnectionCredentials,
    targetSteamId: string,
  ): Promise<void> {
    const client = createRustPlusClient(credentials);
    const relay = companionServerId(credentials) !== null;

    try {
      await this.waitForConnection(
        client,
        RELAY_HANDSHAKE_TIMEOUT_MS,
        relay ? "Rust+ relay handshake timed out" : "Rust+ connection timed out",
      );
      await this.promoteOnClient(client, targetSteamId);
    } finally {
      try {
        client.disconnect();
      } catch {
        // ignore cleanup errors
      }
    }
  }

  private promoteOnClient(
    client: InstanceType<typeof RustPlus>,
    steamId: string,
  ): Promise<void> {
    type RequestClient = {
      sendRequest: (
        data: { promoteToLeader: { steamId: string } },
        callback: (message: RustPlusMessage) => boolean | void,
      ) => void;
    };
    return new Promise((resolve, reject) => {
      (client as unknown as RequestClient).sendRequest(
        { promoteToLeader: { steamId } },
        (response) => {
          if (response.response?.error) {
            reject(new Error(response.response.error.error ?? "promoteToLeader failed"));
            return true;
          }
          resolve();
          return true;
        },
      );
    });
  }

  handleServerPaired(credentials: ServerCredentials): void {
    this.eventBus.emit({
      type: "serverPaired",
      serverId: credentials.id,
      name: credentials.name,
    });
  }

  handleEntityPaired(payload: EntityPairingPayload): void {
    this.eventBus.emit({
      type: "entityPaired",
      serverId: payload.serverId,
      entityId: payload.entityId,
      entityType: payload.entityType,
      name: payload.name,
    });
  }

  startFcmListener(onNotification: (notification: ParsedFcmNotification) => void): void {
    this.fcmNotificationHandler = this.options.onFcmNotification ?? onNotification;
    if (this.options.fcmConfigPath) {
      void this.ensureFcmStarted().catch((err) => {
        console.error("[RustPlusManager] FCM listener failed:", err);
      });
    }
  }

  async reloadFcmListener(options?: {
    configPath?: string;
    config?: Record<string, unknown>;
  }): Promise<void> {
    this.stopFcmListener();
    const configPath = options?.configPath ?? this.options.fcmConfigPath;
    const inlineConfig = options?.config;
    if (!this.fcmNotificationHandler) return;
    if (!inlineConfig && (!configPath || !fs.existsSync(configPath))) return;

    this.fcmListener = new FcmListener(configPath ?? null, this.fcmNotificationHandler);
    try {
      if (inlineConfig) {
        await this.fcmListener.startFromConfig(inlineConfig as FcmConfig);
      } else {
        await this.fcmListener.start();
      }
      this.fcmListening = true;
    } catch (err) {
      this.fcmListening = false;
      throw err;
    }
  }

  private async ensureFcmStarted(): Promise<void> {
    await this.reloadFcmListener();
  }

  stopFcmListener(): void {
    this.fcmListener?.stop();
    this.fcmListener = null;
    this.fcmListening = false;
  }

  private activeCamera: {
    cameraId: string;
    camera: import("@liamcottle/rustplus.js").RustPlusCamera;
    onRender?: (frame: Buffer) => void;
  } | null = null;

  getCameraStatus(): { active: boolean; cameraId: string | null; isAutoTurret: boolean } {
    return {
      active: this.activeCamera != null,
      cameraId: this.activeCamera?.cameraId ?? null,
      isAutoTurret: this.activeCamera?.camera.isAutoTurret() ?? false,
    };
  }

  async subscribeCamera(
    cameraId: string,
    onFrame: (frame: Buffer) => void,
  ): Promise<{ width?: number; height?: number; controlFlags?: number }> {
    await this.unsubscribeCamera();
    const conn = this.getActiveConnection();
    const camera = conn.client.getCamera(cameraId);
    this.activeCamera = { cameraId, camera, onRender: onFrame };

    camera.on("render", (frame: Buffer) => {
      this.activeCamera?.onRender?.(frame);
      this.eventBus.emit({
        type: "cameraFrame",
        serverId: this.activeServerId!,
        cameraId,
        frameBase64: frame.toString("base64"),
      });
    });

    try {
      await camera.subscribe();
    } catch (err) {
      this.activeCamera = null;
      const code = extractRustPlusErrorCode(err);
      console.error(`[RustPlus] Camera subscribe failed (${cameraId}):`, code ?? err);
      throw new Error(formatCameraSubscribeError(err));
    }

    const info = (camera as { cameraSubscribeInfo?: { width?: number; height?: number; controlFlags?: number } })
      .cameraSubscribeInfo;

    return {
      width: info?.width,
      height: info?.height,
      controlFlags: info?.controlFlags ?? (camera.isAutoTurret() ? 1 : 0),
    };
  }

  async unsubscribeCamera(): Promise<void> {
    if (!this.activeCamera) return;
    try {
      await this.activeCamera.camera.unsubscribe();
    } catch {
      // ignore
    }
    this.activeCamera = null;
  }

  async sendCameraInput(buttons: number, mouseDeltaX: number, mouseDeltaY: number): Promise<void> {
    if (!this.activeCamera) {
      throw new Error("No active camera subscription");
    }
    await this.activeCamera.camera.move(buttons, mouseDeltaX, mouseDeltaY);
  }

  async shootCamera(): Promise<void> {
    if (!this.activeCamera) {
      throw new Error("No active camera subscription");
    }
    if (!this.activeCamera.camera.isAutoTurret()) {
      throw new Error("Active camera is not an auto turret");
    }
    await this.activeCamera.camera.shoot();
  }
}

export type { RustPlusEvent, ParsedFcmNotification };
