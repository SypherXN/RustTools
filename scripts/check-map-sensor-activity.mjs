/**
 * Focused offline check for the web side of "which sensor circles recently triggered".
 * Loads the pure helper module (transpiled in memory; its shared import is re-pointed at the
 * built shared package) and reads the hook/render sources. No network, no browser.
 *
 * Requires a normal build of shared first (`npm run build`, or the shared workspace build).
 * Run: node scripts/check-map-sensor-activity.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const ts = require("typescript");
const read = (p) => fs.readFileSync(path.join(repoRoot, p), "utf8");

const sharedDist = path.join(repoRoot, "packages/shared/dist/index.js");
if (!fs.existsSync(sharedDist)) {
  console.error("Missing packages/shared/dist/index.js — build shared first.");
  process.exit(1);
}
const shared = await import(pathToFileURL(sharedDist).href);
if (typeof shared.MAP_SENSOR_ACTIVITY_WINDOW_MS !== "number") {
  console.error("Built shared lacks MAP_SENSOR_ACTIVITY_WINDOW_MS — rebuild shared (npm run build).");
  process.exit(1);
}

const helperSrc = read("apps/web/src/lib/map-sensor-activity.ts");
assert.ok(!/export const SENSOR_ACTIVITY_WINDOW_MS\s*=\s*\d/.test(helperSrc), "window comes from shared, not a local literal");
assert.ok(!/interface SensorActivity(Entry|Response)/.test(helperSrc), "wire types come from shared");
const js = ts
  .transpileModule(helperSrc, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  })
  .outputText.replace(/from\s+["']@rusttools\/shared["']/, `from ${JSON.stringify(pathToFileURL(sharedDist).href)}`);
const h = await import(`data:text/javascript;base64,${Buffer.from(js).toString("base64")}`);

const W = h.SENSOR_ACTIVITY_WINDOW_MS;
assert.equal(W, shared.MAP_SENSOR_ACTIVITY_WINDOW_MS, "web uses the shared window");
assert.equal(W, 60_000);

const asOf = 1_000_000;
const start = 5_000; // local monotonic clock, unrelated to server time
const row = (markerId, alarmEntityDbId, ago) => ({ markerId, alarmEntityDbId, roseAt: asOf - ago });
const key = h.markerAlarmKey;

// Expiry: server-clock remaining, anchored at request start (conservative).
let ex = h.activityExpiries({ asOf, activity: [row("m1", "a1", 50_000)] }, start);
assert.equal(ex.get(key("m1", "a1")).expiresAt, start + 10_000, "reopened at +50 s: about 10 s left");
assert.equal(ex.get(key("m1", "a1")).markerId, "m1");
assert.equal(ex.get(key("m1", "a1")).alarmEntityDbId, "a1");
ex = h.activityExpiries({ asOf, activity: [row("m1", "a1", 0)] }, start);
assert.equal(ex.get(key("m1", "a1")).expiresAt, start + W, "just rose: full window from request start, not receipt");
assert.equal(h.activityExpiries({ asOf, activity: [row("m1", "a1", W)] }, start).size, 0, "exactly expired is dropped");
assert.equal(h.activityExpiries({ asOf, activity: [row("m1", "a1", 61_000)] }, start).size, 0, "stale is dropped");
ex = h.activityExpiries({ asOf, activity: [row("m1", "a1", 10_000)] }, start);
assert.ok(ex.get(key("m1", "a1")).expiresAt <= start + 3_000 + 50_000, "latency never extends the highlight");

// Malformed rows ignored; duplicates of the same marker+alarm keep the latest rise.
ex = h.activityExpiries(
  {
    asOf,
    activity: [
      row("m1", "a1", 40_000),
      row("m1", "a1", 5_000),
      { markerId: "", alarmEntityDbId: "a1", roseAt: asOf },
      { markerId: "m3", alarmEntityDbId: "", roseAt: asOf },
      { markerId: "m4", alarmEntityDbId: "a2", roseAt: Number.NaN },
    ],
  },
  start,
);
assert.deepEqual([...ex.keys()], [key("m1", "a1")]);
assert.equal(ex.get(key("m1", "a1")).expiresAt, start + 55_000);
assert.equal(h.activityExpiries({ asOf: Number.NaN, activity: [] }, start).size, 0, "bad snapshot ignored");
assert.notEqual(key("m1", "a1"), key("m1a", "1"), "key cannot be forged by concatenation");

assert.deepEqual([...h.activeActivityKeys(ex, start + 54_999)], [key("m1", "a1")]);
assert.equal(h.activeActivityKeys(ex, start + 55_000).size, 0, "expires at the boundary");
assert.equal(h.nextExpiry(ex, start), start + 55_000);
assert.equal(h.nextExpiry(ex, start + 55_000), null);

// ---- Contract correction: highlight is per marker + exact alarm, never alarm-only. ----
const s1 = { id: "s1", alarmEntityDbId: "a1" };
const s2 = { id: "s2", alarmEntityDbId: "a1" }; // shares alarm a1 with s1
const sOther = { id: "s3", alarmEntityDbId: "a2" };
const sNone = { id: "s4", alarmEntityDbId: null };

// Server payload names only s1 for the shared alarm: s1 qualifies, s2 (same alarm) is omitted.
let recent = h.activeActivityKeys(h.activityExpiries({ asOf, activity: [row("s1", "a1", 1_000)] }, start), start);
assert.ok(h.isSensorAlarmRecent(s1, recent), "marker with a received row qualifies");
assert.ok(!h.isSensorAlarmRecent(s2, recent), "another marker on the same alarm is NOT replayed");
assert.ok(!h.isSensorAlarmRecent(sOther, recent) && !h.isSensorAlarmRecent(sNone, recent));

// Both rows received -> both light up (the existing shared-alarm case).
recent = h.activeActivityKeys(
  h.activityExpiries({ asOf, activity: [row("s1", "a1", 1_000), row("s2", "a1", 1_000)] }, start),
  start,
);
assert.ok(h.isSensorAlarmRecent(s1, recent) && h.isSensorAlarmRecent(s2, recent), "both rows received: both qualify");

// A marker newly linked to (or edited onto) an alarm with an older receipt is not replayed.
const relinked = { id: "s2", alarmEntityDbId: "a1" };
recent = h.activeActivityKeys(h.activityExpiries({ asOf, activity: [row("s1", "a1", 30_000)] }, start), start);
assert.ok(!h.isSensorAlarmRecent(relinked, recent), "newly linked marker does not inherit another marker's receipt");
// A marker moved to a different alarm than the receipt names does not match it either.
recent = h.activeActivityKeys(h.activityExpiries({ asOf, activity: [row("s1", "a1", 1_000)] }, start), start);
assert.ok(!h.isSensorAlarmRecent({ id: "s1", alarmEntityDbId: "a9" }, recent), "link moved off the receipt's alarm");
assert.ok(!h.isSensorAlarmRecent({ id: "s1", alarmEntityDbId: null }, recent), "unlinked never");

// Link signature restarts the poll on any link change.
const sig = h.sensorLinkSignature([s1, sOther, sNone]);
assert.notEqual(sig, h.sensorLinkSignature([s1, sNone]), "unlink changes it");
assert.notEqual(sig, h.sensorLinkSignature([{ ...s1, alarmEntityDbId: "a3" }, sOther, sNone]), "relink changes it");
assert.equal(sig, h.sensorLinkSignature([sOther, sNone, s1]), "order independent");
assert.ok(h.sameSet(new Set(["a"]), new Set(["a"])) && !h.sameSet(new Set(["a"]), new Set(["b"])));

// Wording: recent, may have turned off since, possible source only. Never "ACTIVE".
assert.match(h.SENSOR_RECENT_BADGE, /RECENT ALARM/);
assert.match(h.SENSOR_RECENT_BADGE, /POSSIBLE SOURCE/);
assert.match(h.SENSOR_RECENT_NOTE, /may have turned off since/);
assert.match(h.SENSOR_RECENT_NOTE, /possible source only/);
assert.match(h.SENSOR_RECENT_NOTE, /does not say which one triggered/);
for (const file of [
  "apps/web/src/lib/map-sensor-activity.ts",
  "apps/web/src/components/MapDrawingLayer.tsx",
  "apps/web/src/components/Map3DView.tsx",
  "apps/web/src/components/MapLayersPanel.tsx",
  "apps/web/src/components/MapDetailPanel.tsx",
  "apps/web/src/pages/MapPage.tsx",
]) {
  const src = read(file);
  assert.ok(!/ALARM ACTIVE|Alarm active|alarm active|activeAlarmIds|isSensorAlarmActive/.test(src), `${file}: no "active" wording or alarm-only API`);
}

// ---- Polling lifecycle, driven through the real poller with injected fetch/clock/timers. ----
function harness(overrides = {}) {
  const log = { fetches: 0, changes: [] };
  const timers = [];
  let clock = 5_000;
  let visible = true;
  let pending = null; // controllable in-flight request
  let behavior = async () => ({ serverId: "A", asOf, activity: [row("m1", "a1", 1_000)] });
  const poller = h.createSensorActivityPoller({
    serverId: "A",
    fetchActivity: () => {
      log.fetches += 1;
      return pending ? pending.promise : behavior();
    },
    now: () => clock,
    isVisible: () => visible,
    onChange: (keys) => log.changes.push([...keys].sort()),
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      t.cleared = true;
    },
    ...overrides,
  });
  return {
    poller,
    log,
    timers,
    setBehavior: (fn) => (behavior = fn),
    hold() {
      let resolve, reject;
      const promise = new Promise((res, rej) => ((resolve = res), (reject = rej)));
      pending = { promise, resolve, reject };
      return pending;
    },
    release: () => (pending = null),
    advance: (ms) => (clock += ms),
    setVisible: (v) => (visible = v),
  };
}
const last = (log) => log.changes[log.changes.length - 1];
const flush = () => new Promise((r) => setTimeout(r, 0));

// Success publishes; a later failed poll (409 / network) clears the highlight without an error.
let t = harness();
await t.poller.poll();
assert.deepEqual(last(t.log), [key("m1", "a1")], "received row is published");
t.setBehavior(async () => {
  throw new Error("Active server changed; reload the map");
});
await t.poller.poll();
assert.deepEqual(last(t.log), [], "a 409/failed poll clears the stale highlight");

// A response naming another server is authoritative-wrong: clear, never keep.
t = harness();
await t.poller.poll();
t.setBehavior(async () => ({ serverId: "B", asOf, activity: [row("m1", "a1", 1_000)] }));
await t.poller.poll();
assert.deepEqual(last(t.log), [], "wrong serverId clears");
t.setBehavior(async () => null);
await t.poller.poll();
assert.deepEqual(last(t.log), [], "empty/null response keeps it cleared");

// Empty result is normal absence (no error, nothing shown).
t = harness();
t.setBehavior(async () => ({ serverId: "A", asOf, activity: [] }));
await t.poller.poll();
assert.deepEqual(t.log.changes, [], "no activity: nothing published, no error");

// One request outstanding; hidden document does not poll.
t = harness();
const oneAtATime = t.hold();
const first = t.poller.poll();
await t.poller.poll();
await t.poller.poll();
assert.equal(t.log.fetches, 1, "one request in flight at a time");
oneAtATime.resolve({ serverId: "A", asOf, activity: [row("m1", "a1", 1_000)] });
await first;
t.release();
t.setVisible(false);
await t.poller.poll();
assert.equal(t.log.fetches, 1, "hidden document is not polled");
t.setVisible(true);
await t.poller.poll();
assert.equal(t.log.fetches, 2, "polls again when visible");

// Context change (stop) mid-flight: the late success AND the late failure publish nothing.
t = harness();
const late = t.hold();
const inflight = t.poller.poll();
t.poller.stop();
late.resolve({ serverId: "A", asOf, activity: [row("m1", "a1", 1_000)] });
await inflight;
assert.deepEqual(t.log.changes, [], "late result after stop is never published");
t = harness();
const lateFail = t.hold();
const inflight2 = t.poller.poll();
t.poller.stop();
lateFail.reject(new Error("409"));
await inflight2;
assert.deepEqual(t.log.changes, [], "late failure after stop is never published either");
await t.poller.poll();
assert.equal(t.log.fetches, 1, "a stopped poller never fetches again");

// Expiry timer: clears on its own at the remaining window, anchored at request start.
t = harness();
t.setBehavior(async () => ({ serverId: "A", asOf, activity: [row("m1", "a1", 50_000)] }));
await t.poller.poll();
assert.deepEqual(last(t.log), [key("m1", "a1")]);
const live = t.timers.filter((x) => !x.cleared);
assert.equal(live.length, 1, "one expiry timer scheduled");
assert.ok(live[0].ms >= 10_000 && live[0].ms <= 10_100, "about 10 s left when reopened at +50 s");
t.advance(10_021);
live[0].fn();
assert.deepEqual(last(t.log), [], "highlight expires without another poll");
t.poller.stop();
await flush();

// Hook wiring: tagged result gated synchronously; poller does the lifecycle; shared type; uncached.
const hook = read("apps/web/src/lib/use-sensor-activity.ts");
assert.match(hook, /import type \{ MapSensorActivityResponse \} from "@rusttools\/shared"/);
assert.match(hook, /\/servers\/active\/map\/sensors\/activity\?serverId=\$\{encodeURIComponent\(serverId\)\}/);
assert.match(hook, /return enabled && state\.tag === tag \? state\.keys : NO_RECENT/, "result gated by the current context tag during render");
assert.match(hook, /onChange: \(keys\) => setState\(\{ tag, keys \}\)/, "published results carry their context tag");
assert.match(hook, /poller\.stop\(\);[\s\S]*setState\(\{ tag: "", keys: NO_RECENT \}\)/, "cleanup stops and drops this context's result");
assert.match(hook, /\}, \[enabled, serverId, contextKey, tag\]\)/, "context change restarts and cancels");
assert.ok(!/setError|setSensorError/.test(hook), "no overlay error for normal absence");
assert.ok(!read("apps/web/src/lib/api-cache.ts").includes("sensors/activity"), "activity path stays uncached");
// Page: polling gated on a matched, unlatched map + visible sensor layer; key covers epoch, server, links.
const page = read("apps/web/src/pages/MapPage.tsx");
assert.match(page, /const activityKey = `\$\{epoch\}\|\$\{sensorState\?\.serverId \?\? ""\}\|\$\{sensorLinkSignature\(matchedSensors\)\}`/);
const gate = page.slice(page.indexOf("useSensorActivity(\n"), page.indexOf("activityKey,\n  );"));
for (const needle of ["!isDemoMode()", "!mapMismatch", "sensorsMatchMap", "showSensors", "alarmEntityDbId != null"]) {
  assert.ok(gate.includes(needle), `activity gate: ${needle}`);
}
assert.ok((page.match(/recentAlarmLinks=\{recentAlarmLinks\}/g) ?? []).length >= 4, "passed to layers, 3D, 2D, details");

// Renderers: exact marker+alarm helper everywhere; radius untouched; no scene rebuild.
const layer = read("apps/web/src/components/MapDrawingLayer.tsx");
assert.match(layer, /isSensorAlarmRecent\(sensor, recentAlarmLinks\)/);
assert.match(layer, /SENSOR_RECENT_BADGE/, "2D label states it in text");
assert.match(layer, /worldLengthToMapPixels\(\s*sensor\.radiusMeters\s*,\s*transform\s*\)/, "radius still projected from meters");
const view = read("apps/web/src/components/Map3DView.tsx");
assert.match(view, /isSensorAlarmRecent\(sensor, recentAlarmLinks\)/);
assert.match(view, /addSensors3D\(runtime\.dynamicGroup, heightData, sceneSensors, recentAlarmLinks\)/, "3D redraw stays in the dynamic group");
assert.match(view, /halo\.raycast = \(\) => \{\}/, "3D halo is not pickable");
assert.match(view, /SENSOR_RECENT_BADGE/, "3D sprite states it in text");
for (const file of ["MapLayersPanel", "MapDetailPanel"]) {
  assert.match(read(`apps/web/src/components/${file}.tsx`), /isSensorAlarmRecent\(/, `${file} uses marker+alarm helper`);
}

console.log("check-map-sensor-activity: ok");
