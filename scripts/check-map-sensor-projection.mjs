/**
 * Offline check for the 2D sensor range projection. No network, no browser.
 *
 * Uses the real shared helpers with a non-square, ocean-padded transform and asserts
 * that a known radius becomes the expected pixel radius (not doubled), and that the
 * marker center and ring edge land where the helpers say. It also reads the SVG layer
 * source to confirm it draws sensors with both helpers and keeps the ring non-interactive.
 *
 * Run after building shared: node scripts/check-map-sensor-projection.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sharedDist = path.join(repoRoot, "packages/shared/dist/index.js");
if (!fs.existsSync(sharedDist)) {
  console.error("Missing packages/shared/dist/index.js — run `npm run build` first.");
  process.exit(1);
}
const { worldToMapPixel, worldLengthToMapPixels, mapCoordinateScale } = await import(
  pathToFileURL(sharedDist).href
);

// Non-square padded image: 1200 x 1000 px, 100 px ocean margin, 4000 m world.
// scale = (1200 - 2*100) / 4000 = 0.25 px per meter (width-derived, as in the app).
const transform = { imageWidth: 1200, imageHeight: 1000, oceanMargin: 100, worldSize: 4000 };
const near = (actual, expected, label) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: expected ${expected}, got ${actual}`);

near(mapCoordinateScale(transform), 0.25, "scale");

// 40 m at 0.25 px/m is 10 px, not 20 px.
near(worldLengthToMapPixels(40, transform), 10, "40 m ring radius");
// Fractional meters are preserved, not rounded.
near(worldLengthToMapPixels(2.5, transform), 0.625, "2.5 m ring radius");

// Marker center: world (1000, 2000) -> x = 100 + 250, y = 1000 - (100 + 500).
const center = worldToMapPixel(1000, 2000, transform);
near(center.x, 350, "center x");
near(center.y, 400, "center y");

// Ring edge: moving 40 m east/north in world space moves the pixel by exactly the ring radius
// (north is up, so y decreases).
const radiusPx = worldLengthToMapPixels(40, transform);
const east = worldToMapPixel(1040, 2000, transform);
near(east.x - center.x, radiusPx, "east edge dx");
near(east.y - center.y, 0, "east edge dy");
const north = worldToMapPixel(1000, 2040, transform);
near(center.y - north.y, radiusPx, "north edge dy");
near(north.x - center.x, 0, "north edge dx");

// The SVG layer must use both helpers for sensors and must not make the ring interactive.
const layerSrc = fs.readFileSync(
  path.join(repoRoot, "apps/web/src/components/MapDrawingLayer.tsx"),
  "utf8",
);
assert.match(layerSrc, /worldLengthToMapPixels\(\s*sensor\.radiusMeters\s*,\s*transform\s*\)/, "ring uses worldLengthToMapPixels");
assert.match(layerSrc, /worldToMapPixel\(\s*sensor\.x\s*,\s*sensor\.y\s*,\s*transform\s*\)/, "center uses worldToMapPixel");
const ringBlock = layerSrc.match(/className="map-sensor-range"[\s\S]*?\/>/);
assert.ok(ringBlock, "ring element found");
assert.match(ringBlock[0], /pointerEvents="none"/, "ring is non-interactive");

// A 10 m ring at 0.25 px/m is 2.5 px: smaller than the 10 px marker glyph. An accurate-radius
// edge must therefore be drawn AFTER (above) the marker and stay non-pickable.
near(worldLengthToMapPixels(10, transform), 2.5, "10 m ring radius");
const markerAt = layerSrc.indexOf("className={`map-sensor-marker");
const edgeAt = layerSrc.indexOf('className="map-sensor-range-edge"');
assert.ok(markerAt > 0 && edgeAt > markerAt, "range edge is drawn above the sensor marker");
const edgeBlock = layerSrc.slice(edgeAt, edgeAt + 900);
assert.match(edgeBlock, /pointerEvents="none"|pointerEvents="none"/, "edge is non-interactive");
assert.match(edgeBlock, /r=\{ringPx\}/, "edge uses the accurate projected radius");

// Ordinary markup must not leak while annotations are hidden and only sensors keep the layer mounted.
assert.match(layerSrc, /const ordinary = visible \|\| basePickMode/, "ordinary gate defined");
for (const gate of [
  /\{ordinary && drawings\.map/,
  /\{ordinary && draft\.length > 1/,
  /\{ordinary && pendingDrawing/,
  /\{ordinary && pendingPin/,
  /\{ordinary && pendingBasePoint/,
  /\{ordinary &&\s+pins\.map/,
]) {
  assert.match(layerSrc, gate, `ordinary markup gated: ${gate}`);
}

// The wrapper is pointer-transparent; the svg is only interactive when editable.
const css = fs.readFileSync(path.join(repoRoot, "apps/web/src/index.css"), "utf8");
assert.match(css, /\.map-drawing-wrap\s*\{[^}]*pointer-events:\s*none/, "wrapper is pointer-transparent");
assert.match(css, /\.map-drawing-layer\.editable\s*\{[^}]*pointer-events:\s*auto/, "editable svg opts back in");

// A 1 m ring at 0.25 px/m projects to 0.25 px. Strokes must stay below the radius so they
// cannot swallow it, and no center dot may cover it. The geometry itself is not inflated.
const styleSrc = fs.readFileSync(path.join(repoRoot, "apps/web/src/lib/map-sensor-style.ts"), "utf8");
const strokeFn = styleSrc.match(/export function sensorEdgeStrokes\(ringPx: number\) \{[\s\S]*?\n\}/);
assert.ok(strokeFn, "sensorEdgeStrokes found");
const sensorEdgeStrokes = new Function(
  `${strokeFn[0].replace("export ", "").replace("ringPx: number", "ringPx")}; return sensorEdgeStrokes;`,
)();
for (const meters of [1, 2.5, 10, 30, 150]) {
  const r = worldLengthToMapPixels(meters, transform);
  const { halo, core } = sensorEdgeStrokes(r);
  assert.ok(halo / 2 < r, `${meters} m: halo ${halo} leaves the ring center (r=${r}) unobstructed`);
  assert.ok(core / 2 < r && core <= halo, `${meters} m: core stroke below radius`);
}
near(worldLengthToMapPixels(1, transform), 0.25, "1 m ring radius");
assert.ok(!/r=\{1\.5\}/.test(edgeBlock), "no center dot over the range edge");
assert.match(edgeBlock, /sensorEdgeStrokes|edge\.halo/, "edge uses capped strokes");

// The surface stays mounted for placement with annotations off and zero sensors saved.
assert.match(
  layerSrc,
  /if \(!visible && !basePickMode && sensors\.length === 0 && !pendingSensor && !sensorActive\) return null/,
  "early return keeps the surface when sensorActive",
);
assert.ok(
  layerSrc.indexOf("const clickPlacing") < layerSrc.indexOf("return null"),
  "clickPlacing/sensorActive computed before the early return",
);
// Sensor placement clicks pass through drawing strokes (handler returns without stopPropagation).
assert.match(layerSrc, /if \(penActive \|\| clickPlacing\) return;\s*e\.stopPropagation\(\);\s*onSelectDrawing/, "drawings let placement through");

// Cross-server mismatch in MapPage: fail closed for the epoch. No auto-reconcile scaffolding.
const pageSrc = fs.readFileSync(path.join(repoRoot, "apps/web/src/pages/MapPage.tsx"), "utf8");
for (const gone of ["reloadNonce", "reconciling", "hideOverlays", "retryEpochRef", "identityRetryRef", "MAX_IDENTITY_RETRIES", "NO_DRAWINGS", "NO_PINS", "fresh"]) {
  assert.ok(!new RegExp(`\\b${gone}\\b`).test(pageSrc.replace(/refreshing|refreshLive/g, "")), `retry scaffolding removed: ${gone}`);
}
// Latch is set once per epoch from differing IDs only (no cache/fresh condition, no unlock on later match).
assert.match(pageSrc, /sensorState\.serverId !== mapIdentity\.serverId/, "mismatch = both IDs known and different");
assert.match(pageSrc, /if \(idsDiffer && mismatchEpoch !== epoch\) setMismatchEpoch\(epoch\)/, "latched per epoch");
assert.ok(!/setMismatchEpoch\(null\)/.test(pageSrc), "latch is never cleared by a later match");
assert.match(pageSrc, /const mapMismatch = mismatchEpoch === epoch/, "latch scoped to the local epoch");
// A sensor GET error clears the list (no identity) and must not latch.
assert.match(pageSrc, /setSensorState\(null\);\s*setSensorError\(/, "network error is not a mismatch");
// On latch: targeted cache clear, whole map replaced by status + reload control.
const clearBlock = pageSrc.slice(pageSrc.indexOf("if (!mapMismatch) return;"), pageSrc.indexOf("}, [mapMismatch]"));
for (const needle of ["MAP_DATA_PATH", "MAP_OVERLAYS_PATH", '"/automation-settings"']) {
  assert.ok(clearBlock.includes(needle), `mismatch clears cache: ${needle}`);
}
assert.match(pageSrc, /const mapContent = mapMismatch \?/, "map replaced when latched");
assert.match(pageSrc, /window\.location\.reload\(\)/, "reload control");
// Identity-less cached payloads are still refreshed from the network.
assert.match(pageSrc, /if \(!cachedMap\.value\.serverId\) invalidateApiCache\(MAP_DATA_PATH\)/, "identity-less cache re-read");

console.log("check-map-sensor-projection: ok");
