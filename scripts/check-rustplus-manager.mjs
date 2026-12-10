/**
 * Offline unit checks for RustPlusManager connection lifecycle & queue safety:
 *   1. Stale `disconnected` from a non-current client is ignored.
 *   2. Current `disconnected` deletes the connection entry, clears caches, emits
 *      `connectionLost`, and schedules reconnect.
 *   3. `clearRustQueue` rejects queued tasks without allowing concurrent drain
 *      loops when a new task is enqueued while an in-flight task is still running.
 *   4. Legacy `connectServer` times out instead of hanging forever.
 *   5. Intentional removal and shutdown cancel scheduled and in-flight retries.
 *
 * Run against built dist: node scripts/check-rustplus-manager.mjs
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { mock } from "node:test";

// Replace `ws` before importing RustPlusManager so no real socket is opened.
const require = createRequire(import.meta.url);
const sockets = [];
class FakeWebSocket extends EventEmitter {
  constructor(address, protocols, options) {
    super();
    this.address = address;
    this.protocols = protocols;
    this.options = options;
    sockets.push(this);
  }
  terminate() {
    this.terminated = true;
    this.emit("close");
  }
  close() {}
}
const wsPath = require.resolve("ws");
require.cache[wsPath] = {
  id: wsPath,
  filename: wsPath,
  loaded: true,
  exports: FakeWebSocket,
  children: [],
  paths: [],
};

const { RustPlusManager } = await import("../packages/rustplus-client/dist/index.js");

const LEGACY_CREDS = {
  id: "srv-1",
  ip: "127.0.0.1",
  port: 28082,
  playerId: "76561198000000001",
  playerToken: "123",
  name: "Test Server",
};

const realSetTimeout = globalThis.setTimeout;
const delay = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));
async function waitFor(predicate, label) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > 5000) throw new Error(`timeout: ${label}`);
    await delay(5);
  }
}

async function flushMicrotasks() {
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
}

// 1 & 2. Stale vs current `disconnected`
{
  const manager = new RustPlusManager();
  const events = [];
  manager.eventBus.on("connectionLost", (evt) => events.push(evt));

  // Connect client #1
  const before1 = sockets.length;
  const p1 = manager.connectServer(LEGACY_CREDS);
  await waitFor(() => sockets.length === before1 + 1, "socket #1");
  assert.equal(manager.connections.get("srv-1"), undefined, "not in connections before connected");
  sockets.at(-1).emit("open");
  await p1;

  const firstConn = manager.connections.get("srv-1");
  assert.ok(firstConn, "client #1 registered");
  assert.equal(manager.getStatus().connected, true);

  // Connect client #2 for the same serverId (replaces client #1)
  const before2 = sockets.length;
  const p2 = manager.connectServer(LEGACY_CREDS);
  await waitFor(() => sockets.length === before2 + 1, "socket #2");
  assert.equal(events.length, 0, "intentional synchronous close is not a connection loss");
  assert.equal(manager.reconnectTimersByServer.size, 0, "intentional close did not schedule a retry");
  sockets.at(-1).emit("open");
  await p2;

  const secondConn = manager.connections.get("srv-1");
  assert.ok(secondConn && secondConn.client !== firstConn.client, "client #2 replaced client #1");
  manager.readCache.set("serverInfo", { at: Date.now(), value: { name: "cached" } });

  const eventsBeforeStale = events.length;
  // A late close from client #1 must be ignored even after #2 is live.
  sockets[before1].emit("close");
  assert.equal(manager.connections.get("srv-1")?.client, secondConn.client, "current client retained");
  assert.equal(manager.getStatus().connected, true, "status remains connected");
  assert.equal(manager.readCache.size, 1, "readCache not wiped by stale client");
  assert.equal(manager.reconnectTimersByServer.size, 0, "no reconnect scheduled by stale client");
  assert.equal(
    events.slice(eventsBeforeStale).filter((e) => e.type === "connectionLost").length,
    0,
    "no connectionLost from stale client",
  );

  // Current `disconnected` from client #2 must tear down the connection entry and schedule reconnect.
  secondConn.client.emit("disconnected");
  assert.equal(manager.connections.has("srv-1"), false, "current connection deleted");
  assert.equal(manager.getStatus().connected, false, "status reflects disconnect");
  assert.equal(manager.getStatus().reconnectPending, true, "reconnectPending is true");
  assert.equal(manager.reconnectTimersByServer.size, 1, "reconnect scheduled");
  assert.equal(manager.readCache.size, 0, "readCache cleared on current disconnect");
  assert.equal(
    events.slice(eventsBeforeStale).filter((e) => e.type === "connectionLost").length,
    1,
    "connectionLost emitted once for current client",
  );
  await manager.disconnectAll();
  assert.equal(manager.reconnectTimersByServer.size, 0, "shutdown cleared a dropped server's timer");
  assert.equal(manager.storedCredentials.size, 0, "shutdown dropped the server's credentials");
  assert.equal(manager.getStatus().activeServerId, null, "shutdown cleared the dropped active ID");
  assert.equal(manager.getStatus().reconnectPending, false);
  console.log("PASS stale vs current disconnected handling");
}

// 3. `clearRustQueue` rejects queued tasks without starting concurrent drains
{
  const manager = new RustPlusManager();
  let releaseFirst;
  let activeCount = 0;
  let maxConcurrent = 0;

  const runTracked = (fn) => async () => {
    activeCount += 1;
    maxConcurrent = Math.max(maxConcurrent, activeCount);
    try {
      return await fn();
    } finally {
      activeCount -= 1;
    }
  };

  const first = manager.enqueueRustRequest(
    runTracked(() => new Promise((resolve) => { releaseFirst = () => resolve("first"); })),
  );
  const queued1 = manager.enqueueRustRequest(runTracked(async () => "q1"));
  const queued2 = manager.enqueueRustRequest(runTracked(async () => "q2"));

  // Allow drain loop to start `first` and pause on `releaseFirst`.
  await flushMicrotasks();
  assert.equal(activeCount, 1, "first task is in-flight");

  // Clear queue while `first` is still in-flight.
  manager.clearRustQueue();

  await assert.rejects(queued1, /closed/i, "queued1 rejected on clearRustQueue");
  await assert.rejects(queued2, /closed/i, "queued2 rejected on clearRustQueue");

  // Enqueue a new task while `first` is STILL in-flight: must NOT start a second drain loop.
  const afterClear = manager.enqueueRustRequest(runTracked(async () => "after"));
  await flushMicrotasks();
  assert.equal(activeCount, 1, "no concurrent drain loop started while first task is active");

  // Now finish `first`; `afterClear` should run sequentially after it.
  releaseFirst();
  assert.equal(await first, "first");
  assert.equal(await afterClear, "after");
  assert.equal(maxConcurrent, 1, "max concurrent tasks in drain loop was 1");
  console.log("PASS clearRustQueue rejects queued tasks without concurrent drains");
}

// 4. Legacy `connectServer` times out instead of hanging forever
{
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const manager = new RustPlusManager();
    let settled = false;
    const socketIndex = sockets.length;
    const outcome = manager.connectServer(LEGACY_CREDS).then(
      () => {
        settled = true;
        return { ok: true };
      },
      (error) => {
        settled = true;
        return { ok: false, error };
      },
    );

    await waitFor(() => sockets.length > socketIndex, "legacy handshake socket");
    assert.equal(settled, false, "connectServer is pending before timeout");

    for (let i = 0; i < 25 && !settled; i += 1) {
      mock.timers.tick(1_000);
      await flushMicrotasks();
    }

    assert.equal(settled, true, "legacy connectServer must settle after timeout");
    const res = await outcome;
    assert.equal(res.ok, false, "legacy connectServer rejects on timeout");
    assert.match(String(res.error?.message), /timed out/i);
    assert.equal(manager.connections.has("srv-1"), false);
    assert.ok(sockets[socketIndex].terminated, "timeout closed the legacy handshake socket");
    console.log("PASS legacy connectServer times out");
  } finally {
    mock.timers.reset();
  }
}

// 5. Ordinary reconnect still works; cancelling a later handshake wins over a stale open.
{
  mock.timers.enable({ apis: ["setTimeout"] });
  const manager = new RustPlusManager();
  const serverId = LEGACY_CREDS.id;
  const otherId = "srv-2";
  const dial = async (credentials) => {
    const index = sockets.length;
    const connected = manager.connectServer(credentials);
    await waitFor(() => sockets.length > index, credentials.id);
    sockets[index].emit("open");
    await connected;
    return sockets[index];
  };

  try {
    const initial = await dial(LEGACY_CREDS);
    await dial({ ...LEGACY_CREDS, id: otherId });
    initial.emit("close");
    const retryIndex = sockets.length;
    mock.timers.tick(5_000);
    await waitFor(() => sockets.length > retryIndex, "retry socket");
    const retry = sockets[retryIndex];
    retry.emit("open");
    await flushMicrotasks();
    assert.equal(manager.getStatus().connected, true, "normal retry restored the active server");
    assert.equal(manager.reconnectTimersByServer.size, 0);

    retry.emit("close");
    const staleIndex = sockets.length;
    mock.timers.tick(5_000);
    await waitFor(() => sockets.length > staleIndex, "stale retry socket");
    const stale = sockets[staleIndex];
    stale.emit("open");
    const removing = manager.disconnectServer(serverId);
    assert.equal(manager.getStatus().activeServerId, otherId, "explicit removal selected a live server");
    assert.equal(manager.storedCredentials.has(serverId), false);

    // Reuse the exact same credentials before the old reconnect continuation settles.
    const replacementIndex = sockets.length;
    const replacement = manager.connectServer(LEGACY_CREDS);
    await removing;
    await waitFor(() => sockets.length > replacementIndex, "replacement socket");
    assert.ok(stale.terminated, "cancelled retry closed its socket");
    assert.equal(manager.connections.has(serverId), false, "stale open did not register a client");
    assert.equal(manager.reconnectTimersByServer.size, 0, "stale retry did not schedule another retry");
    assert.equal(manager.storedCredentials.get(serverId), LEGACY_CREDS, "replacement credentials retained");

    const current = sockets[replacementIndex];
    current.emit("open");
    await replacement;
    current.emit("close");
    const shutdownIndex = sockets.length;
    mock.timers.tick(5_000);
    await waitFor(() => sockets.length > shutdownIndex, "in-flight retry at shutdown");
    await manager.disconnectAll();
    await flushMicrotasks();
    assert.ok(sockets[shutdownIndex].terminated, "shutdown closed the in-flight retry");
    assert.equal(manager.getStatus().serverCount, 0);
    assert.equal(manager.getStatus().reconnectPending, false);
    assert.equal(manager.reconnectTimersByServer.size, 0);
    console.log("PASS reconnect honors explicit removal and shutdown");
  } finally {
    await manager.disconnectAll();
    mock.timers.reset();
  }
}

console.log("rustplus manager checks passed");
