/**
 * Write-time validation for raid_direction automation rules. Every route that stores a rule
 * (create, update, enable) goes through {@link validateRaidRuleWrite}; the runtime applies the
 * same shared analysis, so a rule that slipped past (legacy row, manual DB edit) is ignored
 * there rather than trusted.
 */
import { eq, inArray } from "drizzle-orm";
import type { Database } from "@rusttools/db";
import { rustEntities, switchGroups } from "@rusttools/db";
import type {
  AutomationAction,
  AutomationCondition,
  AutomationTrigger,
  NormalizedRaidTrigger,
} from "@rusttools/shared";
import { analyzeRaidRules, normalizeRaidDirectionTrigger, raidUnsafeActionReason } from "@rusttools/shared";
import { listAutomationRules } from "./automation-engine.js";

export interface RaidRuleCandidate {
  /** Existing rule id when updating; omitted on create. */
  id?: string;
  enabled: boolean;
  trigger: AutomationTrigger;
  conditions: AutomationCondition[];
  actions: AutomationAction[];
}

export type RaidRuleValidation =
  | { ok: true; trigger: AutomationTrigger }
  | { ok: false; error: string };

const CANDIDATE_ID = "__candidate__";

let exclusive: Promise<unknown> = Promise.resolve();

/**
 * Serialise rule writes so two concurrent requests cannot each pass the "no repeated alarm/label"
 * check and then both save.
 */
export function runRuleWriteExclusive<T>(task: () => Promise<T>): Promise<T> {
  const run = exclusive.then(task, task);
  exclusive = run.catch(() => undefined);
  return run;
}

export async function validateRaidRuleWrite(
  db: Database,
  serverId: string,
  candidate: RaidRuleCandidate,
): Promise<RaidRuleValidation> {
  const trigger = candidate.trigger as AutomationTrigger | null | undefined;
  if (!trigger || typeof trigger !== "object" || trigger.type !== "raid_direction") {
    return { ok: true, trigger: candidate.trigger };
  }

  const normalized = normalizeRaidDirectionTrigger(trigger);
  if (!normalized.ok) return normalized;

  if (!Array.isArray(candidate.conditions)) return { ok: false, error: "conditions must be a list" };
  if (!Array.isArray(candidate.actions)) return { ok: false, error: "actions must be a list" };

  for (const action of candidate.actions) {
    if (!action || typeof action !== "object") return { ok: false, error: "Invalid action" };
    const reason = raidUnsafeActionReason(action);
    if (reason) return { ok: false, error: reason };
  }

  const refError = await checkServerReferences(db, serverId, candidate, normalized.trigger);
  if (refError) return { ok: false, error: refError };

  if (candidate.enabled) {
    const existing = await listAutomationRules(db, serverId);
    const others = existing
      .filter((r) => r.id !== candidate.id)
      .map((r) => ({ id: r.id, enabled: r.enabled, trigger: r.trigger }));
    const analysis = analyzeRaidRules([
      ...others,
      { id: CANDIDATE_ID, enabled: true, trigger: normalized.trigger },
    ]);
    const conflict = analysis.errors.get(CANDIDATE_ID);
    if (conflict) return { ok: false, error: conflict };
  }

  return { ok: true, trigger: normalized.trigger };
}

async function checkServerReferences(
  db: Database,
  serverId: string,
  candidate: RaidRuleCandidate,
  trigger: NormalizedRaidTrigger,
): Promise<string | null> {
  if (trigger.raidMatch === "side") {
    const alarmIds = [trigger.raidOuterAlarmId, trigger.raidInnerAlarmId];
    const rows = await db.select().from(rustEntities).where(inArray(rustEntities.id, alarmIds));
    for (const alarmId of alarmIds) {
      const row = rows.find((r) => r.id === alarmId);
      if (!row) return `Alarm ${alarmId} does not exist`;
      if (row.serverId !== serverId) return `Alarm ${alarmId} belongs to another server`;
      if (row.entityType !== "smart_alarm") return `Device ${alarmId} is not a Smart Alarm`;
    }
  }

  // Actions and conditions run bound to this server, so they may only reference its own devices.
  const entityIds = new Set<string>();
  for (const action of candidate.actions) {
    if (action.type === "set_switch" && action.entityId) entityIds.add(action.entityId);
  }
  for (const condition of candidate.conditions) {
    if (condition?.entityId) entityIds.add(condition.entityId);
  }
  if (entityIds.size > 0) {
    const rows = await db.select().from(rustEntities).where(inArray(rustEntities.id, [...entityIds]));
    for (const id of entityIds) {
      const row = rows.find((r) => r.id === id);
      if (!row) return `Device ${id} does not exist`;
      if (row.serverId !== serverId) return `Device ${id} belongs to another server`;
    }
    for (const action of candidate.actions) {
      if (action.type !== "set_switch" || !action.entityId) continue;
      const row = rows.find((r) => r.id === action.entityId);
      if (row && row.entityType !== "smart_switch") return `Device ${action.entityId} is not a Smart Switch`;
    }
  }

  for (const action of candidate.actions) {
    if (action.type !== "toggle_switch_group" || !action.groupId) continue;
    const [group] = await db
      .select()
      .from(switchGroups)
      .where(eq(switchGroups.id, action.groupId))
      .limit(1);
    if (!group) return `Switch group ${action.groupId} does not exist`;
    if (group.serverId !== serverId) return `Switch group ${action.groupId} belongs to another server`;
  }

  return null;
}
