// Run after building @rusttools/shared, @rusttools/db and @rusttools/api:
//   node scripts/check-map-sensor-storage.mjs
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Sqlite from "better-sqlite3";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
for (const file of [
  "packages/shared/dist/map-overlays.js",
  "packages/db/dist/index.js",
  "apps/api/dist/lib/map-annotations.js",
]) {
  if (!existsSync(path.join(repoRoot, file))) {
    console.error(`Missing ${file} — run \`npm run build\` first.`);
    process.exit(1);
  }
}

process.env.NODE_ENV = "development";
const preferredTempRoot = process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, "Temp", "opencode")
  : null;
const tempRoot = preferredTempRoot && existsSync(preferredTempRoot) ? preferredTempRoot : os.tmpdir();
const dir = mkdtempSync(path.join(tempRoot, "map-sensor-storage-check-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
// Keep API modules from touching the real data dir.
process.env.DATABASE_URL = `file:${path.join(dir, "api.db")}`;

let checks = 0;
function check(condition, message) {
  checks++;
  assert.ok(condition, message);
}
function equal(actual, expected, message) {
  checks++;
  assert.deepEqual(actual, expected, message);
}

const db = await import("@rusttools/db");
const { clearMapAnnotationsForServer } = await import(
  pathToFileURL(path.join(repoRoot, "apps/api/dist/lib/map-annotations.js")).href
);

const migrationsSource = path.join(repoRoot, "packages/db/drizzle");
const now = new Date("2026-01-01T00:00:00.000Z");
function serverValues(id, name) {
  return {
    id,
    name,
    ip: "127.0.0.1",
    port: 28082,
    playerId: `${id}-player`,
    playerTokenEncrypted: "token",
    isActive: false,
    createdAt: now,
    updatedAt: now,
  };
}
function sensorValues(overrides) {
  return {
    kind: "hbhf",
    label: "HBHF",
    x: 1.5,
    y: 2.5,
    radiusMeters: 10.25,
    alarmEntityDbId: null,
    createdBy: "check",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

// --- Fresh database: real journal, idempotent rerun, FK enforcement, fractional data.
const freshPath = path.join(dir, "fresh.db");
const freshUrl = `file:${freshPath}`;
db.runMigrations(freshUrl);
db.runMigrations(freshUrl);
let fresh = db.createDatabase(freshUrl);
equal(await fresh.select().from(db.mapSensorMarkers), [], "fresh DB has an empty sensor table");

let fkError = null;
try {
  await fresh.insert(db.mapSensorMarkers).values(sensorValues({ id: "bad-server", serverId: "missing" }));
} catch (error) {
  fkError = error;
}
check(fkError !== null && /FOREIGN KEY/i.test(String(fkError?.message)), "app DB connection enforces foreign keys");

await fresh.insert(db.rustServers).values(serverValues("s1", "Alpha"));
await fresh.insert(db.rustEntities).values({
  id: "alarm-1",
  serverId: "s1",
  entityId: 900001,
  entityType: "smart_alarm",
  name: "Smart Alarm",
  createdAt: now,
  updatedAt: now,
});
await fresh.insert(db.mapSensorMarkers).values(
  sensorValues({
    id: "sensor-frac",
    serverId: "s1",
    kind: "seismic",
    label: "Seismic A",
    x: 123.75,
    y: 456.125,
    radiusMeters: 40.5,
    alarmEntityDbId: "alarm-1",
  }),
);
fresh.$client.close();
fresh = db.createDatabase(freshUrl);
const [fractional] = await fresh
  .select()
  .from(db.mapSensorMarkers)
  .where(eq(db.mapSensorMarkers.id, "sensor-frac"));
check(fractional.x === 123.75 && fractional.y === 456.125, "fractional coordinates survive reopening the DB");
check(fractional.radiusMeters === 40.5, "fractional radius survives reopening the DB");
check(fractional.alarmEntityDbId === "alarm-1", "alarm link persists on the marker");

await fresh.delete(db.rustEntities).where(eq(db.rustEntities.id, "alarm-1"));
const [unlinked] = await fresh
  .select()
  .from(db.mapSensorMarkers)
  .where(eq(db.mapSensorMarkers.id, "sensor-frac"));
check(unlinked.alarmEntityDbId === null, "deleting the paired alarm clears only the link");
check(unlinked.x === 123.75 && unlinked.radiusMeters === 40.5, "sensor survives the alarm unlink unchanged");

// --- Cleanup scope: map reset and server deletion remove only that server's rows.
await fresh.insert(db.rustServers).values(serverValues("s2", "Bravo"));
await fresh.insert(db.mapSensorMarkers).values(sensorValues({ id: "sensor-s2", serverId: "s2" }));
const missingShot = path.join(dir, "no-such-screenshot.jpg");
await fresh.insert(db.mapPins).values([
  { id: "pin-s1", serverId: "s1", label: "Alpha pin", x: 10, y: 20, notes: "alpha", screenshotPath: missingShot, createdBy: "check", createdAt: now, updatedAt: now },
  { id: "pin-s2", serverId: "s2", label: "Bravo pin", x: 11, y: 21, notes: "bravo", screenshotPath: missingShot, createdBy: "check", createdAt: now, updatedAt: now },
]);
await fresh.insert(db.mapDrawings).values([
  { id: "draw-s1", serverId: "s1", tool: "pen", color: "#fff", width: 2, pointsJson: "[]", label: "", createdBy: "check", createdAt: now },
  { id: "draw-s2", serverId: "s2", tool: "pen", color: "#fff", width: 2, pointsJson: "[]", label: "", createdBy: "check", createdAt: now },
]);
await clearMapAnnotationsForServer(fresh, "s1");
equal((await fresh.select().from(db.mapPins).where(eq(db.mapPins.serverId, "s1"))).length, 0, "map cleanup removes that server's pins");
equal((await fresh.select().from(db.mapDrawings).where(eq(db.mapDrawings.serverId, "s1"))).length, 0, "map cleanup removes that server's drawings");
equal((await fresh.select().from(db.mapSensorMarkers)).map((row) => row.serverId), ["s2"], "map cleanup removes only that server's sensors");
await fresh.delete(db.rustServers).where(eq(db.rustServers.id, "s2"));
equal((await fresh.select().from(db.mapSensorMarkers)).length, 0, "server delete cascades the remaining server's sensors");
equal((await fresh.select().from(db.mapPins).where(eq(db.mapPins.serverId, "s2"))).length, 0, "server delete cascades the remaining server's pins");
const rawFresh = new Sqlite(freshPath);
try {
  equal(rawFresh.prepare("PRAGMA foreign_key_check").all(), [], "no foreign-key violations after cleanup");
  const fks = rawFresh.prepare("PRAGMA foreign_key_list('map_sensor_markers')").all();
  check(fks.some((fk) => fk.table === "rust_servers" && fk.on_delete.toLowerCase() === "cascade"), "server FK cascades on delete");
  check(fks.some((fk) => fk.table === "rust_entities" && fk.on_delete.toLowerCase() === "set null"), "alarm FK sets null on delete");
  const indexList = rawFresh.prepare("PRAGMA index_list('map_sensor_markers')").all();
  check(indexList.some((idx) => idx.name === "map_sensor_markers_server_idx"), "server list index exists");
  equal(
    rawFresh.prepare("PRAGMA index_info('map_sensor_markers_server_idx')").all().map((col) => col.name),
    ["server_id"],
    "server list index covers server_id",
  );
} finally {
  rawFresh.close();
}
fresh.$client.close();

// --- Upgrade fixture: apply real 0027 over a pre-0027 DB with existing annotations.
const journalPath = path.join(migrationsSource, "meta/_journal.json");
const journal = JSON.parse(readFileSync(journalPath, "utf8"));
const baseline = { ...journal, entries: journal.entries.filter((entry) => entry.idx < 28) };
check(baseline.entries.at(-1)?.tag === "0026_animal_genotype", "baseline journal ends at 0026");
equal(journal.entries.at(-1)?.tag, "0027_map_sensor_markers", "journal ends at 0027_map_sensor_markers");
const baselineFolder = path.join(dir, "baseline");
mkdirSync(path.join(baselineFolder, "meta"), { recursive: true });
writeFileSync(path.join(baselineFolder, "meta/_journal.json"), JSON.stringify(baseline));
for (const entry of baseline.entries) {
  copyFileSync(
    path.join(migrationsSource, `${entry.tag}.sql`),
    path.join(baselineFolder, `${entry.tag}.sql`),
  );
}

const upgradePath = path.join(dir, "upgrade.db");
const upgradeUrl = `file:${upgradePath}`;
const legacy = new Sqlite(upgradePath);
try {
  legacy.pragma("foreign_keys = ON");
  migrate(drizzle(legacy), { migrationsFolder: baselineFolder });
  legacy
    .prepare(
      `INSERT INTO rust_servers
        (id, name, ip, port, player_id, player_token_encrypted, is_active, notification_settings_json, created_at, updated_at)
       VALUES ('legacy-server', 'Legacy', '10.0.0.1', 28082, 'legacy-player', 'legacy-token', 0, ?, 1, 1)`,
    )
    .run(JSON.stringify({ automationBase: { mapPinId: "legacy-base-pin" } }));
  legacy
    .prepare(
      `INSERT INTO map_pins
        (id, server_id, label, x, y, notes, screenshot_path, created_by, created_at, updated_at)
       VALUES ('legacy-pin', 'legacy-server', 'Legacy pin', 111, 222, 'legacy notes', 'legacy-shot.jpg', 'Legacy', 1, 1)`,
    )
    .run();
  legacy
    .prepare(
      `INSERT INTO map_drawings
        (id, server_id, tool, color, width, points_json, label, created_by, created_at)
       VALUES ('legacy-draw', 'legacy-server', 'pen', '#fff', 2, '[{"x":1,"y":2}]', 'legacy line', 'Legacy', 1)`,
    )
    .run();
} finally {
  legacy.close();
}

db.runMigrations(upgradeUrl);
db.runMigrations(upgradeUrl);
const upgraded = db.createDatabase(upgradeUrl);
const [legacyPin] = await upgraded
  .select()
  .from(db.mapPins)
  .where(eq(db.mapPins.id, "legacy-pin"));
check(
  legacyPin.notes === "legacy notes" && legacyPin.screenshotPath === "legacy-shot.jpg" && legacyPin.x === 111,
  "upgrade preserves existing pin notes and screenshot column",
);
const [legacyDraw] = await upgraded
  .select()
  .from(db.mapDrawings)
  .where(eq(db.mapDrawings.id, "legacy-draw"));
check(
  legacyDraw.pointsJson === '[{"x":1,"y":2}]' && legacyDraw.label === "legacy line",
  "upgrade preserves existing drawings",
);
const [legacyServer] = await upgraded
  .select()
  .from(db.rustServers)
  .where(eq(db.rustServers.id, "legacy-server"));
check(
  JSON.parse(legacyServer.notificationSettingsJson).automationBase.mapPinId === "legacy-base-pin",
  "upgrade preserves the automation base map pin reference",
);
equal(await upgraded.select().from(db.mapSensorMarkers), [], "upgrade starts with no sensor markers");
const rawUpgrade = new Sqlite(upgradePath);
try {
  const pinColumns = rawUpgrade.prepare("PRAGMA table_info('map_pins')").all().map((col) => col.name);
  check(
    pinColumns.includes("notes") && pinColumns.includes("screenshot_path"),
    "pin notes and screenshot columns still exist after the migration",
  );
} finally {
  rawUpgrade.close();
}
upgraded.$client.close();

console.log(`map sensor storage check passed (${checks} checks)`);
