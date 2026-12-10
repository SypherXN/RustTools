import assert from "node:assert/strict";
import { automationRules } from "@rusttools/db";
import {
  dispatchAutomationEvent,
  evaluateIntervalAutomationRules,
} from "../apps/api/dist/lib/automation-engine.js";

const now = new Date();
const row = (id, trigger, conditions, actions) => ({
  id, serverId: "server", name: id, enabled: true,
  triggerJson: JSON.stringify(trigger),
  conditionsJson: JSON.stringify(conditions),
  actionsJson: JSON.stringify(actions),
  createdAt: now, updatedAt: now,
});
const actions = [
  { type: "set_switch", entityId: "first", switchValue: true },
  { type: "set_switch", entityId: "second", switchValue: false },
];
const calls = [];
let rows = [];
let entityId = 0;
const db = {
  select() {
    return {
      from(table) {
        return {
          where() {
            if (table === automationRules) return Promise.resolve(rows);
            return { limit: async () => [{ entityId: ++entityId, entityType: "smart_switch" }] };
          },
        };
      },
    };
  },
};
const rustPlus = {
  async toggleSwitch(id, value) {
    calls.push([id, value]);
    if (id === 1) throw new Error("offline");
  },
};
const notifications = {};
const errors = [];
const originalError = console.error;
console.error = (...args) => errors.push(args);
try {
  rows = [
    { ...row("bad-json", { type: "smart_alarm" }, [], []), actionsJson: "{" },
    row("bad-rule", { type: "smart_alarm" }, null, []),
    row("actions", { type: "smart_alarm" }, [], actions),
    row("sibling", { type: "smart_alarm" }, [], [actions[1]]),
  ];
  await dispatchAutomationEvent(db, rustPlus, notifications, "server", "smart_alarm", {});
  assert.deepEqual(calls, [[1, true], [2, false], [3, false]]);
  assert.equal(errors.length, 3);

  rows = [
    row("bad-interval", { type: "interval" }, null, []),
    row("good-interval", { type: "interval" }, [], [actions[1]]),
  ];
  await evaluateIntervalAutomationRules(db, rustPlus, notifications, "server");
  assert.deepEqual(calls.at(-1), [4, false]);
  assert.equal(errors.length, 4);
} finally {
  console.error = originalError;
}
console.log("automation failure isolation OK");
