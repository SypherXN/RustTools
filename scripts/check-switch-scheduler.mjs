/**
 * Offline checks for timed switch reverts (apps/api/src/lib/switch-scheduler.ts)
 * and the manager's expected-server binding. No sockets, no network.
 *
 *   A. Scheduler against a real temp SQLite DB and a fake Rust+ manager:
 *      failed + durable, capped retry, reconnect recovery, duplicate
 *      suppression, cancellation, restore hold (wipe race), server targeting.
 *   B. Real RustPlusManager with fake clients: a queued toggle bound to a server
 *      must fail at the actual send / retry if another server became active.
 *
 * Run after `npm run build`: node scripts/check-switch-scheduler.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const schedulerDist = path.join(repoRoot, "apps/api/dist/lib/switch-scheduler.js");
const managerDist = path.join(repoRoot, "packages/rustplus-client/dist/index.js");
for (const file of [schedulerDist, managerDist]) {
  if (!fs.existsSync(file)) {
    console.error(`Missing ${path.relative(repoRoot, file)} — run \`npm run build\` first.`);
    process.exit(1);
  }
}

const {
  cancelSwitchRevertJobs,
  holdSwitchRestore,
  restorePendingSwitchJobs,
  scheduleSwitchRevert,
} = await import(pathToFileURL(schedulerDist).href);
const { createDatabase, runMigrations, rustEntities, rustServers, switchScheduledJobs } =
  await import("@rusttools/db");
const { eq } = await import("drizzle-orm");

const preferredTempRoot =
  process.platform === "win32" && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, "Temp", "opencode")
    : null;
const tempRoot =
  preferredTempRoot && fs.existsSync(preferredTempRoot) ? preferredTempRoot : os.tmpdir();
const dir = fs.mkdtempSync(path.join(tempRoot, "switch-scheduler-check-"));
const dbUrl = `file:${path.join(dir, "check.db")}`;
runMigrations(dbUrl);
const db = createDatabase(dbUrl);

// The scheduler logs expected failures; keep the output readable.
const warnings = [];
const realWarn = console.warn;
const realError = console.error;
console.warn = (...args) => warnings.push(args);
console.error = (...args) => warnings.push(args);

const flush = async () => {
  for (let i = 0; i < 50; i += 1) await Promise.resolve();
};
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const now = new Date();
const secs = (offsetSeconds) => new Date(Math.floor(Date.now() / 1000) * 1000 + offsetSeconds * 1000);
for (const id of ["A", "B"]) {
  await db.insert(rustServers).values({
    id,
    name: `Server ${id}`,
    ip: "127.0.0.1",
    port: 28082,
    playerId: "76561198000000001",
    playerTokenEncrypted: "enc",
    createdAt: now,
    updatedAt: now,
  });
}
let entitySeq = 0;
async function addEntity(serverId, rustEntityId) {
  const id = `entity-${(entitySeq += 1)}`;
  await db.insert(rustEntities).values({
    id,
    serverId,
    entityId: rustEntityId,
    entityType: "smart_switch",
    name: id,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}
let jobSeq = 0;
async function addJob({ serverId, entityId, revertValue = false, runAt = secs(-5) }) {
  const id = `job-${(jobSeq += 1)}`;
  await db.insert(switchScheduledJobs).values({
    id,
    serverId,
    entityId,
    revertValue,
    runAt,
    createdAt: now,
  });
  return id;
}
const jobExists = async (id) =>
  (await db.select().from(switchScheduledJobs).where(eq(switchScheduledJobs.id, id))).length === 1;
const timerId = (jobId) => `switch-revert-${jobId}`;

/** Fake Rust+ manager that applies the same binding rules as the real one. */
function makeRust({ connected = true, activeServerId = "A" } = {}) {
  const timers = new Map();
  const st = { connected, activeServerId, calls: [], failures: 0, gate: null };
  const rust = {
    jobScheduler: {
      scheduleOnce(job) {
        timers.set(job.id, job);
      },
      cancelDelayed(id) {
        timers.delete(id);
      },
    },
    getStatus: () => ({ connected: st.connected, activeServerId: st.activeServerId }),
    async toggleSwitch(entityId, value, target) {
      if (st.gate) await st.gate.promise; // time spent queued
      target?.signal?.throwIfAborted();
      if (target?.serverId !== undefined && st.activeServerId !== target.serverId) {
        throw new Error("not the active connection");
      }
      if (!st.connected) throw new Error("No active Rust+ server connection");
      st.calls.push({ entityId, value, serverId: target?.serverId });
      if (st.failures > 0) {
        st.failures -= 1;
        throw new Error("offline");
      }
    },
  };
  return { rust, st, timers };
}

let checks = 0;
const ok = (condition, message) => {
  checks += 1;
  assert.ok(condition, message);
};
const eq1 = (actual, expected, message) => {
  checks += 1;
  assert.deepEqual(actual, expected, message);
};

try {
  // --- A1. A failed revert stays durable, retries are capped, reconnect recovers it
  {
    const { rust, st, timers } = makeRust();
    const entity = await addEntity("A", 101);
    await scheduleSwitchRevert(db, rust, {
      serverId: "A",
      entityDbId: entity,
      rustEntityId: 101,
      revertValue: false,
      delaySeconds: 0,
    });
    const [job] = await db.select().from(switchScheduledJobs).where(eq(switchScheduledJobs.entityId, entity));
    const tid = timerId(job.id);
    ok(timers.has(tid), "scheduling arms a timer");

    st.failures = 1;
    await timers.get(tid).run();
    ok(await jobExists(job.id), "failed revert keeps its row");
    ok(timers.has(tid), "failed revert while live arms a retry");
    ok(timers.get(tid).runAt > Date.now(), "retry is delayed");
    eq1(st.calls.length, 1, "one attempt so far");

    await timers.get(tid).run();
    ok(!(await jobExists(job.id)), "successful retry deletes the row");
    eq1(st.calls.length, 2, "retry sent once");
    eq1(st.calls[1], { entityId: 101, value: false, serverId: "A" }, "revert is bound to the job's server");
    ok(!timers.has(tid), "no timer left after success");

    // Cap: initial attempt + 3 retries, then the row waits for a restore.
    const capped = await addJob({ serverId: "A", entityId: entity });
    st.calls.length = 0;
    st.failures = Infinity;
    await restorePendingSwitchJobs(db, rust, "A");
    for (let i = 0; i < 3; i += 1) {
      ok(timers.has(timerId(capped)), `retry ${i + 1} armed`);
      await timers.get(timerId(capped)).run();
    }
    eq1(st.calls.length, 4, "initial attempt plus three retries");
    ok(!timers.has(timerId(capped)), "no timer after the retry cap");
    ok(await jobExists(capped), "capped job stays durable");

    // Reconnect recovery starts a fresh budget and delivers it.
    st.failures = 0;
    await restorePendingSwitchJobs(db, rust, "A");
    eq1(st.calls.length, 5, "restore after the cap retried once");
    ok(!(await jobExists(capped)), "restore deleted the delivered job");
  }

  // --- A2. Not live => nothing sent, row kept; wrong active server => nothing sent
  {
    const { rust, st, timers } = makeRust({ connected: false, activeServerId: null });
    const entity = await addEntity("A", 102);
    const jobId = await addJob({ serverId: "A", entityId: entity });
    await restorePendingSwitchJobs(db, rust, "A");
    eq1(st.calls.length, 0, "offline restore sends nothing");
    ok(await jobExists(jobId), "offline restore keeps the overdue row");

    await scheduleSwitchRevert(db, rust, {
      serverId: "A", entityDbId: entity, rustEntityId: 102, revertValue: true, delaySeconds: 0,
    });
    for (const timer of [...timers.values()]) await timer.run();
    eq1(st.calls.length, 0, "a timer firing offline sends nothing");
    eq1((await db.select().from(switchScheduledJobs).where(eq(switchScheduledJobs.entityId, entity))).length, 2, "rows kept offline");
    ok(timers.size === 0, "no retry loop while offline");

    // Server B becomes the active one: server A's job must not be sent to it.
    st.connected = true;
    st.activeServerId = "B";
    await restorePendingSwitchJobs(db, rust, "A");
    eq1(st.calls.length, 0, "other server active => no send");
    ok(await jobExists(jobId), "row kept while another server is active");

    // Automatic reconnect of A: connectionRestored => restore delivers both.
    st.activeServerId = "A";
    await restorePendingSwitchJobs(db, rust, "A");
    eq1(st.calls.length, 2, "reconnect restores both pending reverts");
    eq1((await db.select().from(switchScheduledJobs).where(eq(switchScheduledJobs.entityId, entity))).length, 0, "delivered rows removed");
  }

  // --- A3. Restore hold: no send before the wipe check; a wipe cancels the job
  {
    const { rust, st, timers } = makeRust();
    const entity = await addEntity("A", 103);
    const overdue = await addJob({ serverId: "A", entityId: entity });
    const future = await addJob({ serverId: "A", entityId: entity, runAt: secs(3600) });

    const release = holdSwitchRestore("A");
    await restorePendingSwitchJobs(db, rust, "A"); // the connectionRestored event
    eq1(st.calls.length, 0, "held restore sends nothing");
    ok(await jobExists(overdue), "held restore keeps the overdue row");
    ok(timers.has(timerId(future)), "held restore still arms future jobs");

    // Wipe check runs, deleting the server's jobs, before the hold is released.
    await cancelSwitchRevertJobs(db, rust, { serverId: "A" });
    release();
    await restorePendingSwitchJobs(db, rust, "A"); // explicit restore
    eq1(st.calls.length, 0, "nothing sent for wiped jobs");
    ok(!(await jobExists(overdue)) && !(await jobExists(future)), "wipe removed the rows");
    ok(timers.size === 0, "wipe removed the timers");

    // No wipe: the explicit restore after the hold delivers.
    const next = await addJob({ serverId: "A", entityId: entity });
    const release2 = holdSwitchRestore("A");
    await restorePendingSwitchJobs(db, rust, "A");
    eq1(st.calls.length, 0, "still held");
    release2();
    release2(); // releasing twice must not drop another hold
    await restorePendingSwitchJobs(db, rust, "A");
    eq1(st.calls.length, 1, "explicit restore delivers after release");
    ok(!(await jobExists(next)), "delivered row removed");

    // A hold also aborts an attempt already waiting to be sent.
    const inflight = await addJob({ serverId: "A", entityId: entity });
    st.calls.length = 0;
    st.gate = deferred();
    const running = restorePendingSwitchJobs(db, rust, "A");
    await flush();
    const release3 = holdSwitchRestore("A");
    st.gate.resolve();
    st.gate = null;
    await running;
    eq1(st.calls.length, 0, "hold aborted the queued send");
    ok(await jobExists(inflight), "aborted job stays durable");
    ok(timers.size === 0, "aborted job did not arm a retry");
    release3();
    await restorePendingSwitchJobs(db, rust, "A");
    eq1(st.calls.length, 1, "job delivered after the hold");
    ok(!(await jobExists(inflight)), "and then removed");
  }

  // --- A4. Duplicates: timer + restore + repeated restores send once
  {
    const { rust, st, timers } = makeRust();
    const entity = await addEntity("A", 104);
    await scheduleSwitchRevert(db, rust, {
      serverId: "A", entityDbId: entity, rustEntityId: 104, revertValue: false, delaySeconds: 0,
    });
    const [job] = await db.select().from(switchScheduledJobs).where(eq(switchScheduledJobs.entityId, entity));
    st.gate = deferred();
    const timer = timers.get(timerId(job.id));
    const runs = [
      timer.run(),
      timer.run(),
      restorePendingSwitchJobs(db, rust, "A"),
      restorePendingSwitchJobs(db, rust, "A"),
    ];
    await flush();
    st.gate.resolve();
    st.gate = null;
    await Promise.all(runs);
    await restorePendingSwitchJobs(db, rust, "A");
    eq1(st.calls.length, 1, "timer + restores + reconnect event send one revert");
    ok(!(await jobExists(job.id)), "row removed once");

    // Overdue jobs go out oldest first from one ordered query.
    const second = await addEntity("A", 105);
    const newer = await addJob({ serverId: "A", entityId: second, runAt: secs(-60) });
    const older = await addJob({ serverId: "A", entityId: entity, runAt: secs(-120) });
    st.calls.length = 0;
    await restorePendingSwitchJobs(db, rust, "A");
    eq1(st.calls.map((c) => c.entityId), [104, 105], "oldest overdue job first");
    ok(!(await jobExists(newer)) && !(await jobExists(older)), "both delivered");
  }

  // --- A5. Cancellation: filters, in-flight, armed retries, no resurrection
  {
    const { rust, st, timers } = makeRust();
    const entityA = await addEntity("A", 106);
    const entityB = await addEntity("B", 206);
    eq1(await cancelSwitchRevertJobs(db, rust, {}), 0, "empty filter cancels nothing");

    const jobA = await addJob({ serverId: "A", entityId: entityA, runAt: secs(600) });
    const jobB = await addJob({ serverId: "B", entityId: entityB, runAt: secs(600) });
    await restorePendingSwitchJobs(db, rust, "A");
    await restorePendingSwitchJobs(db, rust, "B");
    ok(timers.has(timerId(jobA)) && timers.has(timerId(jobB)), "future jobs armed");
    eq1(await cancelSwitchRevertJobs(db, rust, { serverId: "B", entityDbId: entityA }), 0, "entity + server filters are both applied");
    ok(await jobExists(jobA), "mismatched pair left the job alone");
    eq1(await cancelSwitchRevertJobs(db, rust, { serverId: "A", entityDbId: entityA }), 1, "matching pair cancels");
    ok(!(await jobExists(jobA)) && !timers.has(timerId(jobA)), "row and timer gone");
    ok(await jobExists(jobB), "other server's job untouched");
    await timers.get(timerId(jobB)).run().catch(() => {});
    await cancelSwitchRevertJobs(db, rust, { entityDbId: entityB });
    ok(!(await jobExists(jobB)), "entity filter cancels");

    // Cancelled while the send is queued: no send, no retry resurrected.
    const queued = await addJob({ serverId: "A", entityId: entityA });
    st.gate = deferred();
    st.failures = Infinity;
    const running = restorePendingSwitchJobs(db, rust, "A");
    await flush();
    await cancelSwitchRevertJobs(db, rust, { entityDbId: entityA });
    st.gate.resolve();
    st.gate = null;
    await running;
    eq1(st.calls.length, 0, "cancelled in-flight job never sent");
    ok(timers.size === 0, "cancelled job armed no retry");
    ok(!(await jobExists(queued)), "cancelled row stays deleted");

    // Cancelled after a failure armed its retry: timer is removed.
    const failing = await addJob({ serverId: "A", entityId: entityA });
    await restorePendingSwitchJobs(db, rust, "A");
    ok(timers.has(timerId(failing)), "failure armed a retry");
    const staleTimer = timers.get(timerId(failing));
    await cancelSwitchRevertJobs(db, rust, { serverId: "A" });
    ok(!timers.has(timerId(failing)), "cancel removed the retry timer");
    const before = st.calls.length;
    await staleTimer.run(); // a timer that already escaped cancelDelayed
    eq1(st.calls.length, before, "stale timer cannot resurrect a cancelled job");
    st.failures = 0;
    await restorePendingSwitchJobs(db, rust, "A");
    eq1(st.calls.length, before, "restore cannot resurrect it either");
  }

  // --- A6. Odd rows: wrong-server entity, early/clamped timer
  {
    const { rust, st, timers } = makeRust();
    const entityB = await addEntity("B", 207);
    const mismatched = await addJob({ serverId: "A", entityId: entityB });
    await restorePendingSwitchJobs(db, rust, "A");
    eq1(st.calls.length, 0, "entity from another server is never toggled");
    ok(!(await jobExists(mismatched)), "inconsistent row is dropped");

    const entityA = await addEntity("A", 107);
    const future = await addJob({ serverId: "A", entityId: entityA, runAt: secs(3600) });
    await restorePendingSwitchJobs(db, rust, "A");
    const early = timers.get(timerId(future));
    await early.run(); // fired early (e.g. clamped timer)
    eq1(st.calls.length, 0, "early timer does not revert");
    ok(await jobExists(future) && timers.has(timerId(future)), "early timer re-arms");

    await scheduleSwitchRevert(db, rust, {
      serverId: "A", entityDbId: entityA, rustEntityId: 107, revertValue: true, delaySeconds: 10 ** 9,
    });
    const huge = [...timers.values()].find((t) => t.runAt - Date.now() > 2 ** 31 - 5000 && t.id !== timerId(future));
    ok(huge && huge.runAt - Date.now() <= 2 ** 31, "huge delays are clamped below the setTimeout limit");
    await cancelSwitchRevertJobs(db, rust, { serverId: "A" });
  }
  console.log("PASS switch scheduler (durability, retry cap, reconnect, hold, cancel, targeting)");

  // --- B. Real manager: expected server is enforced when the request is sent
  {
    const { RustPlusManager } = await import(pathToFileURL(managerDist).href);
    const sends = [];
    const client = (label, firstResponse) => {
      let first = true;
      return {
        getEntityInfo(_id, cb) {
          cb({ response: { entityInfo: {} } });
        },
        setEntityValue(id, value, cb) {
          sends.push([label, id, value]);
          if (first && firstResponse) {
            first = false;
            cb(firstResponse);
          } else {
            cb({ response: {} });
          }
        },
        disconnect() {},
      };
    };
    const makeManager = (firstResponse) => {
      const manager = new RustPlusManager();
      for (const id of ["A", "B"]) {
        manager.connections.set(id, {
          credentials: { id },
          client: client(id, id === "A" ? firstResponse : undefined),
          subscribedEntities: new Set([7]),
        });
      }
      manager.activeServerId = "A";
      sends.length = 0;
      return manager;
    };
    const block = (manager) => {
      const gate = deferred();
      void manager.enqueueRustRequest(() => gate.promise);
      return gate;
    };

    let manager = makeManager();
    await assert.rejects(manager.toggleSwitch(7, true, { serverId: "B" }), /not the active connection/);
    eq1(sends, [], "wrong expected server sends nothing");
    await manager.toggleSwitch(7, true);
    eq1(sends, [["A", 7, true]], "untargeted toggle still uses the active server");
    sends.length = 0;
    await manager.toggleSwitch(7, false, { serverId: "A" });
    eq1(sends, [["A", 7, false]], "matching expected server sends");

    // Active server changes while the toggle waits in the queue.
    manager = makeManager();
    let gate = block(manager);
    await flush();
    let pending = manager.toggleSwitch(7, true, { serverId: "A" });
    const rejected = assert.rejects(pending, /not the active connection/);
    await flush();
    manager.activeServerId = "B";
    gate.resolve();
    await rejected;
    eq1(sends, [], "queued toggle did not hit the newly active server");

    // Aborted while queued.
    manager = makeManager();
    gate = block(manager);
    await flush();
    const controller = new AbortController();
    pending = manager.toggleSwitch(7, true, { serverId: "A", signal: controller.signal });
    const aborted = assert.rejects(pending, /abort/i);
    await flush();
    controller.abort();
    gate.resolve();
    await aborted;
    eq1(sends, [], "cancelled queued toggle was not sent");

    // Retry boundary: first attempt is rate limited; active server changes before the retry.
    manager = makeManager({ response: { error: { error: "rate_limit" } } });
    pending = manager.toggleSwitch(7, true, { serverId: "A" });
    const retried = assert.rejects(pending, /not the active connection/);
    await flush();
    eq1(sends, [["A", 7, true]], "first attempt was sent to the expected server");
    manager.activeServerId = "B";
    await retried;
    eq1(sends, [["A", 7, true]], "retry did not run against the newly active server");
    console.log("PASS manager expected-server binding at send and retry");
  }
} finally {
  console.warn = realWarn;
  console.error = realError;
  try {
    db.$client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows may keep sqlite handles until exit; the temp dir is disposable.
  }
}

console.log(`switch scheduler checks passed (${checks} assertions)`);
