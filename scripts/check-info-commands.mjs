import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { RustPlusManager } from "../packages/rustplus-client/dist/index.js";
import { formatServerPop, isTeamChatBotCommand } from "../packages/shared/dist/index.js";
import { commands } from "../apps/discord-bot/dist/commands.js";

process.env.DISCORD_GUILD_ID = "";
const { executeTeamChatCommand } = await import("../apps/api/dist/lib/team-chat-command-handler.js");
let muted = false;
const db = {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => [
    { notificationSettingsJson: JSON.stringify({ teamChatBot: { muted, commandDelayMs: 0 } }) },
  ] }) }) }),
};
let calls = 0;
let members = [];
const midday = { time: 12.5, sunrise: 6, sunset: 18 };
let gameTime = midday;
let staleTime = false;
const rustPlus = {
  getStatus: () => ({ connected: true, fcmListening: false }),
  getServerInfo: async () => { calls++; return { players: 0, maxPlayers: 100, map: "Procedural Map", seed: 123, mapSize: 4000 }; },
  getTime: async (onStale) => {
    if (staleTime) onStale?.();
    return gameTime;
  },
  getTeamInfo: async () => ({ members }),
  getMap: async () => ({ monuments: [] }),
};
const run = (message) => executeTeamChatCommand(db, rustPlus, { serverId: "test", message });

assert(commands.some((command) => command.name === "pop"));
assert.equal(formatServerPop({ players: 0, maxPlayers: 100 }), "RustTools: Pop: 0/100");
assert.equal(formatServerPop({ queuedPlayers: 0 }), "RustTools: Pop: ?/? · Queue: 0");
for (const command of ["pop", "status", "time", "map", "team", "deepsea", "ds", "help"]) {
  assert(isTeamChatBotCommand(`!${command}`), command);
}
assert.match((await run("!POP")).reply, /Pop: 0\/100/);
assert.match((await run("!status")).reply, /connected.*not listening/);
const beforeTime = new Date().toISOString().slice(11, 16);
const timeReply = (await run("!time")).reply;
assert.match(timeReply, /12:30 \(day\).*Night in 5h 30m in-game · \d{2}:\d{2} UTC$/);
assert([beforeTime, new Date().toISOString().slice(11, 16)].some(utc => timeReply.endsWith(` · ${utc} UTC`)));
staleTime = true;
assert.match((await run("!time")).reply, /^RustTools: Time: 12:30 \(day\) · \d{2}:\d{2} UTC$/);
staleTime = false;
gameTime = { time: 23.5, sunrise: 6, sunset: 18 };
assert.match((await run("!time")).reply, /23:30 \(night\).*Day in 6h 30m in-game/);
gameTime = { time: 6, sunrise: 6, sunset: 18 };
assert.match((await run("!time")).reply, /06:00 \(day\).*Night in 12h 0m in-game/);
gameTime = { time: 18, sunrise: 6, sunset: 18 };
assert.match((await run("!time")).reply, /18:00 \(night\).*Day in 12h 0m in-game/);
gameTime = { time: 12.5 };
assert.match((await run("!time")).reply, /^RustTools: Time: 12:30 · \d{2}:\d{2} UTC$/);
gameTime = { time: 12.5, sunrise: 6, sunset: NaN };
assert.doesNotMatch((await run("!time")).reply, / in .*in-game/);
gameTime = { time: 12.5, sunrise: 6, sunset: 18, isDay: false };
assert.doesNotMatch((await run("!time")).reply, / in .*in-game/);
gameTime = null;
assert.match((await run("!time")).reply, /^RustTools: Time: unavailable · \d{2}:\d{2} UTC$/);
assert.match((await run("!map")).reply, /Procedural Map.*123.*4000m/);
assert.match((await run("!team")).reply, /No teammates/);
members = Array.from({ length: 20 }, (_, i) => ({
  name: `Teammate${i}`, steamId: String(i + 1), isOnline: true, isAlive: true,
}));
const roster = await run("!team");
assert(roster.replies.length > 1);
assert(roster.replies.every((part) => part.length <= 120));
for (const member of members) assert(roster.replies.join("").includes(`${member.name} (`));
const botSource = readFileSync(new URL("../apps/discord-bot/src/index.ts", import.meta.url), "utf8");
const popCase = botSource.split('case "pop": {')[1].split('case "devices":')[0];
assert(popCase.indexOf("await interaction.deferReply()") >= 0);
assert(popCase.indexOf("await interaction.deferReply()") < popCase.indexOf("await internalFetch"));
assert.equal((await run("!deepsea")).reply, (await run("!ds")).reply);
assert((await run("!help")).replies.join(" ").includes("!pop"));
muted = true;
const before = calls;
assert.equal(await run("!pop"), null);
assert.equal(calls, before);

// Two callers share a failed refresh, but each is notified about its own fallback.
const manager = new RustPlusManager();
const cachedTime = { at: Date.now(), value: midday };
manager.readCache.set("time", cachedTime);
const staleCalls = [0, 0];
assert.equal(await manager.getTime(() => staleCalls[0]++), midday);
assert.deepEqual(staleCalls, [0, 0]);
cachedTime.at -= 60_000;

let refreshes = 0;
let finishRefresh;
const response = new Promise((resolve) => { finishRefresh = resolve; });
manager.getActiveConnection = () => ({
  client: { getTime(callback) { refreshes++; void response.then(callback); } },
});
const first = manager.getTime(() => staleCalls[0]++);
const second = manager.getTime(() => staleCalls[1]++);
finishRefresh({ response: { error: { error: "test_refresh_failed" } } });
for (const value of await Promise.all([first, second])) assert.equal(value, midday);
assert.equal(refreshes, 1);
assert.deepEqual(staleCalls, [1, 1]);
console.log("info commands: ok");
