// Run after building @rusttools/db and @rusttools/api:
//   node scripts/check-map-sensor-api.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { eq } from "drizzle-orm";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mapRoutesPath = path.join(repoRoot, "apps/api/dist/routes/map.js");
if (!existsSync(mapRoutesPath)) throw new Error("Missing apps/api/dist — build before this check.");

process.env.NODE_ENV = "development";
process.env.DISCORD_GUILD_ID = "check-guild";
process.env.DISCORD_BOT_TOKEN = "check-bot-token";
process.env.DISCORD_ROLE_ADMIN = "role-admin";
process.env.DISCORD_ROLE_SWITCH = "role-switch";
process.env.DISCORD_ROLE_VIEW = "role-view";
process.env.SESSION_SECRET = "check-session-secret";

const roleAssignments = new Map([
  ["view-user", ["role-view"]],
  ["switch-user", ["role-switch"]],
]);
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const match = String(url).match(/\/guilds\/[^/]+\/members\/([^/]+)$/);
  if (!match) throw new Error(`Unexpected fetch in map sensor check: ${url}`);
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({ roles: roleAssignments.get(match[1]) ?? [] }),
  };
};

let checks = 0;
function check(condition, message) {
  checks++;
  assert.ok(condition, message);
}
function equal(actual, expected, message) {
  checks++;
  assert.deepEqual(actual, expected, message);
}

const preferredTempRoot = process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, "Temp", "opencode")
  : null;
const tempRoot = preferredTempRoot && existsSync(preferredTempRoot) ? preferredTempRoot : os.tmpdir();
const dir = mkdtempSync(path.join(tempRoot, "map-sensor-api-check-"));
const dbPath = path.join(dir, "map-sensors.db");
const dbUrl = `file:${dbPath}`;
process.env.DATABASE_URL = dbUrl;
process.env.DATA_DIR = path.join(dir, "data");
const VIEW_TOKEN = "check-view-token";
const SWITCH_TOKEN = "check-switch-token";
let db;
let app;

try {
  const dbModule = await import("@rusttools/db");
  dbModule.runMigrations(dbUrl);
  dbModule.runMigrations(dbUrl);
  db = dbModule.createDatabase(dbUrl);
  const now = new Date();

  for (const [token, discordId] of [
    [VIEW_TOKEN, "view-user"],
    [SWITCH_TOKEN, "switch-user"],
  ]) {
    const userId = `user-${discordId}`;
    await db.insert(dbModule.users).values({
      id: userId,
      discordId,
      discordUsername: discordId,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(dbModule.sessions).values({
      id: `session-${discordId}`,
      userId,
      refreshTokenHash: createHash("sha256").update(token).digest("hex"),
      expiresAt: new Date(Date.now() + 3_600_000),
      createdAt: now,
    });
  }

  await db.insert(dbModule.fcmCredentials).values({
    id: "fcm-1",
    label: "Check FCM",
    configEncrypted: "{}",
    registeredAt: now,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  const serverRow = (id, name, isActive, mapWorldSize = 4000) => ({
    id,
    fcmCredentialId: "fcm-1",
    name,
    ip: "127.0.0.1",
    port: 28082,
    playerId: `${id}-player`,
    playerTokenEncrypted: "token",
    isActive,
    mapWorldSize,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(dbModule.rustServers).values([
    serverRow("server-a", "Alpha", true, 4000),
    serverRow("server-b", "Bravo", false, 3000),
  ]);

  const writeHeight = (serverId, resolution) => {
    const procgenDir = path.join(process.env.DATA_DIR, "procgen", serverId);
    mkdirSync(procgenDir, { recursive: true });
    writeFileSync(
      path.join(procgenDir, "height.json"),
      JSON.stringify({
        resolution,
        worldSize: 4000,
        heights: [0],
        water: [null],
        colors: [0],
        minHeight: 0,
        maxHeight: 0,
      }),
    );
  };
  writeHeight("server-a", 3);
  writeHeight("server-b", 5);

  const entityRow = (id, serverId, entityId, entityType, name, displayName = null) => ({
    id,
    serverId,
    entityId,
    entityType,
    name,
    displayName,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(dbModule.rustEntities).values([
    entityRow("alarm-a", "server-a", 1234, "smart_alarm", "Alpha Alarm"),
    entityRow("alarm-a-2", "server-a", 5678, "smart_alarm", "Alpha Alarm Two"),
    entityRow("alarm-temp", "server-a", 9999, "smart_alarm", "Temporary Alarm"),
    entityRow("alarm-b", "server-b", 1234, "smart_alarm", "Bravo Alarm"),
    entityRow("switch-a", "server-a", 2222, "smart_switch", "Alpha Switch"),
  ]);
  // Same Rust numeric entity id (1234) on both servers; links must resolve by row id.
  await db.insert(dbModule.mapSensorMarkers).values({
    id: "sensor-b",
    serverId: "server-b",
    kind: "hbhf",
    label: "Bravo sensor",
    x: 1.5,
    y: 2.5,
    radiusMeters: 3.5,
    alarmEntityDbId: "alarm-b",
    createdBy: "check",
    createdAt: now,
    updatedAt: now,
  });

  const managerState = { epoch: 10, activeServerId: "server-a", connected: true };
  const fakeRustPlus = {
    getStatus: () => ({
      connected: managerState.connected,
      reconnectPending: false,
      activeServerId: managerState.activeServerId,
      fcmListening: false,
      serverCount: 1,
    }),
    getConnectionEpoch: () => managerState.epoch,
    getMap: async () => ({ width: 100, height: 100, jpgImage: Buffer.from("map-bytes") }),
    getCachedMap: () => null,
    getCachedServerInfo: () => null,
    getServerInfo: async () => ({ mapSize: 4000 }),
    getTeamInfo: async () => ({ members: [] }),
  };

  const shared = await import("@rusttools/shared");
  const {
    RaidDirectionService,
    recordSensorMarkerLinkSeq,
    sensorMarkerLinkSeqOf,
    forgetSensorMarkerLinkSeq,
    pruneSensorMarkerLinkSeq,
  } = await import(
    pathToFileURL(path.join(repoRoot, "apps/api/dist/lib/raid-direction.js")).href
  );
  let activityNow = Date.now();
  const raidDirection = new RaidDirectionService(
    db,
    fakeRustPlus,
    { webSocket: () => {}, discord: async () => {} },
    { now: () => activityNow },
  );

  const Fastify = (await import("fastify")).default;
  const cookie = (await import("@fastify/cookie")).default;
  const { registerServerRoutes } = await import(pathToFileURL(mapRoutesPath).href);
  app = Fastify();
  await app.register(cookie, { secret: process.env.SESSION_SECRET });
  await registerServerRoutes(app, { db, rustPlus: fakeRustPlus, sensorActivity: raidDirection });
  await app.ready();

  async function call(method, url, { token, payload } = {}) {
    const headers = {};
    if (token) headers.cookie = `rusttools_refresh=${token}`;
    if (payload !== undefined) headers["content-type"] = "application/json";
    const res = await app.inject({
      method,
      url,
      headers,
      payload: payload === undefined ? undefined : JSON.stringify(payload),
    });
    return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null, headers: res.headers };
  }

  const SENSORS = "/servers/active/map/sensors";
  const ACTIVITY = "/servers/active/map/sensors/activity";
  const sensorsUrl = (serverId = "server-a") => `${SENSORS}?serverId=${serverId}`;
  const sensorUrl = (id, serverId = "server-a") => `${SENSORS}/${id}?serverId=${serverId}`;
  const activityUrl = (serverId = "server-a") => `${ACTIVITY}?serverId=${serverId}`;
  const validSensor = (overrides = {}) => ({
    kind: "hbhf",
    label: "Sensor",
    x: 1,
    y: 2,
    radiusMeters: 3,
    ...overrides,
  });

  // --- Auth, shape, and active-server list.
  let res = await call("GET", SENSORS);
  equal(res.status, 401, "sensor list needs a session");
  res = await call("GET", SENSORS, { token: VIEW_TOKEN });
  equal(res.status, 200, "viewers can read sensors");
  equal(res.body.serverId, "server-a", "GET reports the active server");
  equal(res.body.sensors, [], "GET does not leak another server's sensors");
  equal(
    res.body.smartAlarms.map((alarm) => alarm.id).sort(),
    ["alarm-a", "alarm-a-2", "alarm-temp"],
    "GET returns paired Smart Alarms on the active server only",
  );
  check(
    res.body.smartAlarms.every((alarm) => Object.keys(alarm).sort().join(",") === "id,label"),
    "alarm options expose only id and label",
  );
  equal(res.body.smartAlarms.find((alarm) => alarm.id === "alarm-a").label, "Alpha Alarm");

  managerState.connected = false;
  managerState.activeServerId = null;
  res = await call("GET", SENSORS, { token: VIEW_TOKEN });
  equal(res.status, 200, "DB-backed sensor list works while Rust+ is disconnected");
  equal(res.body.serverId, "server-a", "disconnected list still names its server");
  managerState.connected = true;
  managerState.activeServerId = "server-a";

  // --- Create both kinds with fractional world units.
  res = await call("POST", sensorsUrl(), {
    token: SWITCH_TOKEN,
    payload: validSensor({ kind: "hbhf", label: " HBHF North ", x: 123.75, y: 456.125, radiusMeters: 40.5 }),
  });
  equal(res.status, 201, "operator creates an HBHF marker");
  const hbhf = res.body;
  equal(hbhf.kind, "hbhf", "HBHF kind round-trips");
  equal(hbhf.label, "HBHF North", "label is trimmed");
  equal(hbhf.x, 123.75, "fractional x round-trips");
  equal(hbhf.y, 456.125, "fractional y round-trips");
  equal(hbhf.radiusMeters, 40.5, "fractional radius round-trips");
  equal(hbhf.alarmEntityDbId, null, "alarm link is optional");
  check(hbhf.createdAt > 1_000_000_000_000, "createdAt is milliseconds");
  check(hbhf.updatedAt > 1_000_000_000_000, "updatedAt is milliseconds");

  res = await call("POST", sensorsUrl(), {
    token: SWITCH_TOKEN,
    payload: validSensor({
      kind: "seismic",
      label: "Seismic South",
      x: 2500.25,
      y: 2500.75,
      radiusMeters: 12.25,
      alarmEntityDbId: "alarm-a",
    }),
  });
  equal(res.status, 201, "operator creates a seismic marker");
  const seismic = res.body;
  equal(seismic.kind, "seismic", "seismic kind round-trips");
  equal(seismic.alarmEntityDbId, "alarm-a", "same-server alarm link is accepted");

  // --- Request validation (no hardcoded gameplay bounds, only finite/positive).
  for (const [label, payload] of [
    ["missing label", validSensor({ label: undefined })],
    ["blank label", validSensor({ label: "   " })],
    ["non-string label", validSensor({ label: 7 })],
    ["bad kind", validSensor({ kind: "motion" })],
    ["string x", validSensor({ x: "1" })],
    ["null y", validSensor({ y: null })],
    ["zero radius", validSensor({ radiusMeters: 0 })],
    ["negative radius", validSensor({ radiusMeters: -1 })],
    ["string radius", validSensor({ radiusMeters: "5" })],
    ["null radius", validSensor({ radiusMeters: null })],
  ]) {
    res = await call("POST", sensorsUrl(), { token: SWITCH_TOKEN, payload });
    equal(res.status, 400, `POST rejects ${label}`);
  }

  // --- POST/PATCH bodies must be JSON objects.
  for (const [label, payload] of [
    ["array", []],
    ["string", "nope"],
    ["number", 42],
    ["null", null],
  ]) {
    res = await call("POST", sensorsUrl(), { token: SWITCH_TOKEN, payload });
    equal(res.status, 400, `POST rejects a ${label} body`);
  }
  res = await call("POST", sensorsUrl(), { token: SWITCH_TOKEN });
  equal(res.status, 400, "POST rejects a missing body");

  // --- Documented geometry limits: Float32-safe meters, fractions retained.
  const extreme = await call("POST", sensorsUrl(), {
    token: SWITCH_TOKEN,
    payload: validSensor({ label: "Extreme", x: 1_000_000, y: -1_000_000, radiusMeters: 0.01 }),
  });
  equal(extreme.status, 201, "limit-edge coordinates and minimum radius are accepted");
  equal(extreme.body.x, 1_000_000, "maximum coordinate round-trips");
  equal(extreme.body.y, -1_000_000, "negative maximum coordinate round-trips");
  equal(extreme.body.radiusMeters, 0.01, "minimum radius keeps its fraction");
  check(
    Number.isFinite(Math.fround(extreme.body.x)) &&
      Number.isFinite(Math.fround(extreme.body.radiusMeters)),
    "accepted extremes are valid Float32 values",
  );

  const near = await call("POST", sensorsUrl(), {
    token: SWITCH_TOKEN,
    payload: validSensor({ label: "Near", x: 999_999.5, y: -999_999.25, radiusMeters: 999_999.25 }),
  });
  equal(near.status, 201, "near-boundary fractions are accepted");
  equal(near.body.x, 999_999.5, "near-boundary x keeps its fraction");
  equal(near.body.y, -999_999.25, "near-boundary y keeps its fraction");
  equal(near.body.radiusMeters, 999_999.25, "near-boundary radius keeps its fraction");

  for (const [label, payload] of [
    ["x above the cap", validSensor({ x: 1_000_000.5 })],
    ["y below the cap", validSensor({ y: -1_000_000.5 })],
    ["radius above the cap", validSensor({ radiusMeters: 1_000_000.5 })],
    ["radius below the minimum", validSensor({ radiusMeters: 0.009 })],
    ["radius too small to be meaningful", validSensor({ radiusMeters: 0.0001 })],
  ]) {
    res = await call("POST", sensorsUrl(), { token: SWITCH_TOKEN, payload });
    equal(res.status, 400, `POST rejects ${label}`);
  }

  for (const marker of [extreme.body, near.body]) {
    res = await call("DELETE", sensorUrl(marker.id), { token: SWITCH_TOKEN });
    equal(res.status, 200, "boundary marker cleanup succeeds");
  }

  // --- Alarm links resolve by DB id + server + device type, never names/numeric ids.
  for (const [label, alarmEntityDbId] of [
    ["wrong device type", "switch-a"],
    ["foreign server", "alarm-b"],
    ["numeric Rust entity id", 1234],
    ["stringified numeric id", "1234"],
    ["blank", "  "],
  ]) {
    res = await call("POST", sensorsUrl(), {
      token: SWITCH_TOKEN,
      payload: validSensor({ alarmEntityDbId }),
    });
    equal(res.status, 400, `POST rejects ${label} alarm link`);
  }
  await db.delete(dbModule.rustEntities).where(eq(dbModule.rustEntities.id, "alarm-temp"));
  res = await call("POST", sensorsUrl(), {
    token: SWITCH_TOKEN,
    payload: validSensor({ alarmEntityDbId: "alarm-temp" }),
  });
  equal(res.status, 400, "POST rejects a deleted alarm link");

  // A failed alarm check must not leave a partially written marker behind.
  const aSensorsBefore = (
    await db.select().from(dbModule.mapSensorMarkers).where(eq(dbModule.mapSensorMarkers.serverId, "server-a"))
  ).length;
  res = await call("POST", sensorsUrl(), {
    token: SWITCH_TOKEN,
    payload: validSensor({ label: "Should not exist", alarmEntityDbId: "alarm-b" }),
  });
  equal(res.status, 400, "invalid alarm aborts the create transaction");
  equal(
    (await db.select().from(dbModule.mapSensorMarkers).where(eq(dbModule.mapSensorMarkers.serverId, "server-a"))).length,
    aSensorsBefore,
    "failed create left no row behind",
  );

  // --- Permission and expected-server gating.
  res = await call("POST", sensorsUrl(), { token: VIEW_TOKEN, payload: validSensor() });
  equal(res.status, 403, "viewers cannot create sensors");
  res = await call("PATCH", sensorUrl(seismic.id), { token: VIEW_TOKEN, payload: { label: "no" } });
  equal(res.status, 403, "viewers cannot edit sensors");
  res = await call("DELETE", sensorUrl(seismic.id), { token: VIEW_TOKEN });
  equal(res.status, 403, "viewers cannot delete sensors");

  res = await call("POST", SENSORS, { token: SWITCH_TOKEN, payload: validSensor() });
  equal(res.status, 400, "POST requires the expected serverId");
  res = await call("PATCH", `${SENSORS}/${seismic.id}`, { token: SWITCH_TOKEN, payload: { label: "x" } });
  equal(res.status, 400, "PATCH requires the expected serverId");
  res = await call("DELETE", `${SENSORS}/${seismic.id}`, { token: SWITCH_TOKEN });
  equal(res.status, 400, "DELETE requires the expected serverId");
  res = await call("POST", `${SENSORS}?serverId=`, { token: SWITCH_TOKEN, payload: validSensor() });
  equal(res.status, 400, "blank serverId is invalid");

  res = await call("POST", sensorsUrl("server-b"), { token: SWITCH_TOKEN, payload: validSensor() });
  equal(res.status, 409, "POST cannot target another server's map");
  res = await call("PATCH", sensorUrl(seismic.id, "server-b"), { token: SWITCH_TOKEN, payload: { label: "x" } });
  equal(res.status, 409, "PATCH cannot target another server's map");
  res = await call("DELETE", sensorUrl(seismic.id, "server-b"), { token: SWITCH_TOKEN });
  equal(res.status, 409, "DELETE cannot target another server's map");

  // --- Foreign marker id is not permission to touch another server's row.
  res = await call("PATCH", sensorUrl("sensor-b"), { token: SWITCH_TOKEN, payload: { label: "hijack" } });
  equal(res.status, 404, "a server cannot edit another server's marker");
  res = await call("DELETE", sensorUrl("sensor-b"), { token: SWITCH_TOKEN });
  equal(res.status, 404, "a server cannot delete another server's marker");
  const [foreign] = await db
    .select()
    .from(dbModule.mapSensorMarkers)
    .where(eq(dbModule.mapSensorMarkers.id, "sensor-b"));
  equal(foreign.label, "Bravo sensor", "foreign marker is unchanged");
  equal(foreign.alarmEntityDbId, "alarm-b", "foreign marker keeps its link");

  // --- PATCH: label/radius/alarm, omitted vs null, invalid values.
  res = await call("PATCH", sensorUrl(seismic.id), {
    token: SWITCH_TOKEN,
    payload: { label: " Seismic South edited ", radiusMeters: 55.75, alarmEntityDbId: "alarm-a-2" },
  });
  equal(res.status, 200, "operator edits label, radius, and link");
  equal(res.body.kind, "seismic", "kind is unchanged by PATCH");
  equal(res.body.label, "Seismic South edited", "edited label is trimmed");
  equal(res.body.radiusMeters, 55.75, "edited radius is persisted");
  equal(res.body.alarmEntityDbId, "alarm-a-2", "edited link is persisted");

  res = await call("PATCH", sensorUrl(seismic.id), { token: SWITCH_TOKEN, payload: { label: "Still linked" } });
  equal(res.status, 200, "omitted fields are unchanged");
  equal(res.body.alarmEntityDbId, "alarm-a-2", "omitted alarm keeps the link");
  equal(res.body.radiusMeters, 55.75, "omitted radius is unchanged");

  res = await call("PATCH", sensorUrl(seismic.id), { token: SWITCH_TOKEN, payload: { alarmEntityDbId: null } });
  equal(res.status, 200, "null unlinks the alarm");
  equal(res.body.alarmEntityDbId, null, "unlinked marker has no alarm");

  for (const [label, payload] of [
    ["zero radius", { radiusMeters: 0 }],
    ["negative radius", { radiusMeters: -2 }],
    ["string radius", { radiusMeters: "6" }],
    ["blank label", { label: "  " }],
    ["kind change", { kind: "hbhf" }],
    ["wrong device type", { alarmEntityDbId: "switch-a" }],
    ["foreign alarm", { alarmEntityDbId: "alarm-b" }],
  ]) {
    res = await call("PATCH", sensorUrl(seismic.id), { token: SWITCH_TOKEN, payload });
    equal(res.status, 400, `PATCH rejects ${label}`);
  }
  res = await call("PATCH", sensorUrl(seismic.id), { token: SWITCH_TOKEN, payload: { kind: "seismic", label: "Kind unchanged" } });
  equal(res.status, 200, "PATCH accepts an unchanged kind");

  for (const [label, payload] of [
    ["array", []],
    ["string", "nope"],
    ["null", null],
  ]) {
    res = await call("PATCH", sensorUrl(seismic.id), { token: SWITCH_TOKEN, payload });
    equal(res.status, 400, `PATCH rejects a ${label} body`);
  }

  res = await call("PATCH", sensorUrl(seismic.id), {
    token: SWITCH_TOKEN,
    payload: { label: "Should not apply", alarmEntityDbId: "alarm-b" },
  });
  equal(res.status, 400, "invalid alarm aborts the edit transaction");
  const [unchanged] = await db
    .select()
    .from(dbModule.mapSensorMarkers)
    .where(eq(dbModule.mapSensorMarkers.id, seismic.id));
  equal(unchanged.label, "Kind unchanged", "failed edit left the label unchanged");
  equal(unchanged.alarmEntityDbId, null, "failed edit left the link unchanged");

  res = await call("GET", SENSORS, { token: VIEW_TOKEN });
  equal(res.status, 200);
  equal(res.body.serverId, "server-a");
  equal(
    res.body.sensors.map((sensor) => sensor.id).sort(),
    [hbhf.id, seismic.id].sort(),
    "GET lists only the active server's markers",
  );
  equal(res.body.smartAlarms.map((alarm) => alarm.id), ["alarm-a", "alarm-a-2"], "deleted alarm disappears from options");
  const sensorPayload = JSON.stringify(res.body);
  check(
    !sensorPayload.includes("entityId") && !sensorPayload.includes("settingsJson") && !sensorPayload.includes("playerToken"),
    "sensor response exposes no protocol fields",
  );
  check(
    !sensorPayload.includes("fired") && !sensorPayload.includes("triggered"),
    "sensor response claims no alarm activity or attribution",
  );

  // --- Existing overlays/pins keep working and sensors never leak into them.
  res = await call("GET", "/servers/active/map/overlays", { token: VIEW_TOKEN });
  equal(res.status, 200);
  check(!Object.hasOwn(res.body, "sensors"), "overlays have no sensor channel");
  equal(res.body.pins, [], "overlays start without pins");
  res = await call("POST", "/servers/active/map/pins", { token: SWITCH_TOKEN, payload: { label: "Pin", x: 10, y: 20 } });
  equal(res.status, 200, "existing pin creation still works");
  check(
    !Object.hasOwn(res.body, "kind") && !Object.hasOwn(res.body, "radiusMeters"),
    "pin response is unchanged",
  );
  res = await call("GET", "/servers/active/map/overlays", { token: VIEW_TOKEN });
  equal(res.body.pins.map((pin) => pin.label), ["Pin"], "pin round trip survives sensors present");
  check(!Object.hasOwn(res.body, "sensors"), "sensors still do not leak into overlays");

  // --- Existing map response names its server and rejects a mid-read switch.
  managerState.epoch = 20;
  managerState.activeServerId = "server-a";
  res = await call("GET", "/servers/active/map", { token: VIEW_TOKEN });
  equal(res.status, 200, "map loads for the active server");
  equal(res.body.serverId, "server-a", "map response carries the captured server id");

  const originalGetMap = fakeRustPlus.getMap;
  fakeRustPlus.getMap = async () => {
    managerState.activeServerId = "server-b";
    managerState.epoch += 1;
    return { width: 100, height: 100, jpgImage: Buffer.from("map-bytes") };
  };
  res = await call("GET", "/servers/active/map", { token: VIEW_TOKEN });
  equal(res.status, 409, "map load rejects a result that outlived its active server");
  check(!Object.hasOwn(res.body, "serverId"), "a mislabeled map payload is not returned");
  fakeRustPlus.getMap = originalGetMap;
  managerState.activeServerId = "server-a";
  managerState.epoch += 1;

  // --- Sensor pairing (DB) and map image (manager) may diverge; each response
  // names its own source and map sizing follows the captured manager server.
  managerState.activeServerId = "server-b";
  managerState.epoch += 1;
  res = await call("GET", SENSORS, { token: VIEW_TOKEN });
  equal(res.status, 200);
  equal(res.body.serverId, "server-a", "sensor list follows the DB pairing, not the manager target");
  res = await call("GET", "/servers/active/map", { token: VIEW_TOKEN });
  equal(res.status, 200);
  equal(res.body.serverId, "server-b", "map response follows the manager's captured target");
  equal(res.body.transform.worldSize, 3000, "map size comes from the captured source server, not the DB pairing");
  managerState.activeServerId = "server-a";
  managerState.epoch += 1;

  // --- Procgen height carries the identity of the row used to read the file.
  res = await call("GET", "/servers/active/map/procgen/height", { token: VIEW_TOKEN });
  equal(res.status, 200, "height data loads for the active server");
  equal(res.body.serverId, "server-a", "height response names its source server");
  equal(res.body.resolution, 3, "height payload is otherwise unchanged");
  await db.update(dbModule.rustServers).set({ isActive: false }).where(eq(dbModule.rustServers.id, "server-a"));
  await db.update(dbModule.rustServers).set({ isActive: true }).where(eq(dbModule.rustServers.id, "server-b"));
  res = await call("GET", "/servers/active/map/procgen/height", { token: VIEW_TOKEN });
  equal(res.status, 200);
  equal(res.body.serverId, "server-b", "height identity follows the source row");
  equal(res.body.resolution, 5, "height payload comes from the matching server's file");
  await db.update(dbModule.rustServers).set({ isActive: false }).where(eq(dbModule.rustServers.id, "server-b"));
  await db.update(dbModule.rustServers).set({ isActive: true }).where(eq(dbModule.rustServers.id, "server-a"));

  // --- Active-server changes reject stale-map writes and relabel reads.
  const aCount = (
    await db.select().from(dbModule.mapSensorMarkers).where(eq(dbModule.mapSensorMarkers.serverId, "server-a"))
  ).length;
  await db.update(dbModule.rustServers).set({ isActive: false }).where(eq(dbModule.rustServers.id, "server-a"));
  await db.update(dbModule.rustServers).set({ isActive: true }).where(eq(dbModule.rustServers.id, "server-b"));
  res = await call("GET", SENSORS, { token: VIEW_TOKEN });
  equal(res.status, 200);
  equal(res.body.serverId, "server-b", "GET follows the changed active server");
  equal(res.body.sensors.map((sensor) => sensor.id), ["sensor-b"], "GET switches to the new server's markers");
  equal(res.body.smartAlarms.map((alarm) => alarm.id), ["alarm-b"], "GET switches to the new server's alarms");
  res = await call("POST", sensorsUrl("server-a"), { token: SWITCH_TOKEN, payload: validSensor() });
  equal(res.status, 409, "stale map server is rejected after a switch");
  equal(
    (await db.select().from(dbModule.mapSensorMarkers).where(eq(dbModule.mapSensorMarkers.serverId, "server-a"))).length,
    aCount,
    "stale write did not touch the old server",
  );
  await db.update(dbModule.rustServers).set({ isActive: false }).where(eq(dbModule.rustServers.id, "server-b"));
  res = await call("GET", SENSORS, { token: VIEW_TOKEN });
  equal(res.status, 503, "sensor list reports no active server");
  res = await call("POST", sensorsUrl("server-b"), { token: SWITCH_TOKEN, payload: validSensor() });
  equal(res.status, 503, "mutations report no active server");
  await db.update(dbModule.rustServers).set({ isActive: true }).where(eq(dbModule.rustServers.id, "server-a"));

  // --- Delete is scoped and does not touch other rows.
  res = await call("DELETE", sensorUrl(hbhf.id), { token: SWITCH_TOKEN });
  equal(res.status, 200, "operator deletes a sensor");
  equal(res.body, { ok: true }, "delete response is minimal");
  res = await call("GET", SENSORS, { token: VIEW_TOKEN });
  equal(res.body.sensors.map((sensor) => sensor.id), [seismic.id], "only the requested sensor is deleted");
  res = await call("DELETE", sensorUrl(hbhf.id), { token: SWITCH_TOKEN });
  equal(res.status, 404, "deleting a missing sensor is a 404");

  // =================== Confirmed map sensor activity (#5 API lane) ===================
  equal(shared.MAP_SENSOR_ACTIVITY_WINDOW_MS, 60_000, "activity window is 60 seconds");
  equal(
    (await db.select().from(dbModule.automationRules)).length,
    0,
    "activity works with zero raid rules configured",
  );

  managerState.connected = true;
  managerState.activeServerId = "server-a";
  raidDirection.reset();

  async function activity(serverId = "server-a", token = VIEW_TOKEN) {
    return call("GET", activityUrl(serverId), { token });
  }
  function sendSample(entityId, value, serverId = "server-a") {
    raidDirection.handleEntityChanged({ serverId, entityId, payload: { value } });
  }
  async function risingEdge(entityId, serverId = "server-a") {
    sendSample(entityId, false, serverId);
    sendSample(entityId, true, serverId);
    await raidDirection.idle();
  }

  res = await call("GET", ACTIVITY, { token: VIEW_TOKEN });
  equal(res.status, 400, "activity requires the expected serverId");
  res = await call("GET", activityUrl("server-a"));
  equal(res.status, 401, "activity needs a session");
  res = await activity("server-b");
  equal(res.status, 409, "activity rejects another server's map");

  // Baseline ON and ON without a prior OFF are not edges.
  raidDirection.reset();
  activityNow = Date.now();
  raidDirection.handleEntityBaseline({
    serverId: "server-a",
    entityId: 1234,
    epoch: managerState.epoch,
    info: { payload: { value: true } },
  });
  sendSample(1234, true);
  await raidDirection.idle();
  res = await activity();
  equal(res.status, 200);
  equal(res.body.serverId, "server-a");
  equal(res.body.asOf, activityNow);
  equal(res.body.activity, [], "baseline ON and ON-without-OFF produce no activity");

  // Foreign server and non-alarm entities are ignored.
  raidDirection.reset();
  await risingEdge(1234, "server-b");
  res = await activity();
  equal(res.body.activity, [], "an edge from another server is ignored");
  raidDirection.reset();
  await risingEdge(2222);
  res = await activity();
  equal(res.body.activity, [], "a non-alarm entity is ignored");

  // One confirmed edge shows every marker currently sharing that alarm link.
  activityNow = Date.now() + 5_000;
  raidDirection.reset();
  const sharedA = await call("POST", sensorsUrl(), {
    token: SWITCH_TOKEN,
    payload: validSensor({
      label: "Shared alarm A",
      x: 10,
      y: 20,
      radiusMeters: 5,
      alarmEntityDbId: "alarm-a",
    }),
  });
  const sharedB = await call("POST", sensorsUrl(), {
    token: SWITCH_TOKEN,
    payload: validSensor({
      label: "Shared alarm B",
      x: 11,
      y: 21,
      radiusMeters: 6,
      alarmEntityDbId: "alarm-a",
    }),
  });
  equal(sharedA.status, 201, "shared-link marker A created");
  equal(sharedB.status, 201, "shared-link marker B created");
  await risingEdge(1234);
  res = await activity();
  equal(res.status, 200);
  equal(res.body.asOf, activityNow);
  equal(
    res.body.activity.map((entry) => entry.markerId).sort(),
    [sharedA.body.id, sharedB.body.id].sort(),
    "every marker sharing the alarm shows the edge",
  );
  check(
    res.body.activity.every(
      (entry) => entry.alarmEntityDbId === "alarm-a" && entry.roseAt === activityNow,
    ),
    "shared entries carry the alarm id and edge time",
  );
  check(
    res.body.activity.every(
      (entry) => Object.keys(entry).sort().join(",") === "alarmEntityDbId,markerId,roseAt",
    ),
    "activity entries expose only markerId, alarmEntityDbId, roseAt",
  );
  equal(res.headers["cache-control"], "no-store", "activity response is not cacheable");

  // Latest receipt per alarm replaces the previous one.
  activityNow += 1_500;
  await risingEdge(1234);
  res = await activity();
  equal(res.body.activity.length, 2);
  check(
    res.body.activity.every((entry) => entry.roseAt === activityNow),
    "the latest edge per alarm replaces older receipts",
  );

  // Expiry prunes the receipt.
  activityNow += shared.MAP_SENSOR_ACTIVITY_WINDOW_MS + 1;
  res = await activity();
  equal(res.body.activity, [], "expired activity is pruned");
  equal(res.body.asOf, activityNow);

  // The DB pairing still answers while the manager session is unavailable.
  managerState.connected = false;
  managerState.activeServerId = null;
  res = await activity();
  equal(res.status, 200);
  equal(res.body.serverId, "server-a");
  equal(res.body.activity, [], "no manager session means no activity");
  managerState.connected = true;
  managerState.activeServerId = "server-a";

  // Label/radius edits and a same-link PATCH do not invalidate a highlight.
  raidDirection.reset();
  activityNow = Date.now() + 5_000;
  await risingEdge(1234);
  res = await activity();
  equal(res.body.activity.length, 2, "shared markers are highlighted after a fresh edge");

  res = await call("PATCH", sensorUrl(sharedA.body.id), {
    token: SWITCH_TOKEN,
    payload: { label: "Label only after edge" },
  });
  equal(res.status, 200);
  res = await call("PATCH", sensorUrl(sharedB.body.id), {
    token: SWITCH_TOKEN,
    payload: { radiusMeters: 7.5 },
  });
  equal(res.status, 200);
  res = await call("PATCH", sensorUrl(sharedA.body.id), {
    token: SWITCH_TOKEN,
    payload: { alarmEntityDbId: "alarm-a" },
  });
  equal(res.status, 200);
  res = await activity();
  equal(
    res.body.activity.map((entry) => entry.markerId).sort(),
    [sharedA.body.id, sharedB.body.id].sort(),
    "label, radius, and same-link edits keep the highlight",
  );

  // Unlink/relink after the edge stays hidden until a fresh edge.
  res = await call("PATCH", sensorUrl(sharedA.body.id), {
    token: SWITCH_TOKEN,
    payload: { alarmEntityDbId: null },
  });
  equal(res.status, 200);
  res = await activity();
  equal(
    res.body.activity.map((entry) => entry.markerId),
    [sharedB.body.id],
    "an unlinked marker is omitted while the linked marker stays",
  );

  res = await call("PATCH", sensorUrl(sharedA.body.id), {
    token: SWITCH_TOKEN,
    payload: { alarmEntityDbId: "alarm-a" },
  });
  equal(res.status, 200);
  res = await activity();
  equal(
    res.body.activity.map((entry) => entry.markerId),
    [sharedB.body.id],
    "a relink after the edge stays hidden until a fresh edge",
  );

  activityNow = Date.now() + 7_000;
  await risingEdge(1234);
  res = await activity();
  equal(
    res.body.activity.map((entry) => entry.markerId).sort(),
    [sharedA.body.id, sharedB.body.id].sort(),
    "a fresh edge highlights the current links again",
  );

  // A link created after the edge is hidden; a fresh edge includes it; delete clears its guard.
  const sharedC = await call("POST", sensorsUrl(), {
    token: SWITCH_TOKEN,
    payload: validSensor({
      label: "Shared alarm C",
      x: 12,
      y: 22,
      radiusMeters: 8,
      alarmEntityDbId: "alarm-a",
    }),
  });
  equal(sharedC.status, 201, "post-edge linked marker created");
  check(
    sensorMarkerLinkSeqOf(sharedC.body.id) !== null,
    "a linked POST records a link guard",
  );
  res = await activity();
  equal(
    res.body.activity.map((entry) => entry.markerId).sort(),
    [sharedA.body.id, sharedB.body.id].sort(),
    "a link created after the edge is omitted",
  );

  activityNow = Date.now() + 9_000;
  await risingEdge(1234);
  res = await activity();
  equal(
    res.body.activity.map((entry) => entry.markerId).sort(),
    [sharedA.body.id, sharedB.body.id, sharedC.body.id].sort(),
    "a fresh edge includes a marker linked before it",
  );

  res = await call("DELETE", sensorUrl(sharedC.body.id), { token: SWITCH_TOKEN });
  equal(res.status, 200);
  equal(
    sensorMarkerLinkSeqOf(sharedC.body.id),
    null,
    "deleting a marker clears its link guard",
  );

  // The edge's order is reserved at ingress: a link change that commits while the async
  // entity lookup is still running must win and hide that marker for this receipt.
  raidDirection.reset();
  activityNow = Date.now() + 11_000;
  sendSample(1234, false);
  sendSample(1234, true);
  const racedLinkSeq = recordSensorMarkerLinkSeq(sharedA.body.id, Date.now());
  check(racedLinkSeq > 0, "link change is recorded synchronously");
  await raidDirection.idle();
  res = await activity();
  equal(
    res.body.activity.map((entry) => entry.markerId),
    [sharedB.body.id],
    "an edge predating a link change is omitted for that marker",
  );
  forgetSensorMarkerLinkSeq(sharedA.body.id);

  activityNow = Date.now() + 13_000;
  await risingEdge(1234);
  res = await activity();
  equal(
    res.body.activity.map((entry) => entry.markerId).sort(),
    [sharedA.body.id, sharedB.body.id].sort(),
    "a fresh edge after the race highlights both links",
  );

  // The activity window is half-open: exactly 60s old is expired.
  const boundaryEdgeAt = activityNow;
  activityNow = boundaryEdgeAt + shared.MAP_SENSOR_ACTIVITY_WINDOW_MS - 1;
  res = await activity();
  equal(
    res.body.activity.length,
    2,
    "an edge one millisecond inside the window is visible",
  );
  activityNow = boundaryEdgeAt + shared.MAP_SENSOR_ACTIVITY_WINDOW_MS;
  res = await activity();
  equal(res.body.activity, [], "an edge exactly at the 60s boundary is expired");

  // Current links still decide which markers follow which alarm.
  res = await call("PATCH", sensorUrl(sharedB.body.id), {
    token: SWITCH_TOKEN,
    payload: { alarmEntityDbId: "alarm-a-2" },
  });
  equal(res.status, 200);
  activityNow = Date.now() + 15_000;
  sendSample(1234, false);
  sendSample(1234, true);
  sendSample(5678, false);
  sendSample(5678, true);
  await raidDirection.idle();
  res = await activity();
  equal(
    res.body.activity.map((entry) => `${entry.markerId}:${entry.alarmEntityDbId}`).sort(),
    [`${sharedA.body.id}:alarm-a`, `${sharedB.body.id}:alarm-a-2`].sort(),
    "each marker follows its current alarm link",
  );

  // Link guards are bounded: old entries are pruned, recent ones survive.
  const staleGuard = "guard-stale-probe";
  recordSensorMarkerLinkSeq(staleGuard, Date.now() - shared.MAP_SENSOR_ACTIVITY_WINDOW_MS - 1);
  pruneSensorMarkerLinkSeq(Date.now());
  equal(
    sensorMarkerLinkSeqOf(staleGuard),
    null,
    "a link guard older than the window is pruned",
  );
  const recentGuard = "guard-recent-probe";
  recordSensorMarkerLinkSeq(recentGuard, Date.now());
  pruneSensorMarkerLinkSeq(Date.now());
  check(
    sensorMarkerLinkSeqOf(recentGuard) !== null,
    "a recent link guard survives cleanup",
  );
  forgetSensorMarkerLinkSeq(recentGuard);

  // A session for another server cannot label this map.
  await db.update(dbModule.rustServers).set({ isActive: false }).where(eq(dbModule.rustServers.id, "server-a"));
  await db.update(dbModule.rustServers).set({ isActive: true }).where(eq(dbModule.rustServers.id, "server-b"));
  managerState.activeServerId = "server-a";
  res = await activity("server-b");
  equal(res.status, 200);
  equal(res.body.serverId, "server-b");
  equal(res.body.activity, [], "a session for another server cannot label this map");
  await db.update(dbModule.rustServers).set({ isActive: false }).where(eq(dbModule.rustServers.id, "server-b"));
  await db.update(dbModule.rustServers).set({ isActive: true }).where(eq(dbModule.rustServers.id, "server-a"));

  // No active pairing, reset, and a changed manager epoch all empty the snapshot.
  await db.update(dbModule.rustServers).set({ isActive: false }).where(eq(dbModule.rustServers.id, "server-a"));
  res = await activity();
  equal(res.status, 503, "activity reports no active server");
  await db.update(dbModule.rustServers).set({ isActive: true }).where(eq(dbModule.rustServers.id, "server-a"));

  raidDirection.reset();
  res = await activity();
  equal(res.body.activity, [], "reset clears activity");

  activityNow = Date.now() + 1_000;
  await risingEdge(1234);
  res = await activity();
  equal(res.body.activity.length, 1, "sharedA shows on its current alarm link");
  managerState.epoch += 1;
  res = await activity();
  equal(res.body.activity, [], "a changed manager epoch invalidates the session");
  raidDirection.reset();

  const serialized = JSON.stringify((await call("GET", SENSORS, { token: VIEW_TOKEN })).body);
  for (const secret of [VIEW_TOKEN, SWITCH_TOKEN, process.env.DISCORD_BOT_TOKEN, process.env.SESSION_SECRET]) {
    check(!serialized.includes(secret), "sensor response exposes no session or bot secrets");
  }
} finally {
  await app?.close();
  db?.$client.close();
  globalThis.fetch = originalFetch;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows can retain migration handles until process exit; this directory is disposable.
  }
}
console.log(`map sensor API check passed (${checks} assertions)`);
