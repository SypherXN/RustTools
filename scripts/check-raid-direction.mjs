/**
 * Offline checks for raid-direction automations. No sockets, no network, no live game.
 *
 *   A. Shared validation + ownership analysis.
 *   B. Real automation routes (create / update / enable) against a temp SQLite DB.
 *   C. Runtime (apps/api/src/lib/raid-direction.ts): ordering, 2s classification, cooldown,
 *      reset/stale discard, source-server-bound actions across awaits.
 *   D. Real RustPlusManager: connection epoch + bound team message.
 *
 * LIMITATION: events here are synthetic explicit-boolean samples. How a real Smart Alarm
 * broadcasts (OFF -> ON -> OFF) has NOT been verified against a live game fixture.
 *
 * Run after `npm run build`: node scripts/check-raid-direction.mjs
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { mock } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = (p) => path.join(repoRoot, p);
const needed = [
  "apps/api/dist/lib/raid-direction.js",
  "apps/api/dist/lib/raid-direction-rules.js",
  "apps/api/dist/lib/automation-engine.js",
  "apps/api/dist/routes/automation.js",
  "packages/rustplus-client/dist/index.js",
  "packages/shared/dist/index.js",
];
for (const file of needed) {
  if (!fs.existsSync(dist(file))) {
    console.error(`Missing ${file} — run \`npm run build\` first.`);
    process.exit(1);
  }
}

// Replace `ws` before the manager (and its Rust+ client) is imported: no real socket is ever
// opened. The E7 reconnect checks drive the REAL client/protobuf/manager through this transport.
const require = createRequire(import.meta.url);
const realSetTimeout = globalThis.setTimeout;
const fakeSockets = [];
const wire = { AppRequest: null, AppMessage: null, onSend: null };
class FakeWebSocket extends EventEmitter {
  constructor(address) {
    super();
    this.address = address;
    this.port = Number(String(address).split(":").pop());
    fakeSockets.push(this);
  }
  send(data) {
    wire.onSend?.(this, wire.AppRequest.decode(data));
  }
  terminate() {
    this.terminated = true;
    this.emit("close");
  }
  close() {}
}
const wsPath = require.resolve("ws");
require.cache[wsPath] = { id: wsPath, filename: wsPath, loaded: true, exports: FakeWebSocket, children: [], paths: [] };

process.env.NODE_ENV = "development";
process.env.DISCORD_GUILD_ID = "check-guild";
process.env.DISCORD_BOT_TOKEN = "check-bot-token";
process.env.DISCORD_ROLE_ADMIN = "role-admin";
process.env.DISCORD_ROLE_SWITCH = "role-switch";
process.env.DISCORD_ROLE_VIEW = "role-view";
process.env.SESSION_SECRET = "check-session-secret";
globalThis.fetch = async (url) => {
  const match = String(url).match(/\/guilds\/[^/]+\/members\/([^/]+)$/);
  if (!match) throw new Error(`Unexpected fetch in raid check: ${url}`);
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({ roles: match[1] === "admin-user" ? ["role-admin"] : [] }),
  };
};

const shared = await import("@rusttools/shared");
const dbModule = await import("@rusttools/db");
const { eq } = await import("drizzle-orm");
const { RaidDirectionService } = await import(pathToFileURL(dist("apps/api/dist/lib/raid-direction.js")).href);
const { dispatchAutomationEvent } = await import(pathToFileURL(dist("apps/api/dist/lib/automation-engine.js")).href);
const { registerAutomationRoutes } = await import(pathToFileURL(dist("apps/api/dist/routes/automation.js")).href);
const { RustPlusManager } = await import(pathToFileURL(dist("packages/rustplus-client/dist/index.js")).href);
const Fastify = (await import("fastify")).default;
const cookie = (await import("@fastify/cookie")).default;
const {
  createDatabase,
  runMigrations,
  automationRules,
  rustEntities,
  rustServers,
  sessions,
  switchGroupMembers,
  switchGroups,
  users,
} = dbModule;

let checks = 0;
const ok = (cond, msg) => {
  checks += 1;
  assert.ok(cond, msg);
};
const eq1 = (actual, expected, msg) => {
  checks += 1;
  assert.deepEqual(actual, expected, msg);
};

// Expected failures log through console; keep output readable but inspectable.
const logs = [];
const realLog = console.log;
const realWarn = console.warn;
const realError = console.error;
console.log = (...a) => logs.push(["log", ...a]);
console.warn = (...a) => logs.push(["warn", ...a]);
console.error = (...a) => logs.push(["error", ...a]);

const flush = async () => {
  for (let i = 0; i < 60; i += 1) await Promise.resolve();
};
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const tempRoot =
  process.platform === "win32" && process.env.LOCALAPPDATA && fs.existsSync(path.join(process.env.LOCALAPPDATA, "Temp", "opencode"))
    ? path.join(process.env.LOCALAPPDATA, "Temp", "opencode")
    : os.tmpdir();
const dir = fs.mkdtempSync(path.join(tempRoot, "raid-direction-check-"));

try {
  // ===================================================================================== A
  {
    const n = (t) => shared.normalizeRaidDirectionTrigger({ type: "raid_direction", ...t });
    const side = { raidMatch: "side", raidSide: "  North  ", raidOuterAlarmId: "o", raidInnerAlarmId: "i" };
    let r = n(side);
    ok(r.ok, "valid side accepted");
    eq1(
      r.trigger,
      {
        type: "raid_direction",
        raidMatch: "side",
        raidSide: "North",
        raidOuterAlarmId: "o",
        raidInnerAlarmId: "i",
        raidWindowSeconds: 20,
        raidCooldownSeconds: 60,
      },
      "defaults (20s window, 60s cooldown) and trimmed label",
    );
    ok(n({ ...side, raidMatch: undefined }).ok, "missing raidMatch means side");
    for (const bad of [
      { raidWindowSeconds: 0 },
      { raidWindowSeconds: 121 },
      { raidWindowSeconds: 1.5 },
      { raidWindowSeconds: "5" },
      { raidWindowSeconds: Number.NaN },
      { raidCooldownSeconds: -1 },
      { raidCooldownSeconds: 601 },
      { raidCooldownSeconds: 0.5 },
      { raidSide: "   " },
      { raidSide: "x".repeat(41) },
      { raidSide: "bad\u0007" },
      { raidOuterAlarmId: "i" },
      { raidOuterAlarmId: undefined },
      { raidInnerAlarmId: "" },
      { raidMatch: "all" },
    ]) {
      ok(!n({ ...side, ...bad }).ok, `rejects ${JSON.stringify(bad)}`);
    }
    ok(n({ ...side, raidWindowSeconds: 1, raidCooldownSeconds: 0 }).ok, "window 1 and cooldown 0 are valid");
    ok(n({ ...side, raidWindowSeconds: 120, raidCooldownSeconds: 600 }).ok, "window 120 and cooldown 600 are valid");
    ok(n({ ...side, raidSide: "x".repeat(40) }).ok, "40-char label is valid");

    r = n({ raidMatch: "multiple" });
    eq1(r.trigger, { type: "raid_direction", raidMatch: "multiple", raidCooldownSeconds: 60 }, "multiple: match + cooldown only");
    for (const extra of [{ raidSide: "N" }, { raidOuterAlarmId: "o" }, { raidInnerAlarmId: "i" }, { raidWindowSeconds: 5 }]) {
      ok(!n({ raidMatch: "multiple", ...extra }).ok, `multiple rejects ${JSON.stringify(extra)}`);
    }

    const rule = (id, enabled, t) => ({ id, enabled, trigger: { type: "raid_direction", ...t } });
    const s = (label, o, i) => ({ raidMatch: "side", raidSide: label, raidOuterAlarmId: o, raidInnerAlarmId: i });
    let a = shared.analyzeRaidRules([rule("1", true, s("North", "a", "b")), rule("2", true, s("South", "c", "d")), rule("3", true, { raidMatch: "multiple" })]);
    eq1(a.sides.map((x) => x.ruleId), ["1", "2"], "independent sides accepted");
    eq1(a.multiples.map((x) => x.ruleId), ["3"], "multiple rule listed");
    a = shared.analyzeRaidRules([rule("1", true, s("North", "a", "b")), rule("2", true, s("South", "b", "c"))]);
    eq1(a.sides, [], "an alarm shared across roles excludes both rules");
    ok(a.errors.has("1") && a.errors.has("2"), "both rules reported");
    a = shared.analyzeRaidRules([rule("1", true, s("North", "a", "b")), rule("2", true, s(" north ", "c", "d"))]);
    eq1(a.sides, [], "repeated label (case/space-insensitive) excludes both");
    a = shared.analyzeRaidRules([rule("1", true, s("North", "a", "b")), rule("2", false, s("North", "a", "b"))]);
    eq1(a.sides.map((x) => x.ruleId), ["1"], "disabled duplicates are ignored");
    ok(shared.raidUnsafeActionReason({ type: "toggle_switch", entityId: "x" }) !== null, "toggle_switch unsafe");
    ok(shared.raidUnsafeActionReason({ type: "toggle_switch_group", groupId: "g" }) !== null, "group without value unsafe");
    eq1(shared.raidUnsafeActionReason({ type: "toggle_switch_group", groupId: "g", switchValue: false }), null, "group with value ok");
    eq1(shared.raidUnsafeActionReason({ type: "set_switch", entityId: "x" }), null, "set_switch ok");
  }

  // ===================================================================================== DB
  const dbUrl = `file:${path.join(dir, "raid.db")}`;
  runMigrations(dbUrl);
  const db = createDatabase(dbUrl);
  const now = new Date();
  await db.insert(dbModule.fcmCredentials).values({
    id: "fcm-check",
    label: "check",
    configEncrypted: "enc",
    registeredAt: now,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  for (const [id, active] of [["A", true], ["B", false]]) {
    await db.insert(rustServers).values({
      fcmCredentialId: "fcm-check",
      id,
      name: `Server ${id}`,
      ip: "127.0.0.1",
      port: 28082,
      playerId: "76561198000000001",
      playerTokenEncrypted: "enc",
      isActive: active,
      createdAt: now,
      updatedAt: now,
    });
  }
  const addEntity = async (id, serverId, entityId, entityType) =>
    db.insert(rustEntities).values({ id, serverId, entityId, entityType, name: id, createdAt: now, updatedAt: now });
  // Server A alarms: rust entity ids 101.. ; switches 201..
  for (let i = 1; i <= 8; i += 1) await addEntity(`al${i}`, "A", 100 + i, "smart_alarm");
  await addEntity("swA1", "A", 201, "smart_switch");
  await addEntity("swA2", "A", 202, "smart_switch");
  await addEntity("monA", "A", 250, "storage_monitor");
  await addEntity("alB1", "B", 301, "smart_alarm");
  await addEntity("swB1", "B", 401, "smart_switch");
  for (const [id, serverId] of [["grpA", "A"], ["grpB", "B"]]) {
    await db.insert(switchGroups).values({ id, serverId, name: id, createdAt: now, updatedAt: now });
  }
  await db.insert(switchGroupMembers).values([
    { groupId: "grpA", entityId: "swA1" },
    { groupId: "grpA", entityId: "swB1" }, // stale foreign member must never be sent
  ]);

  // ===================================================================================== B
  {
    const sha = (t) => createHash("sha256").update(t).digest("hex");
    await db.insert(users).values({ id: "u-admin", discordId: "admin-user", discordUsername: "Admin", createdAt: now, updatedAt: now });
    await db.insert(sessions).values({
      id: "s-admin",
      userId: "u-admin",
      refreshTokenHash: sha("admin-token"),
      expiresAt: new Date(Date.now() + 3_600_000),
      createdAt: now,
    });
    const app = Fastify();
    await app.register(cookie, { secret: process.env.SESSION_SECRET });
    await registerAutomationRoutes(app, { db, rustPlus: {} });
    await app.ready();
    const call = async (method, url, payload) => {
      const res = await app.inject({
        method,
        url,
        headers: { cookie: "rusttools_refresh=admin-token", "content-type": "application/json" },
        payload: payload === undefined ? undefined : JSON.stringify(payload),
      });
      return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
    };
    const setSwitch = [{ type: "set_switch", entityId: "swA1", switchValue: true }];
    const side = (label, o, i, extra = {}) => ({
      name: `rule ${label}`,
      actions: setSwitch,
      trigger: { type: "raid_direction", raidMatch: "side", raidSide: label, raidOuterAlarmId: o, raidInnerAlarmId: i, ...extra },
    });
    const stored = async (id) => {
      const [row] = await db.select().from(automationRules).where(eq(automationRules.id, id));
      return row;
    };
    const rejects = async (payload, why) => {
      const before = (await db.select().from(automationRules)).length;
      const res = await call("POST", "/automation-rules", payload);
      eq1(res.status, 400, `create rejected: ${why}`);
      ok(typeof res.body.error === "string" && res.body.error.length > 0, `error text: ${why}`);
      eq1((await db.select().from(automationRules)).length, before, `nothing stored: ${why}`);
    };

    let res = await call("POST", "/automation-rules", side(" North ", "al1", "al2"));
    eq1(res.status, 200, `valid side created ${JSON.stringify(res.body)}`);
    const north = res.body.id;
    const row = await stored(north);
    eq1(
      JSON.parse(row.triggerJson),
      {
        type: "raid_direction",
        raidMatch: "side",
        raidSide: "North",
        raidOuterAlarmId: "al1",
        raidInnerAlarmId: "al2",
        raidWindowSeconds: 20,
        raidCooldownSeconds: 60,
      },
      "stored trigger is normalised with defaults",
    );
    ok(row.enabled === true, "enabled defaults to true");

    await rejects(side("Same", "al3", "al3"), "identical alarms");
    await rejects(side("Win0", "al3", "al4", { raidWindowSeconds: 0 }), "window 0");
    await rejects(side("Win121", "al3", "al4", { raidWindowSeconds: 121 }), "window 121");
    await rejects(side("WinFrac", "al3", "al4", { raidWindowSeconds: 2.5 }), "fractional window");
    await rejects(side("CdNeg", "al3", "al4", { raidCooldownSeconds: -1 }), "negative cooldown");
    await rejects(side("Cd601", "al3", "al4", { raidCooldownSeconds: 601 }), "cooldown 601");
    await rejects(side("Foreign", "al3", "alB1"), "alarm of another server");
    await rejects(side("NotAlarm", "al3", "swA1"), "non-alarm device");
    await rejects(side("Storage", "al3", "monA"), "storage monitor");
    await rejects(side("Ghost", "al3", "nope"), "unknown alarm id");
    await rejects(side("", "al3", "al4"), "empty label");
    await rejects(side("RepeatAlarm", "al2", "al4"), "alarm already used by an enabled side (inner)");
    await rejects(side("RepeatAlarm2", "al3", "al1"), "alarm already used by an enabled side (outer)");
    await rejects(side("north", "al3", "al4"), "repeated label (case-insensitive)");
    await rejects(
      { name: "m", actions: setSwitch, trigger: { type: "raid_direction", raidMatch: "multiple", raidSide: "x" } },
      "multiple with side fields",
    );
    await rejects({ ...side("Tog", "al3", "al4"), actions: [{ type: "toggle_switch", entityId: "swA1" }] }, "toggle_switch action");
    await rejects({ ...side("Grp", "al3", "al4"), actions: [{ type: "toggle_switch_group", groupId: "grpA" }] }, "group action without value");
    await rejects({ ...side("FSw", "al3", "al4"), actions: [{ type: "set_switch", entityId: "swB1", switchValue: true }] }, "foreign switch action");
    await rejects({ ...side("FGrp", "al3", "al4"), actions: [{ type: "toggle_switch_group", groupId: "grpB", switchValue: true }] }, "foreign group action");
    await rejects({ ...side("FCond", "al3", "al4"), conditions: [{ type: "switch_is", entityId: "swB1", switchValue: true }] }, "foreign condition device");

    res = await call("POST", "/automation-rules", side("South", "al3", "al4", { raidCooldownSeconds: 0, raidWindowSeconds: 120 }));
    eq1(res.status, 200, "second independent side created");
    const south = res.body.id;

    res = await call("POST", "/automation-rules", { name: "multi", actions: setSwitch, trigger: { type: "raid_direction", raidMatch: "multiple" } });
    eq1(res.status, 200, "multiple rule created");
    eq1(JSON.parse((await stored(res.body.id)).triggerJson), { type: "raid_direction", raidMatch: "multiple", raidCooldownSeconds: 60 }, "multiple stored minimal");

    // Disabled duplicates are allowed; enabling them is where the check bites.
    res = await call("POST", "/automation-rules", { ...side("North", "al1", "al2"), enabled: false });
    eq1(res.status, 200, "disabled duplicate side may be saved");
    const dup = res.body.id;
    res = await call("PATCH", `/automation-rules/${dup}`, { enabled: true });
    eq1(res.status, 400, "enabling a conflicting raid rule is rejected");
    eq1((await stored(dup)).enabled, false, "rule stays disabled after rejected enable");
    res = await call("PATCH", `/automation-rules/${north}`, { enabled: false });
    eq1(res.status, 200, "disabling is always allowed");
    res = await call("PATCH", `/automation-rules/${dup}`, { enabled: true });
    eq1(res.status, 200, "enabling succeeds once the conflict is gone");
    res = await call("PATCH", `/automation-rules/${north}`, { enabled: true });
    eq1(res.status, 400, "re-enabling the original now conflicts");

    // Update path: trigger edits and action edits are validated against the stored rule.
    const beforeJson = (await stored(south)).triggerJson;
    res = await call("PATCH", `/automation-rules/${south}`, { trigger: side("South", "al5", "al5").trigger });
    eq1(res.status, 400, "update with identical alarms rejected");
    res = await call("PATCH", `/automation-rules/${south}`, { trigger: side("South", "al1", "al6").trigger });
    eq1(res.status, 400, "update onto an alarm used by another enabled side rejected");
    res = await call("PATCH", `/automation-rules/${south}`, { actions: [{ type: "toggle_switch", entityId: "swA1" }] });
    eq1(res.status, 400, "update to an unsafe action rejected (trigger not in body)");
    eq1((await stored(south)).triggerJson, beforeJson, "rejected update left the stored rule untouched");
    res = await call("PATCH", `/automation-rules/${south}`, { trigger: side("South", "al5", "al6", { raidWindowSeconds: 30 }).trigger });
    eq1(res.status, 200, "valid update accepted");
    eq1(JSON.parse((await stored(south)).triggerJson).raidWindowSeconds, 30, "update stored");
    res = await call("PATCH", "/automation-rules/missing", { enabled: true });
    eq1(res.status, 404, "missing rule is 404");

    // Concurrent creates cannot both claim the same alarms.
    const race = await Promise.all([
      call("POST", "/automation-rules", side("RaceOne", "al7", "al8")),
      call("POST", "/automation-rules", side("RaceTwo", "al7", "al8")),
    ]);
    eq1(race.map((r) => r.status).sort(), [200, 400], "concurrent conflicting creates: exactly one wins");

    // Non-raid rules are untouched by the new validation.
    res = await call("POST", "/automation-rules", {
      name: "plain alarm",
      trigger: { type: "smart_alarm", entityId: "al1" },
      actions: [{ type: "toggle_switch", entityId: "swB1" }],
    });
    eq1(res.status, 200, "non-raid rules keep their previous behaviour");
    await app.close();
    await db.delete(automationRules);
  }

  // ===================================================================================== C
  const rawRule = (id, trigger, { enabled = true, conditions = [], actions = [] } = {}) => ({
    id,
    serverId: "A",
    name: id,
    enabled,
    triggerJson: JSON.stringify(trigger),
    conditionsJson: JSON.stringify(conditions),
    actionsJson: JSON.stringify(actions),
    createdAt: now,
    updatedAt: now,
  });
  const sideTrigger = (label, o, i, extra = {}) => ({
    type: "raid_direction",
    raidMatch: "side",
    raidSide: label,
    raidOuterAlarmId: o,
    raidInnerAlarmId: i,
    raidWindowSeconds: 20,
    raidCooldownSeconds: 60,
    ...extra,
  });
  const multiTrigger = (extra = {}) => ({ type: "raid_direction", raidMatch: "multiple", raidCooldownSeconds: 60, ...extra });
  const setRules = async (rules) => {
    await db.delete(automationRules);
    for (const r of rules) await db.insert(automationRules).values(r);
  };
  const ACT = (id) => [{ type: "set_switch", entityId: id, switchValue: true }];

  function harness(serviceDb = db) {
    const st = { connected: true, activeServerId: "A", epoch: 1, toggles: [], chats: [], toggleGate: null, nightOnly: false };
    const bind = (target) => {
      if (target?.signal?.aborted) throw new Error("aborted");
      if (target?.serverId !== undefined && st.activeServerId !== target.serverId) {
        throw new Error(`Rust+ server ${target.serverId} is not the active connection`);
      }
      if (target?.epoch !== undefined && target.epoch !== st.epoch) {
        throw new Error("Rust+ connection changed since this request was bound");
      }
    };
    const rust = {
      getStatus: () => ({ connected: st.connected, activeServerId: st.activeServerId }),
      getConnectionEpoch: () => st.epoch,
      async toggleSwitch(id, value, target) {
        if (st.toggleGate) await st.toggleGate.promise;
        bind(target);
        st.toggles.push([id, value, target?.serverId ?? null]);
      },
      async sendTeamMessage(message, target) {
        bind(target);
        st.chats.push([message, target?.serverId ?? null]);
      },
      async getTime(_onStale, target) {
        bind(target);
        return st.time !== undefined ? st.time : { isDay: !st.nightOnly };
      },
      async getTeamInfo(target) {
        bind(target);
        return { members: [] };
      },
      async getServerInfo(target) {
        bind(target);
        return { mapSize: 4000 };
      },
      async getEntityInfo(_id, target) {
        bind(target);
        return { payload: { value: true } };
      },
    };
    const events = [];
    const notifications = {
      webSocket: (n) => events.push(n),
      discord: async () => {},
    };
    let clock = 1_000_000;
    const timers = [];
    const raid = new RaidDirectionService(serviceDb, rust, notifications, {
      now: () => clock,
      setTimer: (fn, ms) => {
        const t = { fn, ms, cleared: false, fired: false };
        timers.push(t);
        return t;
      },
      clearTimer: (t) => {
        t.cleared = true;
      },
    });
    const h = {
      st,
      rust,
      raid,
      events,
      timers,
      raidEvents: () => events.filter((e) => e.event === "raidDirection").map((e) => e.payload),
      advance: (ms) => {
        clock += ms;
      },
      emit: (entityId, value, serverId = st.activeServerId, payload) => {
        raid.handleEntityChanged({ serverId, entityId, payload: payload ?? { value } });
      },
      /** Fire pending timers without waiting for rule runs (they may be gated). */
      fireNoWait() {
        for (const t of [...timers]) {
          if (!t.cleared && !t.fired) {
            t.fired = true;
            t.fn();
          }
        }
      },
      async fire() {
        h.fireNoWait();
        await raid.idle();
      },
      async baseline(...entityIds) {
        for (const id of entityIds) h.emit(id, false);
        await raid.idle();
      },
      /** outer rises, then inner rises `gapMs` later */
      async sideRaid(outer, inner, gapMs = 3000) {
        h.emit(outer, true);
        await raid.idle();
        h.advance(gapMs);
        h.emit(inner, true);
        await raid.idle();
      },
      flipServer(to) {
        st.activeServerId = to;
        st.epoch += 1;
      },
    };
    return h;
  }
  const N_OUT = 101, N_IN = 102, S_OUT = 103, S_IN = 104; // alarms al1..al4 (Rust entity ids)

  // -- basic side match, ordering, 2s fixed classification
  {
    await setRules([
      rawRule("north", sideTrigger("North", "al1", "al2"), { actions: ACT("swA1") }),
      rawRule("south", sideTrigger("South", "al3", "al4"), { actions: ACT("swA2") }),
    ]);
    const h = harness();
    await h.baseline(N_OUT, N_IN, S_OUT, S_IN);
    await h.sideRaid(N_OUT, N_IN);
    eq1(h.timers.length, 1, "one classification timer started by the first completed side");
    eq1(h.timers[0].ms, 2000, "classification window is a fixed 2000ms");
    eq1(h.st.toggles, [], "no action before classification");
    eq1(h.raidEvents(), [], "nothing surfaced before classification");
    await h.fire();
    eq1(h.raidEvents().map((e) => [e.kind, e.sides, e.serverId]), [["side", ["North"], "A"]], "classification surfaced");
    eq1(h.st.toggles, [[201, true, "A"]], "only the North rule ran, bound to server A");

    // inner before outer: no match
    const h2 = harness();
    await h2.baseline(N_OUT, N_IN);
    await h2.sideRaid(N_IN, N_OUT);
    eq1(h2.timers.length, 0, "inner then outer is not a match");

    // window: boundary passes, one ms over lapses
    for (const [gap, expected] of [[20000, 1], [20001, 0]]) {
      const h3 = harness();
      await h3.baseline(N_OUT, N_IN);
      await h3.sideRaid(N_OUT, N_IN, gap);
      eq1(h3.timers.length, expected, `gap ${gap}ms vs 20s window`);
    }

    // OFF -> ON is required; unknown / repeated state is not evidence
    const h4 = harness();
    h4.emit(N_OUT, true); // never seen OFF
    await h4.raid.idle();
    h4.emit(N_IN, true);
    await h4.raid.idle();
    eq1(h4.timers.length, 0, "ON without an observed OFF is ignored");
    h4.emit(N_OUT, true); // true -> true
    h4.emit(N_IN, true);
    await h4.raid.idle();
    eq1(h4.timers.length, 0, "ON -> ON is not a transition");
    for (const bad of [{ value: 1 }, { value: "true" }, {}, null, undefined, "x"]) {
      h4.emit(N_OUT, false, "A", bad);
    }
    h4.emit(N_OUT, true, "A", { value: 1 });
    await h4.raid.idle();
    eq1(h4.timers.length, 0, "non-boolean payloads are never evidence");

    // re-trigger after OFF works; consumed outer cannot be reused by a second inner
    const h5 = harness();
    await h5.baseline(N_OUT, N_IN);
    await h5.sideRaid(N_OUT, N_IN);
    h5.emit(N_IN, false);
    h5.emit(N_IN, true);
    await h5.raid.idle();
    eq1(h5.timers.length, 1, "a consumed outer does not match a second inner rise");
  }

  // -- multiple sides
  {
    await setRules([
      rawRule("north", sideTrigger("North", "al1", "al2"), { actions: ACT("swA1") }),
      rawRule("south", sideTrigger("South", "al3", "al4"), { actions: ACT("swA2") }),
      rawRule("multi", multiTrigger(), { actions: [{ type: "send_team_chat", message: "Multi-side raid!" }] }),
    ]);
    const h = harness();
    await h.baseline(N_OUT, N_IN, S_OUT, S_IN);
    h.emit(N_OUT, true);
    h.emit(S_OUT, true);
    await h.raid.idle();
    h.advance(1000);
    h.emit(N_IN, true);
    h.emit(S_IN, true);
    await h.raid.idle();
    await h.fire();
    eq1(h.raidEvents().map((e) => [e.kind, e.sides]), [["multiple", ["North", "South"]]], "two sides within 2s classify as multiple");
    eq1(h.st.toggles, [], "side rules stay quiet on multiple");
    eq1(h.st.chats, [["Multi-side raid!", "A"]], "multiple rule ran, chat bound to server A");

    await setRules([
      rawRule("north", sideTrigger("North", "al1", "al2"), { actions: ACT("swA1") }),
      rawRule("south", sideTrigger("South", "al3", "al4"), { actions: ACT("swA2") }),
    ]);
    const h2 = harness();
    await h2.baseline(N_OUT, N_IN, S_OUT, S_IN);
    h2.emit(N_OUT, true);
    h2.emit(S_OUT, true);
    h2.emit(N_IN, true);
    h2.emit(S_IN, true);
    await h2.raid.idle();
    await h2.fire();
    eq1(h2.raidEvents().map((e) => e.kind), ["multiple"], "multiple is still surfaced without a multiple rule");
    eq1(h2.st.toggles, [], "no side rule runs and no multiple rule exists");

    // a second side after the 2s window is a separate classification
    const h3 = harness();
    await h3.baseline(N_OUT, N_IN, S_OUT, S_IN);
    await h3.sideRaid(N_OUT, N_IN);
    await h3.fire();
    h3.advance(5000);
    await h3.sideRaid(S_OUT, S_IN);
    await h3.fire();
    eq1(h3.raidEvents().map((e) => [e.kind, e.sides]), [["side", ["North"]], ["side", ["South"]]], "sides 2s+ apart classify separately");
  }

  // -- surfacing is independent of actions/conditions/cooldown; cooldown behaviour
  {
    await setRules([
      rawRule("north", sideTrigger("North", "al1", "al2", { raidCooldownSeconds: 60 }), { actions: ACT("swA1") }),
    ]);
    const h = harness();
    await h.baseline(N_OUT, N_IN);
    await h.sideRaid(N_OUT, N_IN);
    await h.fire();
    h.emit(N_OUT, false);
    h.emit(N_IN, false);
    await h.raid.idle();
    h.advance(10_000);
    await h.sideRaid(N_OUT, N_IN);
    await h.fire();
    eq1(h.raidEvents().length, 2, "classification surfaced both times");
    eq1(h.st.toggles.length, 1, "second run inside the cooldown skipped its actions");
    h.emit(N_OUT, false);
    h.emit(N_IN, false);
    await h.raid.idle();
    h.advance(61_000);
    await h.sideRaid(N_OUT, N_IN);
    await h.fire();
    eq1(h.st.toggles.length, 2, "actions run again after the cooldown");

    await setRules([rawRule("north", sideTrigger("North", "al1", "al2", { raidCooldownSeconds: 0 }), { actions: ACT("swA1") })]);
    const z = harness();
    await z.baseline(N_OUT, N_IN);
    for (let i = 0; i < 2; i += 1) {
      await z.sideRaid(N_OUT, N_IN);
      await z.fire();
      z.emit(N_OUT, false);
      z.emit(N_IN, false);
      await z.raid.idle();
    }
    eq1(z.st.toggles.length, 2, "cooldown 0 runs every time");

    // conditions gate actions only, not classification
    await setRules([
      rawRule("north", sideTrigger("North", "al1", "al2"), { actions: ACT("swA1"), conditions: [{ type: "time_is_night" }] }),
    ]);
    const c = harness();
    await c.baseline(N_OUT, N_IN);
    await c.sideRaid(N_OUT, N_IN);
    await c.fire();
    eq1(c.raidEvents().length, 1, "classification surfaced even though a condition fails");
    eq1(c.st.toggles, [], "failing condition blocks actions");
    c.st.nightOnly = true;
    c.emit(N_OUT, false);
    c.emit(N_IN, false);
    await c.raid.idle();
    c.advance(1000);
    await c.sideRaid(N_OUT, N_IN);
    await c.fire();
    eq1(c.st.toggles, [[201, true, "A"]], "passing condition runs the action");

    // a throwing notification sink cannot block actions
    await setRules([rawRule("north", sideTrigger("North", "al1", "al2"), { actions: ACT("swA1") })]);
    const e = harness();
    e.raid.notifications.webSocket = () => {
      throw new Error("ws down");
    };
    await e.baseline(N_OUT, N_IN);
    await e.sideRaid(N_OUT, N_IN);
    await e.fire();
    eq1(e.st.toggles.length, 1, "actions run even if surfacing fails");
  }

  // -- cooldown reservation: concurrent bursts of the same rule cannot both pass
  for (const [cd, expectedRuns, expectedStored] of [[60, 1, 1], [0, 2, 0]]) {
    await setRules([
      rawRule("north", sideTrigger("North", "al1", "al2", { raidCooldownSeconds: cd }), {
        actions: ACT("swA1"),
        conditions: [{ type: "time_is_night" }],
      }),
    ]);
    const h = harness();
    h.st.nightOnly = true;
    const gate = deferred();
    const realTime = h.rust.getTime;
    h.rust.getTime = async () => {
      await gate.promise;
      return realTime();
    };
    await h.baseline(N_OUT, N_IN);
    await h.sideRaid(N_OUT, N_IN);
    h.fireNoWait();
    await flush(); // run 1 now waits on its conditions
    h.emit(N_OUT, false);
    h.emit(N_IN, false);
    await flush();
    h.emit(N_OUT, true);
    await flush();
    h.advance(3000);
    h.emit(N_IN, true);
    await flush();
    h.fireNoWait();
    await flush(); // run 2 passed the early cooldown check too and waits as well
    eq1(h.raidEvents().length, 2, `cooldown ${cd}: both bursts classified while run 1 is still evaluating`);
    eq1(h.st.toggles, [], `cooldown ${cd}: nothing ran before the conditions resolved`);
    gate.resolve();
    await h.raid.idle();
    eq1(h.st.toggles.length, expectedRuns, `cooldown ${cd}: concurrent runs allowed = ${expectedRuns}`);
    eq1(h.raid.cooldowns.size, expectedStored, `cooldown ${cd}: stored entries = ${expectedStored} (0 is never stored)`);
  }

  // -- classification window is measured on receipt times
  {
    await setRules([
      rawRule("north", sideTrigger("North", "al1", "al2"), { actions: ACT("swA1") }),
      rawRule("south", sideTrigger("South", "al3", "al4"), { actions: ACT("swA2") }),
    ]);
    // processing lag shortens the timer to what is left of the window
    for (const [lag, expectedMs] of [[0, 2000], [500, 1500], [2500, 0]]) {
      const h = harness();
      await h.baseline(N_OUT, N_IN);
      h.emit(N_OUT, true);
      await h.raid.idle();
      h.advance(1000);
      h.emit(N_IN, true); // received now ...
      h.advance(lag); // ... but processed `lag` ms later
      await h.raid.idle();
      eq1(h.timers.map((t) => t.ms), [expectedMs], `lag ${lag}ms leaves ${expectedMs}ms of the 2s window`);
      await h.fire();
      eq1(h.raidEvents().length, 1, `lag ${lag}ms: still classified once`);
    }

    // a candidate received after the window must not join (or wait behind) the expired burst,
    // even though the first burst's timer has not run yet
    const h = harness();
    await h.baseline(N_OUT, N_IN, S_OUT, S_IN);
    await h.sideRaid(N_OUT, N_IN);
    h.advance(2500);
    await h.sideRaid(S_OUT, S_IN, 500);
    eq1(h.timers.length, 2, "second burst has its own timer");
    ok(h.timers[0].cleared, "expired burst's timer was replaced");
    eq1(h.raidEvents().map((e) => [e.kind, e.sides]), [["side", ["North"]]], "expired burst classified alone, in order");
    await h.fire();
    eq1(h.raidEvents().map((e) => [e.kind, e.sides]), [["side", ["North"]], ["side", ["South"]]], "late candidate classified as its own side, not multiple");
    eq1(h.st.toggles, [[201, true, "A"], [202, true, "A"]], "each side ran its own rule, in order");

    // a hit received inside the window is kept even when the timer fires before it is processed
    const k = harness();
    await k.baseline(N_OUT, N_IN, S_OUT, S_IN);
    k.emit(S_OUT, true);
    k.emit(N_OUT, true);
    await k.raid.idle();
    k.advance(1000);
    k.emit(N_IN, true); // burst starts here
    await k.raid.idle();
    k.advance(1999);
    k.emit(S_IN, true); // received 1999ms into the window, still queued ...
    k.fireNoWait(); // ... when the timer fires (classification queues behind it)
    await k.raid.idle();
    eq1(k.timers.length, 1, "no extra burst was opened");
    eq1(k.raidEvents().map((e) => [e.kind, e.sides]), [["multiple", ["North", "South"]]], "in-window hit not dropped");
  }

  // -- cooldown storage follows configured rules
  {
    const north = (extra = {}, actions = ACT("swA1")) =>
      rawRule("north", sideTrigger("North", "al1", "al2"), { actions, ...extra });
    const south = () => rawRule("south", sideTrigger("South", "al3", "al4", { raidCooldownSeconds: 0 }), { actions: ACT("swA2") });
    await setRules([north(), south()]);
    const h = harness();
    await h.baseline(N_OUT, N_IN, S_OUT, S_IN);
    const reset = async (...ids) => {
      for (const id of ids) h.emit(id, false);
      await h.raid.idle();
      h.advance(3000);
    };
    await h.sideRaid(N_OUT, N_IN);
    await h.fire();
    eq1([...h.raid.cooldowns.keys()], ["north"], "cooldown stored for the rule that ran");
    await reset(N_OUT, N_IN);
    await h.sideRaid(S_OUT, S_IN);
    await h.fire();
    eq1([...h.raid.cooldowns.keys()], ["north"], "cooldown 0 rule is never stored");
    eq1(h.st.toggles.length, 2, "both sides ran once");

    await reset(S_OUT, S_IN);
    await h.sideRaid(N_OUT, N_IN);
    await h.fire();
    eq1(h.st.toggles.length, 2, "north still on cooldown inside its 60s");

    // edit: the cooldown does not carry over to the new rule content
    await db.update(automationRules).set({ actionsJson: JSON.stringify([{ type: "send_team_chat", message: "edited" }]) }).where(eq(automationRules.id, "north"));
    await reset(N_OUT, N_IN);
    await h.sideRaid(N_OUT, N_IN);
    await h.fire();
    eq1(h.st.chats, [["edited", "A"]], "edited rule is not blocked by the old cooldown");
    eq1([...h.raid.cooldowns.keys()], ["north"], "old entry replaced, not accumulated");

    // delete / disable: entries are pruned the next time the server's rules are loaded
    await db.delete(automationRules).where(eq(automationRules.id, "north"));
    await reset(S_OUT, S_IN);
    await h.sideRaid(S_OUT, S_IN);
    await h.fire();
    eq1(h.raid.cooldowns.size, 0, "deleted rule's cooldown is pruned");
    await db.insert(automationRules).values(north());
    await reset(N_OUT, N_IN);
    await h.sideRaid(N_OUT, N_IN);
    await h.fire();
    eq1(h.raid.cooldowns.size, 1, "recreated rule starts its own cooldown");
    await db.update(automationRules).set({ enabled: false }).where(eq(automationRules.id, "north"));
    await reset(S_OUT, S_IN);
    await h.sideRaid(S_OUT, S_IN);
    await h.fire();
    eq1(h.raid.cooldowns.size, 0, "disabled rule's cooldown is pruned");
  }

  // -- source server binding: foreign events, foreign alarms
  {
    await setRules([rawRule("north", sideTrigger("North", "al1", "al2"), { actions: ACT("swA1") })]);
    const h = harness();
    h.emit(N_OUT, false, "B");
    h.emit(N_IN, false, "B");
    await h.raid.idle();
    h.emit(N_OUT, true, "B");
    h.emit(N_IN, true, "B");
    await h.raid.idle();
    eq1(h.timers.length, 0, "events from a non-active server are ignored");
    // Same Rust entity ids on server A that belong to another server's DB row never match.
    const h2 = harness();
    await h2.baseline(301, 302);
    await h2.sideRaid(301, 302);
    eq1(h2.timers.length, 0, "an entity id that is not a server-A Smart Alarm never matches");
    // storage monitor / switch events with a boolean never start evidence
    const h3 = harness();
    await h3.baseline(201, 250);
    await h3.sideRaid(201, 250);
    eq1(h3.timers.length, 0, "non-alarm entities are ignored");
  }

  // -- reset / discard of pending evidence
  {
    await setRules([
      rawRule("north", sideTrigger("North", "al1", "al2"), { actions: ACT("swA1") }),
      rawRule("south", sideTrigger("South", "al3", "al4"), { actions: ACT("swA2") }),
    ]);
    const scenario = async (label, disturb, { afterOuter = false } = {}) => {
      const h = harness();
      await h.baseline(N_OUT, N_IN);
      if (afterOuter) {
        h.emit(N_OUT, true);
        await h.raid.idle();
        await disturb(h);
        h.advance(1000);
        await h.baseline(N_IN); // fresh baseline so the inner rise is a genuine transition
        h.emit(N_IN, true);
        await h.raid.idle();
        eq1(h.timers.filter((t) => !t.cleared).length, 0, `${label}: pending outer discarded`);
      } else {
        await h.sideRaid(N_OUT, N_IN);
        eq1(h.timers.filter((t) => !t.cleared).length, 1, `${label}: burst pending`);
        await disturb(h);
        await h.fire();
        eq1(h.raidEvents(), [], `${label}: classification discarded`);
        eq1(h.st.toggles, [], `${label}: no action after discard`);
      }
    };
    await scenario("active server change", async (h) => h.flipServer("B"), { afterOuter: true });
    await scenario("active server change", async (h) => h.flipServer("B"));
    await scenario("A->B->A flip", async (h) => {
      h.flipServer("B");
      h.flipServer("A");
    });
    await scenario("disconnect", async (h) => {
      h.st.connected = false;
      h.st.epoch += 1;
      h.raid.reset("A");
    });
    await scenario("explicit reset (connectionLost)", async (h) => h.raid.reset("A"), { afterOuter: true });
    await scenario("explicit reset (wipe)", async (h) => h.raid.reset("A"));
  }
  {
    // reset(other) must NOT discard evidence
    await setRules([rawRule("north", sideTrigger("North", "al1", "al2"), { actions: ACT("swA1") })]);
    const h = harness();
    await h.baseline(N_OUT, N_IN);
    await h.sideRaid(N_OUT, N_IN);
    h.raid.reset("B");
    await h.fire();
    eq1(h.raidEvents().length, 1, "resetting another server keeps this server's evidence");
  }

  // -- rule edits during pending evidence (snapshot validation)
  {
    const base = () => rawRule("north", sideTrigger("North", "al1", "al2"), { actions: ACT("swA1") });
    const mutate = {
      "rule disabled": () => db.update(automationRules).set({ enabled: false }).where(eq(automationRules.id, "north")),
      "rule deleted": () => db.delete(automationRules).where(eq(automationRules.id, "north")),
      "alarms changed": () =>
        db.update(automationRules).set({ triggerJson: JSON.stringify(sideTrigger("North", "al5", "al6")) }).where(eq(automationRules.id, "north")),
      "actions changed (same second)": () =>
        db.update(automationRules).set({ actionsJson: JSON.stringify(ACT("swA2")) }).where(eq(automationRules.id, "north")),
      "window changed": () =>
        db.update(automationRules).set({ triggerJson: JSON.stringify(sideTrigger("North", "al1", "al2", { raidWindowSeconds: 5 })) }).where(eq(automationRules.id, "north")),
    };
    for (const [label, apply] of Object.entries(mutate)) {
      await setRules([base()]);
      const h = harness();
      await h.baseline(N_OUT, N_IN);
      await h.sideRaid(N_OUT, N_IN);
      await apply();
      await h.fire();
      eq1(h.raidEvents(), [], `${label}: pending classification discarded`);
      eq1(h.st.toggles, [], `${label}: no stale action`);
    }
    // one of two candidates edited: whole burst discarded, never downgraded to a single side
    await setRules([
      base(),
      rawRule("south", sideTrigger("South", "al3", "al4"), { actions: ACT("swA2") }),
    ]);
    const h = harness();
    await h.baseline(N_OUT, N_IN, S_OUT, S_IN);
    h.emit(N_OUT, true);
    h.emit(S_OUT, true);
    h.emit(N_IN, true);
    h.emit(S_IN, true);
    await h.raid.idle();
    await db.update(automationRules).set({ enabled: false }).where(eq(automationRules.id, "south"));
    await h.fire();
    eq1(h.raidEvents(), [], "multi-side burst with one side disabled is not downgraded to a single side");
    eq1(h.st.toggles, [], "and runs nothing");

    // outer pending, then rule edited: the old outer cannot complete the new rule
    await setRules([base()]);
    const p = harness();
    await p.baseline(N_OUT, N_IN);
    p.emit(N_OUT, true);
    await p.raid.idle();
    await db.update(automationRules).set({ actionsJson: JSON.stringify(ACT("swA2")) }).where(eq(automationRules.id, "north"));
    p.advance(1000);
    p.emit(N_IN, true);
    await p.raid.idle();
    eq1(p.timers.length, 0, "an outer seen under the old rule does not complete the edited rule");
  }

  // -- conflicting / invalid stored rules are ignored by the runtime
  {
    await setRules([
      rawRule("r1", sideTrigger("North", "al1", "al2"), { actions: ACT("swA1") }),
      rawRule("r2", sideTrigger("South", "al2", "al3"), { actions: ACT("swA2") }),
    ]);
    const h = harness();
    await h.baseline(N_OUT, N_IN, S_OUT);
    await h.sideRaid(N_OUT, N_IN);
    eq1(h.timers.length, 0, "rules sharing an alarm are both ignored at runtime");
    await setRules([
      rawRule("bad", sideTrigger("Bad", "al1", "al1"), { actions: ACT("swA1") }),
      rawRule("badwin", sideTrigger("Bad2", "al3", "al4", { raidWindowSeconds: 999 }), { actions: ACT("swA1") }),
    ]);
    const g = harness();
    await g.baseline(N_OUT, N_IN, S_OUT, S_IN);
    await g.sideRaid(S_OUT, S_IN);
    eq1(g.timers.length, 0, "invalid stored rules are ignored at runtime");
  }

  // -- bound actions across awaits
  {
    // Server flips while the first action is in flight: the second action is never sent.
    await setRules([
      rawRule("north", sideTrigger("North", "al1", "al2"), {
        actions: [
          { type: "set_switch", entityId: "swA1", switchValue: true },
          { type: "send_team_chat", message: "Raid north" },
          { type: "set_switch", entityId: "swA2", switchValue: true },
        ],
      }),
    ]);
    const h = harness();
    await h.baseline(N_OUT, N_IN);
    await h.sideRaid(N_OUT, N_IN);
    h.st.toggleGate = deferred();
    h.timers[0].fired = true;
    h.timers[0].fn();
    await flush();
    h.flipServer("B"); // first toggle is still waiting
    h.st.toggleGate.resolve();
    await h.raid.idle();
    eq1(h.st.toggles, [], "in-flight toggle bound to A fails once B is active");
    eq1(h.st.chats, [], "later actions are not sent after the source went stale");

    // Flip happens between actions (after the first send completed).
    await setRules([
      rawRule("north", sideTrigger("North", "al1", "al2"), {
        actions: [
          { type: "set_switch", entityId: "swA1", switchValue: true },
          { type: "send_team_chat", message: "Raid north" },
          { type: "set_switch", entityId: "swA2", switchValue: true },
        ],
      }),
    ]);
    const k = harness();
    await k.baseline(N_OUT, N_IN);
    await k.sideRaid(N_OUT, N_IN);
    const realToggle = k.rust.toggleSwitch;
    k.rust.toggleSwitch = async (id, value, target) => {
      await realToggle(id, value, target);
      k.flipServer("B");
    };
    await k.fire();
    eq1(k.st.toggles, [[201, true, "A"]], "first action sent to A before the flip");
    eq1(k.st.chats, [], "no chat sent to B after the flip");

    // Flip while conditions are evaluating (unbound reads): actions never run.
    await setRules([
      rawRule("north", sideTrigger("North", "al1", "al2"), { actions: ACT("swA1"), conditions: [{ type: "time_is_night" }] }),
    ]);
    const m = harness();
    await m.baseline(N_OUT, N_IN);
    await m.sideRaid(N_OUT, N_IN);
    m.st.nightOnly = true;
    const realTime = m.rust.getTime;
    m.rust.getTime = async () => {
      const value = await realTime();
      m.flipServer("B");
      return value;
    };
    await m.fire();
    eq1(m.st.toggles, [], "condition data read across a server change is discarded");

    // Foreign / unsafe stored actions never reach the manager (rows bypassing the API).
    await setRules([
      rawRule("north", sideTrigger("North", "al1", "al2"), {
        actions: [
          { type: "set_switch", entityId: "swB1", switchValue: true },
          { type: "toggle_switch", entityId: "swA1" },
          { type: "toggle_switch_group", groupId: "grpA" },
          { type: "toggle_switch_group", groupId: "grpA", switchValue: false },
          { type: "send_team_chat", message: "ok" },
        ],
      }),
    ]);
    const u = harness();
    await u.baseline(N_OUT, N_IN);
    await u.sideRaid(N_OUT, N_IN);
    await u.fire();
    eq1(u.st.toggles, [[201, false, "A"]], "only the explicit same-server group member was switched");
    eq1(u.st.chats, [["ok", "A"]], "team chat carries the source server binding");
  }

  // -- the generic dispatcher never runs raid rules
  {
    await setRules([rawRule("north", sideTrigger("North", "al1", "al2"), { actions: ACT("swA1") })]);
    const h = harness();
    await dispatchAutomationEvent(db, h.rust, { webSocket() {}, discord: async () => {} }, "A", "raid_direction", {});
    eq1(h.st.toggles, [], "dispatchAutomationEvent ignores raid_direction");
  }

  // ===================================================================================== D
  {
    const sends = [];
    const mkClient = (label) => ({
      sendTeamMessage(message, cb) {
        sends.push([label, message]);
        cb({ response: {} });
      },
      disconnect() {},
    });
    const manager = new RustPlusManager();
    for (const id of ["A", "B"]) {
      manager.connections.set(id, { credentials: { id }, client: mkClient(id), subscribedEntities: new Set() });
    }
    manager.activeServerId = "A";
    const e0 = manager.getConnectionEpoch();
    await manager.sendTeamMessage("plain");
    eq1(sends, [["A", "plain"]], "untargeted team message still uses the active server");
    await assert.rejects(manager.sendTeamMessage("bound", { serverId: "B" }), /not the active connection/);
    eq1(sends.length, 1, "team message bound to a non-active server sends nothing");
    await manager.sendTeamMessage("bound", { serverId: "A" });
    eq1(sends.at(-1), ["A", "bound"], "team message bound to the active server sends");
    eq1(manager.getConnectionEpoch(), e0, "sending does not move the epoch");
    manager.setActiveServer("B");
    const e1 = manager.getConnectionEpoch();
    ok(e1 > e0, "setActiveServer bumps the connection epoch");
    manager.setActiveServer("A");
    ok(manager.getConnectionEpoch() > e1, "A -> B -> A is distinguishable by epoch");
    const e2 = manager.getConnectionEpoch();
    await manager.disconnectServer("B");
    ok(manager.getConnectionEpoch() > e2, "disconnecting a server bumps the epoch");
    // queued bound message fails at the real send after the active server changes
    manager.connections.set("B", { credentials: { id: "B" }, client: mkClient("B"), subscribedEntities: new Set() });
    const gate = deferred();
    void manager.enqueueRustRequest(() => gate.promise);
    await flush();
    const queued = assert.rejects(manager.sendTeamMessage("late", { serverId: "A" }), /not the active connection/);
    await flush();
    manager.setActiveServer("B");
    gate.resolve();
    await queued;
    ok(!sends.some(([, m]) => m === "late"), "queued bound team message never reaches the new server");
  }

  // Cache scoping: a manager that holds two connections must not serve one server's cached
  // reads or entity pushes while the other is active. (The app's own activation path disconnects
  // the previous server first, which clears the caches; this guards the manager API itself.)
  {
    const mkClient = (label) => ({
      getTime(cb) {
        cb({ response: { time: { label } } });
      },
      disconnect() {},
    });
    const manager = new RustPlusManager();
    for (const id of ["A", "B"]) {
      manager.connections.set(id, { credentials: { id }, client: mkClient(id), subscribedEntities: new Set() });
    }
    manager.activeServerId = "A";
    eq1((await manager.getTime()).label, "A", "active server A answers");
    manager.setActiveServer("B");
    eq1((await manager.getTime()).label, "B", "selecting B does not serve A's cached read");
    manager.setActiveServer("A");
    eq1((await manager.getTime()).label, "A", "and back to A is fresh again");

    // entity push from the non-active connection must not enter the shared entity cache
    manager.entityInfoCache.clear();
    const push = (serverId) =>
      manager.handleClientMessage(serverId, { broadcast: { entityChanged: { entityId: 7, payload: { value: true } } } });
    push("B");
    ok(!manager.entityInfoCache.has(7), "a push from a non-active server is not cached");
    push("A");
    ok(manager.entityInfoCache.has(7), "a push from the active server is cached");
    manager.setActiveServer("A");
    ok(!manager.entityInfoCache.has(7), "any selection starts a new epoch with empty caches");
  }

  // ===================================================================================== E
  // Adversarial interleavings. E1-E3 use the real protobuf decoder and the service; E4-E5 the
  // service with a fake manager; E6 the real manager (and the service on top of it).
  const protobuf = require("protobufjs");
  const root = await protobuf.load(path.join(repoRoot, "node_modules/@liamcottle/rustplus.js/rustplus.proto"));
  const AppMessage = root.lookupType("rustplus.AppMessage");
  wire.AppRequest = root.lookupType("rustplus.AppRequest");
  wire.AppMessage = AppMessage;
  const decoded = (obj) => AppMessage.decode(AppMessage.encode(AppMessage.create(obj)).finish());
  const decodedChange = (entityId, payload) =>
    decoded({ broadcast: { entityChanged: { entityId, payload } } }).broadcast.entityChanged.payload;
  const decodedInfo = (payload) => decoded({ response: { seq: 1, entityInfo: { type: 2, payload } } }).response.entityInfo;
  const decodedTime = (time) =>
    decoded({ response: { seq: 1, time: { dayLengthMinutes: 60, timeScale: 1, sunrise: 7.5, sunset: 19.5, time } } }).response.time;
  const north = (extra = {}) => rawRule("north", sideTrigger("North", "al1", "al2"), { actions: ACT("swA1"), ...extra });

  // -- E1: protobuf defaults. An absent optional bool reads `false` through the prototype.
  {
    const absent = decodedChange(101, {});
    const off = decodedChange(101, { value: false });
    const on = decodedChange(101, { value: true });
    ok(absent.value === false, "decoder: an absent optional bool reads as an inherited false");
    ok(!Object.prototype.hasOwnProperty.call(absent, "value"), "decoder: ...but is not an own field");
    ok(Object.prototype.hasOwnProperty.call(off, "value") && off.value === false, "decoder: an encoded false is an own field");
    eq1([absent, off, on].map((p) => shared.explicitPayloadValue(p)), [null, false, true], "explicitPayloadValue: absent/false/true");
    eq1(
      [decodedInfo({}), decodedInfo({ value: false }), decodedInfo({ value: true })].map((i) => shared.explicitEntityInfoValue(i)),
      [null, false, true],
      "explicitEntityInfoValue: absent/false/true",
    );
    eq1(shared.explicitEntityInfoValue({ value: true }), null, "an info without its payload wrapper is not a sample");

    await setRules([north()]);
    // absent is not an OFF sample, so the following ON is not an edge
    const h = harness();
    h.emit(N_OUT, false, "A", absent);
    h.emit(N_IN, false, "A", absent);
    await h.raid.idle();
    h.emit(N_OUT, true, "A", on);
    await h.raid.idle();
    h.advance(1000);
    h.emit(N_IN, true, "A", on);
    await h.raid.idle();
    eq1(h.timers.length, 0, "decoded absent values never become an OFF baseline");
    // an encoded OFF is
    const g = harness();
    g.emit(N_OUT, false, "A", off);
    g.emit(N_IN, false, "A", off);
    await g.raid.idle();
    g.emit(N_OUT, true, "A", on);
    await g.raid.idle();
    g.advance(1000);
    g.emit(N_IN, true, "A", on);
    await g.raid.idle();
    eq1(g.timers.length, 1, "decoded explicit OFF then ON is a normal edge");
    // an ON message that lost its value (default false) must not read as OFF either
    g.emit(N_OUT, false, "A", absent);
    eq1(g.raid.session.samples.get(N_OUT), true, "an absent-value broadcast leaves the last explicit sample alone");
  }

  // -- E2: protocol-shaped time (AppTime has time/sunrise/sunset, not isDay); unknown fails closed
  {
    const cases = [
      [decodedTime(22), "time_is_night", true],
      [decodedTime(22), "time_is_day", false],
      [decodedTime(12), "time_is_day", true],
      [decodedTime(12), "time_is_night", false],
      [{ time: 12 }, "time_is_night", false],
      [{ time: 12 }, "time_is_day", false],
      [{}, "time_is_day", false],
      [{}, "time_is_night", false],
    ];
    for (const [time, condition, runs] of cases) {
      await setRules([north({ conditions: [{ type: condition }] })]);
      const h = harness();
      h.st.time = time;
      await h.baseline(N_OUT, N_IN);
      await h.sideRaid(N_OUT, N_IN);
      await h.fire();
      eq1(h.raidEvents().length, 1, `${condition} @ ${JSON.stringify(time).slice(0, 40)}: classification still surfaced`);
      eq1(h.st.toggles.length, runs ? 1 : 0, `${condition} @ ${JSON.stringify(time).slice(0, 40)} -> ${runs ? "runs" : "blocked"}`);
    }
  }

  // -- E3: cold start baseline + reconnect (synthetic; real game semantics unverified)
  {
    await setRules([north()]);
    const info = (v) => (v === undefined ? decodedInfo({}) : decodedInfo({ value: v }));
    const seed = (h, entityId, i, epoch = h.st.epoch, serverId = "A") =>
      h.raid.handleEntityBaseline({ serverId, entityId, epoch, info: i });

    // cold start: no OFF broadcast was ever seen, only subscription answers
    const h = harness();
    seed(h, N_OUT, info(false));
    seed(h, N_IN, info(false));
    await h.sideRaid(N_OUT, N_IN);
    await h.fire();
    eq1(h.raidEvents().length, 1, "cold start: seeded OFF baseline lets the first raid classify");
    eq1(h.st.toggles, [[201, true, "A"]], "cold start: and run its actions");

    // a baseline is state, not an edge
    const b = harness();
    seed(b, N_OUT, info(true));
    seed(b, N_IN, info(true));
    await b.raid.idle();
    eq1(b.timers.length, 0, "an ON baseline starts nothing");
    b.emit(N_OUT, true);
    b.emit(N_IN, true);
    await b.raid.idle();
    eq1(b.timers.length, 0, "ON baseline then ON broadcast is not an edge");
    b.emit(N_OUT, false);
    b.emit(N_IN, false);
    await b.raid.idle();
    await b.sideRaid(N_OUT, N_IN);
    eq1(b.timers.length, 1, "ON baseline, then OFF, then ON is an edge");

    // a late/stale seed never overrides a newer broadcast sample
    const l = harness();
    l.emit(N_OUT, true);
    await l.raid.idle();
    seed(l, N_OUT, info(false));
    eq1(l.raid.session.samples.get(N_OUT), true, "late seed does not overwrite a broadcast sample");
    l.emit(N_OUT, true); // would be an edge had the seed overridden the sample with false
    await l.raid.idle();
    eq1(l.raid.session.sides.size, 0, "...so a repeated ON stays a non-edge");

    // seeds from the wrong epoch / server / without an explicit value are dropped
    const d = harness();
    seed(d, N_OUT, info(false), d.st.epoch - 1);
    seed(d, N_IN, info(false), d.st.epoch, "B");
    seed(d, S_OUT, info(undefined));
    seed(d, S_IN, { type: 2 });
    eq1(d.raid.session, null, "stale-epoch, foreign-server and value-less seeds create nothing");
    d.st.connected = false;
    seed(d, N_OUT, info(false));
    eq1(d.raid.session, null, "a seed while disconnected creates nothing");

    // reconnect: pending state is gone; a late seed from the old epoch must not restore it
    const r = harness();
    seed(r, N_OUT, info(false));
    seed(r, N_IN, info(false));
    await r.sideRaid(N_OUT, N_IN);
    const oldEpoch = r.st.epoch;
    r.st.epoch += 1; // reconnect
    r.raid.reset("A");
    seed(r, N_OUT, info(false), oldEpoch); // late answer from the previous connection
    r.emit(N_OUT, true);
    r.emit(N_IN, true);
    await r.raid.idle();
    await r.fire();
    eq1(r.raidEvents(), [], "after reconnect nothing from the old connection survives");
    r.emit(N_OUT, false);
    r.emit(N_IN, false);
    await r.raid.idle();
    r.advance(3000);
    await r.sideRaid(N_OUT, N_IN);
    await r.fire();
    eq1(r.raidEvents().length, 1, "after reconnect a fresh OFF baseline works again");
  }

  // -- E4: stale queued actions and reads across A -> B -> A (same server id, new epoch)
  {
    await setRules([
      north({
        actions: [
          { type: "set_switch", entityId: "swA1", switchValue: true },
          { type: "send_team_chat", message: "late" },
        ],
      }),
    ]);
    const h = harness();
    await h.baseline(N_OUT, N_IN);
    await h.sideRaid(N_OUT, N_IN);
    h.st.toggleGate = deferred();
    h.fireNoWait();
    await flush();
    h.flipServer("B");
    h.flipServer("A"); // active server is "A" again, but it is a different connection epoch
    h.st.toggleGate.resolve();
    await h.raid.idle();
    eq1(h.st.toggles, [], "queued toggle bound to the old A epoch is rejected after A -> B -> A");
    eq1(h.st.chats, [], "and the following chat is never sent");

    await setRules([north({ conditions: [{ type: "time_is_night" }] })]);
    const k = harness();
    k.st.nightOnly = true;
    await k.baseline(N_OUT, N_IN);
    await k.sideRaid(N_OUT, N_IN);
    const realTime = k.rust.getTime;
    k.rust.getTime = async (...args) => {
      const value = await realTime(...args);
      k.flipServer("B");
      k.flipServer("A");
      return value;
    };
    await k.fire();
    eq1(k.st.toggles, [], "a decision read that straddles A -> B -> A is discarded");
  }

  // -- E5: the Discord channel lookup awaits; a reset during it must stop the post
  {
    await db.insert(dbModule.discordGuildChannels).values({ guildId: "check-guild", purpose: "default", channelId: "chan-1", updatedAt: now });
    await setRules([north({ actions: [{ type: "send_discord", message: "raid" }] })]);
    const posts = [];
    const tap = (query, hook) =>
      new Proxy(query, {
        get(target, prop) {
          if (prop === "then") {
            return (resolve, reject) =>
              target.then((value) => {
                hook();
                return value;
              }).then(resolve, reject);
          }
          const value = target[prop];
          if (typeof value !== "function") return value;
          return (...args) => {
            const next = value.apply(target, args);
            return next && typeof next === "object" ? tap(next, hook) : next;
          };
        },
      });
    const hookedDb = (hook) =>
      new Proxy(db, {
        get(target, prop) {
          if (prop !== "select") {
            const value = target[prop];
            return typeof value === "function" ? value.bind(target) : value;
          }
          return (...args) => {
            const select = target.select(...args);
            return new Proxy(select, {
              get(s, name) {
                if (name === "from") {
                  return (table) => {
                    const built = s.from(table);
                    return table === dbModule.discordGuildChannels ? tap(built, hook) : built;
                  };
                }
                const value = s[name];
                return typeof value === "function" ? value.bind(s) : value;
              },
            });
          };
        },
      });
    for (const flip of [false, true]) {
      let hh;
      const h = harness(hookedDb(() => {
        if (flip) hh.flipServer("B");
      }));
      hh = h;
      h.raid.notifications.discord = async (n) => {
        posts.push(n);
      };
      await h.baseline(N_OUT, N_IN);
      await h.sideRaid(N_OUT, N_IN);
      await h.fire();
      eq1(posts.length, flip ? 0 : 1, flip ? "no Discord post after the source went stale during the lookup" : "control: Discord post is sent");
      if (!flip) eq1(posts[0].channelId, "chan-1", "control: configured channel used");
      posts.length = 0;
    }
  }

  // -- E6: real manager
  {
    const noop = () => {};
    const makeReal = () => {
      const calls = [];
      const hold = new Map(); // "A:getTime" -> calls still allowed through before holding
      const held = new Map(); // "A:getTime" -> release functions
      const noInfoFirst = new Set();
      const rateLimit = new Map(); // "A:getEntityInfo" -> { skip, times }
      const values = { A: { 201: true, 7: true }, B: { 201: false, 7: false } };
      const respond = (label, name, message, cb) => {
        const key = `${label}:${name}`;
        if (hold.has(key)) {
          const skip = hold.get(key);
          if (skip > 0) {
            hold.set(key, skip - 1);
          } else {
            held.set(key, [...(held.get(key) ?? []), () => cb(message)]);
            return;
          }
        }
        cb(message);
      };
      const client = (label) => ({
        getTime(cb) {
          calls.push([label, "getTime"]);
          respond(label, "getTime", { response: { time: { label, isDay: true } } }, cb);
        },
        getTeamInfo(cb) {
          calls.push([label, "getTeamInfo"]);
          respond(label, "getTeamInfo", { response: { teamInfo: { members: [] } } }, cb);
        },
        getInfo(cb) {
          calls.push([label, "getInfo"]);
          respond(label, "getInfo", { response: { info: { mapSize: 4000 } } }, cb);
        },
        getEntityInfo(id, cb) {
          calls.push([label, "getEntityInfo", id]);
          const key = `${label}:${id}`;
          const limit = rateLimit.get(`${label}:getEntityInfo`);
          if (limit) {
            if (limit.skip > 0) limit.skip -= 1;
            else if (limit.times > 0) {
              limit.times -= 1;
              return respond(label, "getEntityInfo", { response: { error: { error: "rate_limit" } } }, cb);
            }
          }
          if (noInfoFirst.delete(key)) return respond(label, "getEntityInfo", { response: {} }, cb);
          respond(label, "getEntityInfo", { response: { entityInfo: { type: 1, payload: { value: values[label][id] ?? false } } } }, cb);
        },
        setEntityValue(id, value, cb) {
          calls.push([label, "setEntityValue", id, value]);
          cb({ response: {} });
        },
        sendTeamMessage(message, cb) {
          calls.push([label, "sendTeamMessage", message]);
          cb({ response: {} });
        },
        disconnect: noop,
      });
      const m = new RustPlusManager();
      for (const id of ["A", "B"]) {
        m.connections.set(id, { credentials: { id }, client: client(id), subscribedEntities: new Set() });
      }
      m.activeServerId = "A";
      return { m, calls, hold, held, noInfoFirst, rateLimit, values };
    };
    const release = (r, key) => (r.held.get(key) ?? []).shift()();

    // (a) a late answer from an old epoch neither refills the cache nor removes a newer in-flight read
    {
      const r = makeReal();
      r.hold.set("A:getTime", 0);
      r.hold.set("B:getTime", 0);
      const first = r.m.getTime();
      await flush();
      r.m.setActiveServer("B");
      const second = r.m.getTime();
      ok(r.m.readInflight.has("time"), "the new epoch's read is in flight");
      release(r, "A:getTime");
      eq1((await first).label, "A", "the old caller still receives its own answer");
      await flush();
      ok(!r.m.readCache.has("time"), "late old answer did not refill the cache");
      ok(r.m.readInflight.has("time"), "late old answer did not delete the newer in-flight read");
      eq1(r.calls.filter((c) => c[0] === "B" && c[1] === "getTime").length, 1, "B's read is the one in flight");
      const joined = r.m.getTime(); // must join B's read, not start a third request
      await flush();
      eq1(r.calls.filter((c) => c[1] === "getTime").length, 2, "a concurrent caller joined the in-flight read");
      release(r, "B:getTime");
      eq1((await second).label, "B", "new epoch is answered by B");
      eq1((await joined).label, "B", "joined caller gets B too");
      eq1((await r.m.getTime()).label, "B", "and B's answer is what gets cached");
      eq1(r.calls.filter((c) => c[1] === "getTime").map((c) => c[0]), ["A", "B"], "one request per server, none repeated");
    }

    // (b) late entity writes: subscription and plain read
    {
      const r = makeReal();
      const baselines = [];
      r.m.eventBus.on("entityBaseline", (e) => baselines.push(e));
      r.hold.set("A:getEntityInfo", 0);
      const sub = r.m.subscribeEntity(7);
      await flush();
      r.m.setActiveServer("B");
      release(r, "A:getEntityInfo");
      await sub;
      ok(!r.m.entityInfoCache.has(7), "late subscription answer did not enter the entity cache");
      ok(!r.m.connections.get("A").subscribedEntities.has(7), "...did not mark the entity subscribed");
      eq1(baselines, [], "...and seeded no baseline");
      r.hold.clear();
      await r.m.subscribeEntity(7);
      eq1(
        baselines.map((b) => [b.serverId, b.entityId, b.epoch === r.m.getConnectionEpoch(), b.info.payload.value]),
        [["B", 7, true, false]],
        "a current subscription emits a baseline from the answering server and epoch",
      );

      const q = makeReal();
      q.noInfoFirst.add("A:8");
      q.hold.set("A:getEntityInfo", 1); // subscribe answered (without info), the follow-up read is held
      const read = q.m.getEntityInfo(8);
      await flush();
      q.m.setActiveServer("B");
      release(q, "A:getEntityInfo");
      ok((await read) != null, "late plain read still answers its own caller");
      ok(!q.m.entityInfoCache.has(8), "late plain read did not enter the entity cache");
    }

    // (c) targets carry the epoch: A -> B -> A is rejected at the actual send/read
    {
      const r = makeReal();
      r.m.connections.get("A").subscribedEntities.add(7);
      const gate = deferred();
      void r.m.enqueueRustRequest(() => gate.promise);
      await flush();
      const t = { serverId: "A", epoch: r.m.getConnectionEpoch() };
      const pending = [
        assert.rejects(r.m.toggleSwitch(7, true, t), /changed since/),
        assert.rejects(r.m.sendTeamMessage("x", t), /changed since/),
        assert.rejects(r.m.getTime(undefined, t), /changed since/),
        assert.rejects(r.m.getEntityInfo(9, t), /changed since/),
      ];
      await flush();
      r.m.setActiveServer("B");
      r.m.setActiveServer("A");
      gate.resolve();
      await Promise.all(pending);
      eq1(r.calls.filter((c) => c[1] === "setEntityValue" || c[1] === "sendTeamMessage").length, 0, "nothing was sent after A -> B -> A");
      await r.m.toggleSwitch(7, true, { serverId: "A", epoch: r.m.getConnectionEpoch() });
      eq1(r.calls.filter((c) => c[1] === "setEntityValue").length, 1, "a target captured in the new epoch works");
    }

    // (d) service on the real manager: a delayed A read must not decide after B (colliding entity id 201)
    {
      const stub = { webSocket() {}, discord: async () => {} };
      const mkRaid = (r) => {
        let clock = 5_000_000;
        const timers = [];
        const raid = new RaidDirectionService(db, r.m, stub, {
          now: () => clock,
          setTimer: (fn, ms) => {
            const t = { fn, ms, cleared: false, fired: false };
            timers.push(t);
            return t;
          },
          clearTimer: (t) => {
            t.cleared = true;
          },
        });
        const evt = (entityId, value) => raid.handleEntityChanged({ serverId: "A", entityId, payload: { value } });
        return {
          raid,
          evt,
          tick: (ms) => {
            clock += ms;
          },
          fire: () => {
            for (const t of timers) if (!t.cleared && !t.fired) { t.fired = true; t.fn(); }
          },
        };
      };
      for (const [label, flips] of [["control", []], ["A->B", ["B"]], ["A->B->A", ["B", "A"]]]) {
        await setRules([
          north({
            actions: ACT("swA2"),
            conditions: [{ type: "switch_is", entityId: "swA1", switchValue: true }],
          }),
        ]);
        const r = makeReal(); // A says 201 is ON, B says 201 is OFF
        const x = mkRaid(r);
        for (const id of [N_OUT, N_IN]) x.evt(id, false);
        await x.raid.idle();
        x.evt(N_OUT, true);
        await x.raid.idle();
        x.tick(1000);
        x.evt(N_IN, true);
        await x.raid.idle();
        r.hold.set("A:getEntityInfo", 0);
        x.fire();
        for (let i = 0; i < 60 && !r.held.get("A:getEntityInfo")?.length; i += 1) await flush();
        ok(r.held.get("A:getEntityInfo")?.length === 1, `${label}: the decision read is in flight on A`);
        for (const id of flips) r.m.setActiveServer(id);
        r.hold.delete("A:getEntityInfo");
        release(r, "A:getEntityInfo");
        await x.raid.idle();
        const acted = r.calls.filter((c) => c[1] === "setEntityValue");
        if (flips.length === 0) {
          eq1(acted.map((c) => [c[0], c[2], c[3]]), [["A", 202, true]], `${label}: the in-epoch read decides and the action runs on A`);
        } else {
          eq1(acted, [], `${label}: the late A read decided nothing`);
          ok(!r.calls.some((c) => c[0] === "B" && c[1] === "getEntityInfo"), `${label}: no read was redirected to B`);
          ok(!r.m.entityInfoCache.has(201), `${label}: the late answer is not cached under the colliding id`);
        }
      }
    }

    // (e) retry path: A is rate limited, the selection moves to B during the backoff, and B has
    //     an entity with the same id. The retry must not go to B or stamp A's answer into B's epoch.
    {
      mock.timers.enable({ apis: ["setTimeout"] });
      try {
        // unbound caller: keeps its own connection (A), but nothing is cached under B's epoch
        const r = makeReal();
        r.noInfoFirst.add("A:201"); // the subscription answers without info, so a plain read follows
        r.rateLimit.set("A:getEntityInfo", { skip: 1, times: 1 }); // ...and that read is rate limited once
        const read = r.m.getEntityInfo(201);
        for (let i = 0; i < 30; i += 1) await flush();
        eq1(r.calls.filter((c) => c[1] === "getEntityInfo").length, 2, "subscribe + first (rate limited) read went to A");
        r.m.setActiveServer("B"); // during the backoff
        mock.timers.tick(1000);
        const answer = await read;
        eq1(answer.payload.value, true, "the unbound caller still gets its own server's (A) answer");
        eq1(r.calls.filter((c) => c[1] === "getEntityInfo").map((c) => c[0]), ["A", "A", "A"], "the retry stayed on A");
        ok(!r.calls.some((c) => c[0] === "B"), "nothing was sent to B");
        ok(!r.m.entityInfoCache.has(201), "A's retried answer was not cached under B's epoch");
        // B's own read of the colliding id is therefore not poisoned
        eq1((await r.m.getEntityInfo(201)).payload.value, false, "B reads its own entity 201");

        // bound caller: the retry is refused once the selection moved
        const q = makeReal();
        q.noInfoFirst.add("A:201");
        q.rateLimit.set("A:getEntityInfo", { skip: 1, times: 1 });
        const target = { serverId: "A", epoch: q.m.getConnectionEpoch() };
        const bound = assert.rejects(q.m.getEntityInfo(201, target), /changed since|not the active/);
        for (let i = 0; i < 30; i += 1) await flush();
        q.m.setActiveServer("B");
        mock.timers.tick(1000);
        await bound;
        eq1(q.calls.filter((c) => c[1] === "getEntityInfo").length, 2, "the bound retry was never sent");
        ok(!q.m.entityInfoCache.has(201), "and nothing was cached");
      } finally {
        mock.timers.reset();
      }
    }

    // (f) a callback that arrives after its timeout (or twice) must not reach the picker
    {
      mock.timers.enable({ apis: ["setTimeout"] });
      try {
        const r = makeReal();
        const baselines = [];
        r.m.eventBus.on("entityBaseline", (e) => baselines.push(e));
        r.hold.set("A:getEntityInfo", 0);
        const sub = r.m.subscribeEntity(7);
        for (let i = 0; i < 30; i += 1) await flush();
        const [firstAttempt] = r.held.get("A:getEntityInfo");
        mock.timers.tick(30_000); // attempt 1 times out
        for (let i = 0; i < 30; i += 1) await flush();
        mock.timers.tick(1000); // retry backoff -> attempt 2 is sent (and held)
        for (let i = 0; i < 30; i += 1) await flush();
        eq1(r.held.get("A:getEntityInfo").length, 2, "attempt 2 was sent after the timeout");
        firstAttempt(); // the late answer of the timed-out attempt
        for (let i = 0; i < 10; i += 1) await flush();
        ok(!r.m.entityInfoCache.has(7), "a timed-out attempt's late answer did not fill the cache");
        ok(!r.m.connections.get("A").subscribedEntities.has(7), "...did not mark the entity subscribed");
        eq1(baselines, [], "...and emitted no baseline");
        const secondAttempt = r.held.get("A:getEntityInfo")[1];
        secondAttempt();
        await sub;
        secondAttempt(); // duplicate callback
        eq1(baselines.length, 1, "the live attempt emits exactly one baseline, duplicates ignored");
        ok(r.m.entityInfoCache.has(7), "the live attempt filled the cache");
      } finally {
        mock.timers.reset();
      }
    }
  }

  // -- E7: automatic reconnect through the REAL manager/client/protobuf over a fake transport
  {
    const waitFor = async (predicate, label) => {
      const started = Date.now();
      while (!predicate()) {
        if (Date.now() - started > 5000) throw new Error(`timeout: ${label}`);
        await new Promise((resolve) => realSetTimeout(resolve, 5));
      }
    };
    const creds = (id, port) => ({
      id,
      ip: "127.0.0.1",
      port,
      playerId: "76561198000000001",
      playerToken: "123",
      name: `Server ${id}`,
    });
    const credsA = creds("A", 28081);
    const credsB = creds("B", 28082);
    const KINDS = ["getEntityInfo", "setEntityValue", "sendTeamMessage"];
    const transport = { requests: [], values: {}, hold: () => false, held: [], noValue: new Set() };
    wire.onSend = (socket, req) => {
      const kind = KINDS.find((k) => Object.prototype.hasOwnProperty.call(req, k)) ?? "other";
      transport.requests.push({ socket, port: socket.port, kind, entityId: req.entityId, value: req.setEntityValue?.value });
      const message =
        kind === "getEntityInfo"
          ? {
              response: {
                seq: req.seq,
                entityInfo: {
                  type: 2,
                  payload: transport.noValue.has(req.entityId)
                    ? {} // value field absent on the wire
                    : { value: transport.values[socket.port]?.[req.entityId] ?? false },
                },
              },
            }
          : { response: { seq: req.seq, success: {} } };
      const deliver = () => socket.emit("message", wire.AppMessage.encode(wire.AppMessage.create(message)).finish());
      if (transport.hold(socket, kind)) transport.held.push(deliver);
      else queueMicrotask(deliver);
    };
    const asked = (port, entityIds, since = 0) =>
      transport.requests.slice(since).filter((r) => r.port === port && r.kind === "getEntityInfo" && entityIds.includes(r.entityId));
    const push = (socket, entityId, value) =>
      socket.emit(
        "message",
        wire.AppMessage.encode(wire.AppMessage.create({ broadcast: { entityChanged: { entityId, payload: { value } } } })).finish(),
      );
    const mkSystem = () => {
      const manager = new RustPlusManager();
      const order = [];
      const events = [];
      const timers = [];
      let clock = 9_000_000;
      const service = new RaidDirectionService(db, manager, { webSocket: (n) => events.push(n), discord: async () => {} }, {
        now: () => clock,
        setTimer: (fn, ms) => {
          const t = { fn, ms, cleared: false, fired: false };
          timers.push(t);
          return t;
        },
        clearTimer: (t) => {
          t.cleared = true;
        },
      });
      // Wired exactly like startPhase2Listeners.
      manager.eventBus.on("connectionLost", (e) => {
        order.push("connectionLost");
        service.reset(e.serverId);
      });
      manager.eventBus.on("connectionRestored", (e) => {
        order.push("connectionRestored");
        service.reset(e.serverId);
      });
      manager.eventBus.on("entityBaseline", (e) => {
        order.push(`entityBaseline:${e.entityId}@${e.epoch}`);
        service.handleEntityBaseline(e);
      });
      manager.eventBus.on("entityChanged", (e) => service.handleEntityChanged(e));
      return {
        manager,
        service,
        order,
        events,
        tick: (ms) => {
          clock += ms;
        },
        fire: () => {
          for (const t of timers) if (!t.cleared && !t.fired) { t.fired = true; t.fn(); }
        },
      };
    };
    const open = async (manager, c) => {
      const index = fakeSockets.length;
      const connected = manager.connectServer(c);
      await waitFor(() => fakeSockets.length > index, `socket for ${c.id}`);
      fakeSockets[index].emit("open");
      await connected;
      return fakeSockets[index];
    };

    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      // R1: the active server drops and reconnects by itself; baseline reaches the raid service
      {
        await setRules([north({ conditions: [] })]);
        transport.values = { 28081: { 101: false, 102: false, 201: false } };
        const s = mkSystem();
        const first = await open(s.manager, credsA);
        for (const id of [101, 102]) await s.manager.subscribeEntity(id);
        eq1([...s.manager.connections.get("A").subscribedEntities].sort(), [101, 102], "both alarms subscribed on the first connection");
        eq1(s.service.session.samples.get(101), false, "initial subscription seeded the baseline");

        s.order.length = 0;
        transport.requests.length = 0;
        first.emit("close");
        eq1(s.service.session, null, "the drop discarded the raid session");
        const index = fakeSockets.length;
        mock.timers.tick(5_000);
        await waitFor(() => fakeSockets.length > index, "retry socket");
        const retry = fakeSockets[index];
        retry.emit("open");
        await waitFor(() => s.service.session?.samples.get(101) === false && s.service.session?.samples.get(102) === false, "baseline after reconnect");
        const epoch = s.manager.getConnectionEpoch();
        eq1(s.order[0], "connectionLost", "connectionLost first");
        eq1(s.order[1], "connectionRestored", "connectionRestored before any baseline");
        eq1(s.order.slice(2).sort(), [`entityBaseline:101@${epoch}`, `entityBaseline:102@${epoch}`], "one current-epoch baseline per alarm after connectionRestored");
        eq1(
          transport.requests.filter((r) => r.kind === "getEntityInfo").map((r) => [r.entityId, r.socket === retry]),
          [[101, true], [102, true]],
          "the re-subscription went out on the NEW socket of the reconnecting server",
        );
        eq1(s.service.session.serverId, "A", "session is for the reconnected source server");
        eq1(s.service.session.epoch, epoch, "and for the current epoch");

        // cold raid on the fresh connection: only the subscription answers say the alarms are OFF
        push(retry, 101, true);
        s.tick(3000);
        push(retry, 102, true);
        await s.service.idle();
        s.fire();
        await s.service.idle();
        eq1(s.events.filter((e) => e.event === "raidDirection").map((e) => e.payload.sides), [["North"]], "raid classified after an automatic reconnect");
        eq1(
          transport.requests.filter((r) => r.kind === "setEntityValue").map((r) => [r.port, r.entityId, r.value, r.socket === retry]),
          [[28081, 201, true, true]],
          "the action was sent on the reconnected socket",
        );
        await s.manager.disconnectAll();
      }

      // R2: a NON-active server reconnecting must not resubscribe its entities on the active server
      {
        transport.values = { 28081: {}, 28082: {} };
        const s = mkSystem();
        await open(s.manager, credsA); // becomes active
        const b = await open(s.manager, credsB);
        eq1(s.manager.getStatus().activeServerId, "A", "A is the active server");
        s.manager.connections.get("B").subscribedEntities.add(301).add(302);
        transport.requests.length = 0;
        const index = fakeSockets.length;
        b.emit("close");
        mock.timers.tick(5_000);
        await waitFor(() => fakeSockets.length > index, "B retry socket");
        fakeSockets[index].emit("open");
        await waitFor(() => s.manager.connections.has("B"), "B back");
        for (let i = 0; i < 40; i += 1) await flush();
        await new Promise((resolve) => realSetTimeout(resolve, 20));
        eq1(asked(28081, [301, 302]), [], "B's entities were not subscribed on the active server A");
        await s.manager.disconnectAll();
      }

      // R3: the active selection changes while the re-subscribe loop is running
      {
        transport.values = { 28081: {}, 28082: {} };
        const s = mkSystem();
        const a = await open(s.manager, credsA);
        await open(s.manager, credsB);
        s.manager.connections.get("A").subscribedEntities.add(101).add(102).add(103);
        transport.requests.length = 0;
        transport.hold = (socket, kind) => kind === "getEntityInfo" && socket.port === 28081;
        const index = fakeSockets.length;
        a.emit("close");
        mock.timers.tick(5_000);
        await waitFor(() => fakeSockets.length > index, "A retry socket");
        fakeSockets[index].emit("open");
        await waitFor(() => asked(28081, [101]).length === 1, "first re-subscribe request");
        s.manager.setActiveServer("B"); // selection moves mid-loop
        transport.hold = () => false;
        for (const deliver of transport.held.splice(0)) deliver();
        for (let i = 0; i < 40; i += 1) await flush();
        await new Promise((resolve) => realSetTimeout(resolve, 20));
        eq1(asked(28082, [101, 102, 103]), [], "no A entity was subscribed on the newly selected server B");
        eq1(asked(28081, [101, 102, 103]).map((r) => r.entityId), [101], "the loop stopped after the selection changed");
        await s.manager.disconnectAll();
      }

      // R4: switch_is on decoded protobuf state, from both shapes the manager can hand back:
      //     a cached entityChanged push (bare AppEntityPayload) and a getEntityInfo answer
      //     (AppEntityInfo wrapper). Explicit false is a value; an absent value is unknown.
      {
        const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
        const cases = [
          // [via, state on the wire, wanted switchValue, expected to run]
          ["push", true, true, true],
          ["push", false, true, false],
          ["push", false, false, true],
          ["push", undefined, false, false],
          ["push", undefined, true, false],
          ["answer", true, true, true],
          ["answer", false, true, false],
          ["answer", false, false, true],
          ["answer", undefined, false, false],
          ["answer", undefined, true, false],
        ];
        for (const [via, state, wanted, runs] of cases) {
          const label = `${via} ${state === undefined ? "absent" : state}, wants ${wanted}`;
          await setRules([
            north({ actions: ACT("swA2"), conditions: [{ type: "switch_is", entityId: "swA1", switchValue: wanted }] }),
          ]);
          transport.values = { 28081: { 101: false, 102: false, 201: state } };
          transport.noValue = new Set(via === "answer" && state === undefined ? [201] : []);
          const s = mkSystem();
          // the context reads are not what this case is about
          s.manager.getTime = async () => ({ time: 12, sunrise: 7.5, sunset: 19.5 });
          s.manager.getTeamInfo = async () => ({ members: [] });
          s.manager.getServerInfo = async () => ({ mapSize: 4000 });
          const sock = await open(s.manager, credsA);
          for (const id of [101, 102]) await s.manager.subscribeEntity(id);
          if (via === "push") {
            sock.emit(
              "message",
              wire.AppMessage.encode(
                wire.AppMessage.create({
                  broadcast: { entityChanged: { entityId: 201, payload: state === undefined ? {} : { value: state } } },
                }),
              ).finish(),
            );
            const cached = s.manager.entityInfoCache.get(201)?.value;
            ok(cached && !hasOwn(cached, "payload"), `${label}: the manager cached the bare payload shape`);
          }
          transport.requests.length = 0;
          push(sock, 101, true);
          s.tick(3000);
          push(sock, 102, true);
          await s.service.idle();
          s.fire();
          await s.service.idle();
          eq1(s.events.filter((e) => e.event === "raidDirection").length, 1, `${label}: classified`);
          eq1(
            transport.requests.filter((r) => r.kind === "setEntityValue").length,
            runs ? 1 : 0,
            `${label}: action ${runs ? "runs" : "blocked"}`,
          );
          if (via === "push") {
            eq1(asked(28081, [201]).length, 0, `${label}: decided from the cached push, no request`);
          }
          await s.manager.disconnectAll();
        }
        transport.noValue = new Set();
      }
    } finally {
      mock.timers.reset();
    }
  }

  console.log = realLog;
  console.warn = realWarn;
  console.error = realError;
  console.log(`raid direction checks OK (${checks} assertions)`);
} catch (err) {
  console.log = realLog;
  console.warn = realWarn;
  console.error = realError;
  const tail = logs.slice(-8);
  if (tail.length) console.error("recent logs:", tail);
  throw err;
} finally {
  console.log = realLog;
  console.warn = realWarn;
  console.error = realError;
  try {
    // Best effort: the SQLite file can stay locked on Windows until the process exits.
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // leave the temp dir behind
  }
}
