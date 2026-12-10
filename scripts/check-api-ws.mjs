import assert from "node:assert/strict";

/**
 * Offline regression checks for the WS hardening + role-cache eviction:
 *  - WsHub admission predicate used by BOTH /ws and /auth/ws-token: a revocation
 *    that lands during awaited identity/permission work is detected from the
 *    global watermark captured beforehand, and re-checked at registration.
 *  - WsHub: cameraFrame filtering, broken-socket isolation, dead-socket rejection,
 *    and intended-logout semantics (a fresh watermark re-admits after re-login).
 *  - Discord member-role cache: definitive 404 evicts; transient (status, thrown
 *    fetch, malformed body) re-reads the cache so concurrent invalidation wins.
 *
 * Runs against the compiled API (apps/api/dist). No network: fetch is mocked.
 * Prereq: build @rusttools/shared then apps/api (tsc) so apps/api/dist/ is fresh.
 * Run:    node scripts/check-api-ws.mjs
 */

function mockSocket() {
  const handlers = new Map();
  return {
    readyState: 1,
    sent: [],
    closed: null,
    on(event, cb) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(cb);
    },
    off(event, cb) {
      const list = handlers.get(event);
      if (!list) return;
      const index = list.indexOf(cb);
      if (index >= 0) list.splice(index, 1);
    },
    emit(event) {
      for (const cb of handlers.get(event) ?? []) cb();
    },
    send(message) {
      this.sent.push(message);
    },
    close(code, reason) {
      this.closed = [code, reason];
      this.readyState = 3;
      this.emit("close");
    },
  };
}

// --- WsHub admission + revocation predicate ------------------------------
const { WsHub } = await import("../apps/api/dist/services/ws-hub.js");
const hub = new WsHub();

const viewPerm = { view: true, switch: false, admin: false };
const switchPerm = { view: true, switch: true, admin: false };

const w0 = hub.currentWatermark();
const viewer = mockSocket();
const switcher = mockSocket();
assert.equal(
  hub.add(viewer, { userId: "u-view", permissions: viewPerm, sinceWatermark: w0 }),
  true,
);
assert.equal(
  hub.add(switcher, { userId: "u-switch", permissions: switchPerm, sinceWatermark: w0 }),
  true,
);
assert.equal(hub.size(), 2);

// Plain events reach everyone; cameraFrame is gated on switch.
hub.broadcast("notification", { hello: 1 });
assert.equal(viewer.sent.length, 1);
assert.equal(switcher.sent.length, 1);
hub.broadcast("cameraFrame", { frame: "x" });
assert.equal(viewer.sent.length, 1, "view-only client must not receive cameraFrame");
assert.equal(switcher.sent.length, 2, "switch client must receive cameraFrame");

// A socket whose send throws must not abort delivery to the rest.
const broken = mockSocket();
broken.send = () => {
  throw new Error("dead socket");
};
assert.equal(
  hub.add(broken, { userId: "u-broken", permissions: switchPerm, sinceWatermark: w0 }),
  true,
);
hub.broadcast("notification", { hello: 2 });
assert.equal(switcher.sent.length, 3, "broken socket must not abort broadcast");
assert.equal(hub.size(), 2, "broken socket removed after send failure");

// A socket that disconnected during async auth must not be registered.
const dead = mockSocket();
dead.readyState = 3;
assert.equal(
  hub.add(dead, { userId: "u-dead", permissions: switchPerm, sinceWatermark: w0 }),
  false,
);
assert.equal(hub.size(), 2, "closed socket must not be added");

// --- awaited revocation: the actual predicate both endpoints use ----------
// Capture the watermark before "identity resolution", then revoke while awaiting.
const captured = hub.currentWatermark();
hub.revokeUser("u-view");
assert.equal(hub.isRevokedSince("u-view", captured), true, "revoked user must be rejected");
assert.equal(hub.isRevokedSince("u-neutral", captured), false, "unrelated users unaffected");
assert.deepEqual(viewer.closed, [4401, "Unauthorized"], "revoked live socket closed");
assert.equal(hub.size(), 1);

// Admission under the stale captured watermark is refused at the registration
// point (this is what /ws + add() and /auth/ws-token + isRevokedSince rely on).
const late = mockSocket();
assert.equal(
  hub.add(late, { userId: "u-view", permissions: switchPerm, sinceWatermark: captured }),
  false,
  "admission must be refused after an awaited revocation",
);
assert.equal(hub.size(), 1);

// Intended logout semantics: a fresh watermark captured after re-login re-admits.
const readmit = mockSocket();
assert.equal(
  hub.add(readmit, {
    userId: "u-view",
    permissions: switchPerm,
    sinceWatermark: hub.currentWatermark(),
  }),
  true,
  "a fresh watermark after re-login must be admitted",
);
assert.equal(hub.size(), 2);

// Close handler also removes.
readmit.emit("close");
assert.equal(hub.size(), 1);
switcher.emit("close");
assert.equal(hub.size(), 0);

// --- Discord member-role cache ------------------------------------------
process.env.DISCORD_BOT_TOKEN = "test-token";
process.env.DISCORD_GUILD_ID = "123";
const rolesMod = await import("../apps/api/dist/lib/discord-member-roles-cache.js");

const realFetch = globalThis.fetch;
const realNow = Date.now;
const t0 = realNow();
let nowVal = t0;
// Controlled clock so the TTL can be crossed deterministically.
Date.now = () => nowVal;

const ok = (roles) => ({ ok: true, status: 200, json: async () => ({ roles }) });
const fail = (status) => ({ ok: false, status, json: async () => ({}) });
let fetchImpl = async () => ok([]);
globalThis.fetch = () => fetchImpl();

try {
  const user = "roles-u1";
  const ttl = 3 * 60 * 1000;

  // 1) success caches a positive entry.
  fetchImpl = async () => ok(["r1"]);
  assert.deepEqual(await rolesMod.getDiscordMemberRoles(user), ["r1"]);

  // 2) after TTL, a definitive 404 evicts (not treated as transient).
  nowVal = t0 + ttl;
  fetchImpl = async () => fail(404);
  assert.deepEqual(await rolesMod.getDiscordMemberRoles(user), []);

  // 3) the next call truly re-fetches — no resurrected stale entry.
  fetchImpl = async () => ok(["r2"]);
  assert.deepEqual(await rolesMod.getDiscordMemberRoles(user), ["r2"]);

  // 4) invalidation during an in-flight transient fetch is honored: the transient
  //    path re-reads the cache instead of using a pre-fetch snapshot.
  nowVal += ttl;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  fetchImpl = async () => {
    await gate;
    return fail(500);
  };
  const pending = rolesMod.getDiscordMemberRoles(user);
  rolesMod.invalidateDiscordMemberRoleCache(user);
  release();
  assert.deepEqual(await pending, [], "transient must re-read cache, honoring invalidation");

  // 5) refill.
  fetchImpl = async () => ok(["r3"]);
  assert.deepEqual(await rolesMod.getDiscordMemberRoles(user), ["r3"]);

  // 6) a thrown fetch is transient and keeps last-known roles.
  nowVal += ttl;
  fetchImpl = async () => {
    throw new Error("network down");
  };
  assert.deepEqual(await rolesMod.getDiscordMemberRoles(user), ["r3"]);

  // 7) a malformed body (thrown parse) is transient and keeps last-known roles.
  fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => {
      throw new Error("bad json");
    },
  });
  assert.deepEqual(await rolesMod.getDiscordMemberRoles(user), ["r3"]);

  // 8) transient with no cache denies (empty).
  fetchImpl = async () => fail(503);
  assert.deepEqual(await rolesMod.getDiscordMemberRoles("roles-u2"), []);
} finally {
  globalThis.fetch = realFetch;
  Date.now = realNow;
}

console.log("api ws hub + auth revocation + role cache eviction OK");
