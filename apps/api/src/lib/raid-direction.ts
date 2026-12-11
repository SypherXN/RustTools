/**
 * Raid-direction runtime. Consumes server-bound Rust+ `entityChanged` events (never FCM — FCM alarm
 * payloads carry no proven source server) and tells which side a raid is coming from.
 *
 * Evidence model (see packages/shared/src/raid-direction.ts):
 *  - Only an explicit boolean `payload.value` counts. A candidate alarm sample is a strict
 *    observed OFF -> ON transition (previous sample must be exactly `false`), so an alarm that was
 *    already ON, or whose prior state was never observed, cannot start a raid.
 *  - A side matches when its outer alarm rises and its inner alarm then rises within the rule's
 *    window. The first completed side match opens a fixed classification window; one distinct
 *    side runs that side's rule, several run only `multiple` rules.
 *  - Everything pending is bound to one (server, connection epoch) session. A different active
 *    server, any connection change (drop, reconnect, selection, removal) or an explicit reset
 *    discards it, and a rule edited/disabled/deleted while evidence is pending invalidates it.
 *
 * LIVE-GAME LIMITATION: how a real Smart Alarm broadcasts (and whether an OFF sample is always
 * delivered after ON) has not been verified against a live server fixture.
 */
import type { Database } from "@rusttools/db";
import { rustEntities } from "@rusttools/db";
import { and, eq } from "drizzle-orm";
import type { NotificationService, RustPlusManager } from "@rusttools/rustplus-client";
import type { AutomationRuleRecord, RaidMultipleTrigger, RaidSideTrigger } from "@rusttools/shared";
import {
  analyzeRaidRules,
  explicitEntityInfoValue,
  explicitPayloadValue,
  MAP_SENSOR_ACTIVITY_WINDOW_MS,
  RAID_CLASSIFICATION_MS,
} from "@rusttools/shared";
import {
  RaidStaleError,
  conditionsMet,
  listAutomationRules,
  runActions,
  type BoundExecution,
} from "./automation-engine.js";

export interface RaidClassification {
  serverId: string;
  kind: "side" | "multiple";
  /** Labels of the distinct sides seen inside the classification window. */
  sides: string[];
  at: number;
}

export interface RaidDirectionOptions {
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

/** A confirmed alarm rising edge, keyed by the paired alarm's DB row id. */
export interface SensorActivityReceipt {
  alarmEntityDbId: string;
  roseAt: number;
  /** Process-monotonic reservation order; newer edges win over delayed older ones. */
  seq: number;
}

interface StoredSensorActivity {
  roseAt: number;
  seq: number;
}

export interface SensorActivitySnapshot {
  asOf: number;
  activity: SensorActivityReceipt[];
}

/** Narrow surface the map route depends on; implemented by RaidDirectionService. */
export interface SensorActivitySource {
  readSensorActivity(serverId: string): SensorActivitySnapshot;
}

/**
 * Process-monotonic order shared by confirmed edges and sensor link changes. A plain incremented
 * integer (never wall-clock ms) keeps same-timestamp work ordered and is intentionally in-memory.
 */
let sensorActivitySeq = 0;

function nextSensorActivitySeq(): number {
  sensorActivitySeq += 1;
  return sensorActivitySeq;
}

/**
 * Last link-change sequence per marker DB id. Wall-clock `at` is only for bounded cleanup; the
 * activity window bounds how long an older guard can matter. Process-wide because the sensor
 * routes and the raid runtime run in one process and must share the same order.
 */
const sensorMarkerLinkSeqByMarker = new Map<string, { seq: number; at: number }>();

function pruneSensorMarkerLinkSeqAt(now: number): void {
  const cutoff = now - MAP_SENSOR_ACTIVITY_WINDOW_MS;
  for (const [markerId, entry] of sensorMarkerLinkSeqByMarker) {
    if (entry.at <= cutoff) sensorMarkerLinkSeqByMarker.delete(markerId);
  }
}

/** Drop link guards that are older than the activity window and can no longer matter. */
export function pruneSensorMarkerLinkSeq(now = Date.now()): void {
  pruneSensorMarkerLinkSeqAt(now);
}

/** Record a newly created or actually changed marker link in the shared order. */
export function recordSensorMarkerLinkSeq(markerId: string, at = Date.now()): number {
  pruneSensorMarkerLinkSeqAt(at);
  const seq = nextSensorActivitySeq();
  sensorMarkerLinkSeqByMarker.set(markerId, { seq, at });
  return seq;
}

export function sensorMarkerLinkSeqOf(markerId: string): number | null {
  return sensorMarkerLinkSeqByMarker.get(markerId)?.seq ?? null;
}

/** Explicit deletion of a marker no longer needs its link guard. */
export function forgetSensorMarkerLinkSeq(markerId: string): void {
  sensorMarkerLinkSeqByMarker.delete(markerId);
}

interface SideProgress {
  signature: string;
  outerAt: number;
  windowMs: number;
}

interface Candidate {
  signature: string;
  label: string;
}

interface Burst {
  /** Receipt time of the first completed side match; the window ends 2s after this. */
  startedAt: number;
  timer: unknown;
  /** Set once classification has started, so a burst is classified at most once. */
  closed: boolean;
  candidates: Map<string, Candidate>;
}

interface Session {
  serverId: string;
  epoch: number;
  abort: AbortController;
  /** Last explicit boolean sample per Rust entity id (all entities; cleared with the session). */
  samples: Map<number, boolean>;
  /** Latest confirmed rising-edge receipt per paired alarm DB id (cleared with the session). */
  sensorActivity: Map<string, StoredSensorActivity>;
  sides: Map<string, SideProgress>;
  burst: Burst | null;
}

interface Snapshot {
  rules: Map<string, AutomationRuleRecord>;
  sides: Array<{ ruleId: string; trigger: RaidSideTrigger }>;
  multiples: Array<{ ruleId: string; trigger: RaidMultipleTrigger }>;
}

/** Whole rule content that governs a run; any edit (even within the same second) changes it. */
function ruleSignature(rule: AutomationRuleRecord): string {
  return JSON.stringify([rule.enabled, rule.trigger, rule.conditions, rule.actions]);
}


export class RaidDirectionService implements SensorActivitySource {
  private session: Session | null = null;
  private chain: Promise<void> = Promise.resolve();
  private detached = new Set<Promise<void>>();
  /** Active cooldowns by rule id; only rules with cooldown > 0 are stored. */
  private cooldowns = new Map<string, { serverId: string; signature: string; until: number }>();
  private warned = new Set<string>();
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (timer: unknown) => void;

  constructor(
    private readonly db: Database,
    private readonly rustPlus: RustPlusManager,
    private readonly notifications: NotificationService,
    options: RaidDirectionOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  }

  /**
   * Entry point for `entityChanged`. Everything that depends on the current connection (active
   * server, epoch, receipt time, previous sample) is read synchronously here, before any await.
   */
  handleEntityChanged(event: { serverId: string; entityId: number; payload?: unknown }): void {
    const at = this.now();
    const status = this.rustPlus.getStatus();
    const epoch = this.rustPlus.getConnectionEpoch();
    // Actions can only bind to the active connection, so evidence from any other server is unusable.
    if (!status.connected || status.activeServerId !== event.serverId) return;

    // Own field only: a decoded protobuf payload without `value` still reads `false` through
    // its prototype default, which is not a sample.
    const value = explicitPayloadValue(event.payload);
    if (value === null) return;

    const session = this.ensureSession(event.serverId, epoch);
    const previous = session.samples.get(event.entityId);
    session.samples.set(event.entityId, value);
    if (previous !== false || value !== true) return;

    // Reserve order synchronously at ingress, before any await. A link change that commits
    // while this edge is still being looked up then has a later sequence and is skipped.
    const seq = nextSensorActivitySeq();
    this.enqueue(() => this.onRisingEdge(session, event.entityId, at, seq));
  }

  /**
   * Cold-start baseline from a source-bound subscription response (`entityBaseline`). It only
   * records the starting state, so it can never itself be an edge, and it never overrides a
   * sample a broadcast already supplied (the socket is ordered, so a later broadcast is newer
   * than any response that reaches us after it). A response from an older epoch is dropped.
   */
  handleEntityBaseline(event: { serverId: string; entityId: number; epoch: number; info: unknown }): void {
    const status = this.rustPlus.getStatus();
    const epoch = this.rustPlus.getConnectionEpoch();
    if (event.epoch !== epoch) return;
    if (!status.connected || status.activeServerId !== event.serverId) return;

    const value = explicitEntityInfoValue(event.info);
    if (value === null) return;

    const session = this.ensureSession(event.serverId, epoch);
    if (session.samples.has(event.entityId)) return;
    session.samples.set(event.entityId, value);
  }

  /** Discard pending evidence (all servers, or just `serverId`). */
  reset(serverId?: string): void {
    if (this.session && (serverId === undefined || this.session.serverId === serverId)) {
      this.dropSession();
    }
  }

  /** Resolves once queued evidence processing and any detached rule runs have finished. */
  async idle(): Promise<void> {
    for (;;) {
      const chain = this.chain;
      await chain;
      await Promise.allSettled([...this.detached]);
      if (chain === this.chain && this.detached.size === 0) return;
    }
  }

  /**
   * Latest confirmed rising edge per paired alarm in the current session. Empty when the
   * manager has no live source session or it belongs to another server; expired receipts are
   * pruned. `asOf` comes from the service clock so callers can label the snapshot consistently.
   */
  readSensorActivity(serverId: string): SensorActivitySnapshot {
    const asOf = this.now();
    const session = this.session;
    if (!session || session.serverId !== serverId) {
      return { asOf, activity: [] };
    }
    if (!this.isCurrent(session)) {
      // The session's connection is gone; its receipts are not evidence for this map.
      if (this.session === session) this.dropSession();
      return { asOf, activity: [] };
    }
    const cutoff = asOf - MAP_SENSOR_ACTIVITY_WINDOW_MS;
    const activity: SensorActivityReceipt[] = [];
    for (const [alarmEntityDbId, receipt] of session.sensorActivity) {
      // Half-open window: an edge exactly at the boundary is no longer "recent".
      if (receipt.roseAt <= cutoff) {
        session.sensorActivity.delete(alarmEntityDbId);
        continue;
      }
      activity.push({ alarmEntityDbId, roseAt: receipt.roseAt, seq: receipt.seq });
    }
    return { asOf, activity };
  }

  // --- session -------------------------------------------------------------------------------

  private ensureSession(serverId: string, epoch: number): Session {
    if (this.session && (this.session.serverId !== serverId || this.session.epoch !== epoch)) {
      this.dropSession();
    }
    if (!this.session) {
      this.session = {
        serverId,
        epoch,
        abort: new AbortController(),
        samples: new Map(),
        sensorActivity: new Map(),
        sides: new Map(),
        burst: null,
      };
    }
    return this.session;
  }

  private dropSession(): void {
    const session = this.session;
    this.session = null;
    if (!session) return;
    if (session.burst) this.clearTimer(session.burst.timer);
    session.burst = null;
    session.sides.clear();
    session.samples.clear();
    session.sensorActivity.clear();
    session.abort.abort(new Error("Raid evidence discarded"));
  }

  private isCurrent(session: Session): boolean {
    if (this.session !== session || session.abort.signal.aborted) return false;
    if (this.rustPlus.getConnectionEpoch() !== session.epoch) return false;
    const status = this.rustPlus.getStatus();
    return status.connected && status.activeServerId === session.serverId;
  }

  private assertCurrent(session: Session): void {
    if (!this.isCurrent(session)) {
      // A changed epoch means the evidence belongs to a dead connection: discard it too.
      if (this.session === session) this.dropSession();
      throw new RaidStaleError();
    }
  }

  private enqueue(task: () => Promise<void>): void {
    this.chain = this.chain.then(task).catch((err) => {
      console.error("[RaidDirection] Processing failed:", err);
    });
  }

  private detach(task: Promise<void>): void {
    const tracked = task
      .catch((err) => console.error("[RaidDirection] Rule run failed:", err))
      .finally(() => this.detached.delete(tracked));
    this.detached.add(tracked);
  }

  // --- evidence ------------------------------------------------------------------------------

  /** A cooldown only holds for the exact rule content it was reserved under. */
  private onCooldown(ruleId: string, signature: string): boolean {
    const entry = this.cooldowns.get(ruleId);
    return entry !== undefined && entry.signature === signature && this.now() < entry.until;
  }

  private async loadSnapshot(serverId: string): Promise<Snapshot> {
    const records = await listAutomationRules(this.db, serverId);
    const analysis = analyzeRaidRules(
      records.map((r) => ({ id: r.id, enabled: r.enabled, trigger: r.trigger })),
    );
    // Cooldowns follow the configured rules: an entry for a rule that was deleted, disabled,
    // became invalid or was edited (new signature) is dropped, so storage stays bounded by the
    // live raid rules and an edited rule starts with a fresh cooldown. (Entries of a server
    // nobody loads are only pruned when it is next loaded.)
    const liveRules = new Set([
      ...analysis.sides.map((s) => s.ruleId),
      ...analysis.multiples.map((m) => m.ruleId),
    ]);
    const byId = new Map(records.map((r) => [r.id, r]));
    for (const [ruleId, entry] of this.cooldowns) {
      if (entry.serverId !== serverId) continue;
      const rule = byId.get(ruleId);
      if (!liveRules.has(ruleId) || !rule || ruleSignature(rule) !== entry.signature) {
        this.cooldowns.delete(ruleId);
      }
    }
    for (const [ruleId, reason] of analysis.errors) {
      const key = `${ruleId}:${reason}`;
      if (this.warned.has(key)) continue;
      this.warned.add(key);
      console.warn(`[RaidDirection] Ignoring rule ${ruleId}: ${reason}`);
    }
    return {
      rules: new Map(records.map((r) => [r.id, r])),
      sides: analysis.sides,
      multiples: analysis.multiples,
    };
  }

  /** Confirmed rising edge on a paired alarm, kept only for the current session. */
  private recordSensorActivity(
    session: Session,
    alarmEntityDbId: string,
    roseAt: number,
    seq: number,
  ): void {
    const existing = session.sensorActivity.get(alarmEntityDbId);
    // A newer edge received while this one awaited must win.
    if (existing && existing.seq > seq) return;

    const cutoff = roseAt - MAP_SENSOR_ACTIVITY_WINDOW_MS;
    for (const [id, receipt] of session.sensorActivity) {
      if (receipt.roseAt <= cutoff) session.sensorActivity.delete(id);
    }
    session.sensorActivity.set(alarmEntityDbId, { roseAt, seq });
  }

  private async onRisingEdge(
    session: Session,
    entityId: number,
    at: number,
    seq: number,
  ): Promise<void> {
    if (!this.isCurrent(session)) return;

    const [entity] = await this.db
      .select()
      .from(rustEntities)
      .where(and(eq(rustEntities.serverId, session.serverId), eq(rustEntities.entityId, entityId)))
      .limit(1);
    if (!this.isCurrent(session)) return;
    if (!entity || entity.serverId !== session.serverId || entity.entityType !== "smart_alarm") return;

    // Confirmed source-bound rising edge on a paired alarm: retain it for the map before
    // any raid-rule read, so servers with no raid rules still show recent activity.
    this.recordSensorActivity(session, entity.id, at, seq);

    const snapshot = await this.loadSnapshot(session.serverId);
    if (!this.isCurrent(session)) return;

    // Drop evidence for rules that are gone/disabled/edited or whose window already lapsed.
    const live = new Map(snapshot.sides.map((s) => [s.ruleId, s]));
    for (const [ruleId, progress] of session.sides) {
      const rule = snapshot.rules.get(ruleId);
      if (
        !live.has(ruleId) ||
        !rule ||
        ruleSignature(rule) !== progress.signature ||
        at - progress.outerAt > progress.windowMs
      ) {
        session.sides.delete(ruleId);
      }
    }

    const side = snapshot.sides.find(
      (s) => s.trigger.raidOuterAlarmId === entity.id || s.trigger.raidInnerAlarmId === entity.id,
    );
    const rule = side ? snapshot.rules.get(side.ruleId) : undefined;
    if (!side || !rule) return;
    const signature = ruleSignature(rule);

    if (entity.id === side.trigger.raidOuterAlarmId) {
      session.sides.set(side.ruleId, {
        signature,
        outerAt: at,
        windowMs: side.trigger.raidWindowSeconds * 1000,
      });
      return;
    }

    const progress = session.sides.get(side.ruleId);
    if (!progress || progress.signature !== signature) return; // inner without a fresh outer
    session.sides.delete(side.ruleId);
    if (at < progress.outerAt || at - progress.outerAt > progress.windowMs) return;

    this.addCandidate(session, side.ruleId, { signature, label: side.trigger.raidSide }, at);
  }

  /**
   * The 2s window is measured on event receipt times (`at`), not on when this task happened to
   * run, so queue/DB lag cannot stretch a burst or shorten its remaining timer.
   */
  private addCandidate(session: Session, ruleId: string, candidate: Candidate, at: number): void {
    let burst = session.burst;
    if (burst && at > burst.startedAt + RAID_CLASSIFICATION_MS) {
      // This candidate was received after the burst's window closed; the burst is only still
      // open because its timer/classification has not run yet. Close it in order (queued behind
      // the evidence already received) and let this candidate open the next burst instead of
      // being swallowed into, or delayed behind, the expired one.
      this.clearTimer(burst.timer);
      session.burst = null;
      const expired = burst;
      this.enqueue(() => this.classify(session, expired));
      burst = null;
    }
    if (!burst) {
      const created: Burst = { startedAt: at, timer: null, closed: false, candidates: new Map() };
      burst = created;
      session.burst = created;
      const remaining = Math.max(0, created.startedAt + RAID_CLASSIFICATION_MS - this.now());
      created.timer = this.setTimer(() => {
        this.enqueue(() => this.classify(session, created));
      }, remaining);
    }
    if (!burst.candidates.has(ruleId)) burst.candidates.set(ruleId, candidate);
  }

  private async classify(session: Session, burst: Burst): Promise<void> {
    if (burst.closed) return;
    burst.closed = true;
    if (session.burst === burst) session.burst = null;
    if (!this.isCurrent(session)) return;

    const snapshot = await this.loadSnapshot(session.serverId);
    if (!this.isCurrent(session)) return;

    // Snapshot validation: every candidate must still be an enabled, unchanged, conflict-free
    // side. Dropping just one could turn a multi-side raid into a single-side one, so any
    // mismatch discards the whole burst.
    const live = new Set(snapshot.sides.map((s) => s.ruleId));
    for (const [ruleId, candidate] of burst.candidates) {
      const rule = snapshot.rules.get(ruleId);
      if (!live.has(ruleId) || !rule || ruleSignature(rule) !== candidate.signature) {
        console.warn("[RaidDirection] Rule changed during classification; discarding raid evidence");
        return;
      }
    }

    const labels = [...burst.candidates.values()].map((c) => c.label);
    const classification: RaidClassification = {
      serverId: session.serverId,
      kind: burst.candidates.size === 1 ? "side" : "multiple",
      sides: labels,
      at: this.now(),
    };

    // Surfacing is independent of conditions, cooldowns and actions.
    try {
      console.log(
        classification.kind === "side"
          ? `[RaidDirection] Raid from ${labels[0]} side (${session.serverId})`
          : `[RaidDirection] Raid from multiple sides: ${labels.join(", ")} (${session.serverId})`,
      );
      this.notifications.webSocket({ event: "raidDirection", payload: classification });
    } catch (err) {
      console.error("[RaidDirection] Failed to surface classification:", err);
    }

    const targets: Array<{ rule: AutomationRuleRecord; cooldownSeconds: number }> = [];
    if (classification.kind === "side") {
      const [ruleId] = [...burst.candidates.keys()];
      const side = snapshot.sides.find((s) => s.ruleId === ruleId);
      const rule = snapshot.rules.get(ruleId!);
      if (side && rule) targets.push({ rule, cooldownSeconds: side.trigger.raidCooldownSeconds });
    } else {
      for (const m of snapshot.multiples) {
        const rule = snapshot.rules.get(m.ruleId);
        if (rule) targets.push({ rule, cooldownSeconds: m.trigger.raidCooldownSeconds });
      }
    }

    // Rule runs await Rust+ requests; keep them off the evidence queue.
    for (const target of targets) {
      this.detach(this.runRule(session, target.rule, target.cooldownSeconds));
    }
  }

  private async runRule(
    session: Session,
    rule: AutomationRuleRecord,
    cooldownSeconds: number,
  ): Promise<void> {
    const signature = ruleSignature(rule);
    // Cheap early exit only; the authoritative check is the reservation below, because another
    // burst of the same rule may reserve while this run awaits its conditions.
    if (this.onCooldown(rule.id, signature)) {
      console.log(`[RaidDirection] Rule ${rule.id} on cooldown; actions skipped`);
      return;
    }

    const bound: BoundExecution = {
      // The epoch makes the manager reject any send/read after an A -> B -> A selection too.
      target: { serverId: session.serverId, signal: session.abort.signal, epoch: session.epoch },
      guard: () => this.assertCurrent(session),
    };

    try {
      bound.guard();
      const ok = await conditionsMet(
        this.db,
        this.rustPlus,
        session.serverId,
        rule.conditions,
        undefined,
        new Map(),
        bound,
      );
      if (!ok) return;

      // The rule may have been edited, disabled or deleted while conditions were evaluated.
      const fresh = await this.loadSnapshot(session.serverId);
      bound.guard();
      const current = fresh.rules.get(rule.id);
      const stillLive =
        fresh.sides.some((s) => s.ruleId === rule.id) || fresh.multiples.some((m) => m.ruleId === rule.id);
      if (!current || !stillLive || ruleSignature(current) !== signature) {
        console.warn(`[RaidDirection] Rule ${rule.id} changed before its actions ran; skipped`);
        return;
      }

      // Reserve the cooldown with no await between the check and the set, directly before the
      // actions start, so concurrent bursts of this rule cannot both pass. Cooldown 0 means
      // "no cooldown" by design: it is never stored and every burst may run.
      if (this.onCooldown(rule.id, signature)) {
        console.log(`[RaidDirection] Rule ${rule.id} on cooldown; actions skipped`);
        return;
      }
      if (cooldownSeconds > 0) {
        this.cooldowns.set(rule.id, {
          serverId: session.serverId,
          signature,
          until: this.now() + cooldownSeconds * 1000,
        });
      } else {
        this.cooldowns.delete(rule.id);
      }
      await runActions(
        this.db,
        this.rustPlus,
        this.notifications,
        session.serverId,
        rule.actions,
        bound,
      );
    } catch (err) {
      if (err instanceof RaidStaleError) {
        console.warn(`[RaidDirection] Rule ${rule.id} discarded: connection changed`);
        return;
      }
      throw err;
    }
  }
}
