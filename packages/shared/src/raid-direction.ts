/**
 * Raid-direction automation trigger: validation and ownership analysis shared by the
 * API write path and the runtime. Pure — no I/O.
 *
 * Model: a "side" rule names one direction and two Smart Alarms (outer, inner). The side
 * matches when the outer alarm turns ON and the inner alarm turns ON afterwards within
 * `raidWindowSeconds`. A fixed {@link RAID_CLASSIFICATION_MS} classification window starts at the
 * first completed side match; one distinct side runs that side's rule, several distinct sides
 * run only `multiple` rules.
 */
import type { AutomationAction, AutomationTrigger } from "./automation.js";

export const RAID_WINDOW_MIN_SECONDS = 1;
export const RAID_WINDOW_MAX_SECONDS = 120;
export const RAID_WINDOW_DEFAULT_SECONDS = 20;
export const RAID_COOLDOWN_MIN_SECONDS = 0;
export const RAID_COOLDOWN_MAX_SECONDS = 600;
export const RAID_COOLDOWN_DEFAULT_SECONDS = 60;
export const RAID_SIDE_MAX_LENGTH = 40;
/** Fixed (not configurable) time from the first completed side match to classification. */
export const RAID_CLASSIFICATION_MS = 2000;

export interface RaidSideTrigger {
  type: "raid_direction";
  raidMatch: "side";
  raidSide: string;
  raidOuterAlarmId: string;
  raidInnerAlarmId: string;
  raidWindowSeconds: number;
  raidCooldownSeconds: number;
}

export interface RaidMultipleTrigger {
  type: "raid_direction";
  raidMatch: "multiple";
  raidCooldownSeconds: number;
}

export type NormalizedRaidTrigger = RaidSideTrigger | RaidMultipleTrigger;

export type RaidTriggerResult =
  | { ok: true; trigger: NormalizedRaidTrigger }
  | { ok: false; error: string };

function absent(value: unknown): boolean {
  return value === undefined || value === null;
}

function readInteger(
  value: unknown,
  label: string,
  min: number,
  max: number,
  fallback: number,
): { ok: true; value: number } | { ok: false; error: string } {
  if (absent(value)) return { ok: true, value: fallback };
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    return { ok: false, error: `${label} must be a whole number from ${min} to ${max}` };
  }
  return { ok: true, value };
}

/** Case/space-insensitive key used to detect repeated side labels. */
export function raidSideLabelKey(label: string): string {
  return label.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Validate and canonicalise a raid_direction trigger. Returns a fresh trigger holding only the
 * fields that apply to its match mode (defaults filled in). Never mutates the input.
 */
export function normalizeRaidDirectionTrigger(trigger: AutomationTrigger): RaidTriggerResult {
  const raw = trigger as unknown as Record<string, unknown>;
  const match = absent(raw.raidMatch) ? "side" : raw.raidMatch;
  if (match !== "side" && match !== "multiple") {
    return { ok: false, error: 'raidMatch must be "side" or "multiple"' };
  }

  const cooldown = readInteger(
    raw.raidCooldownSeconds,
    "Cooldown",
    RAID_COOLDOWN_MIN_SECONDS,
    RAID_COOLDOWN_MAX_SECONDS,
    RAID_COOLDOWN_DEFAULT_SECONDS,
  );
  if (!cooldown.ok) return cooldown;

  if (match === "multiple") {
    for (const key of ["raidSide", "raidOuterAlarmId", "raidInnerAlarmId", "raidWindowSeconds"]) {
      if (!absent(raw[key])) {
        return { ok: false, error: `${key} only applies to a single side; a "multiple" rule takes only match and cooldown` };
      }
    }
    return {
      ok: true,
      trigger: { type: "raid_direction", raidMatch: "multiple", raidCooldownSeconds: cooldown.value },
    };
  }

  if (typeof raw.raidSide !== "string") return { ok: false, error: "Enter the side name" };
  const side = raw.raidSide.trim().replace(/\s+/g, " ");
  if (!side) return { ok: false, error: "Enter the side name" };
  if (side.length > RAID_SIDE_MAX_LENGTH) {
    return { ok: false, error: `Side name must be at most ${RAID_SIDE_MAX_LENGTH} characters` };
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(side)) {
    return { ok: false, error: "Side name cannot contain control characters" };
  }

  const outer = raw.raidOuterAlarmId;
  const inner = raw.raidInnerAlarmId;
  if (typeof outer !== "string" || !outer.trim()) return { ok: false, error: "Choose the outer alarm" };
  if (typeof inner !== "string" || !inner.trim()) return { ok: false, error: "Choose the inner alarm" };
  if (outer === inner) return { ok: false, error: "Outer and inner alarms must be different" };

  const window = readInteger(
    raw.raidWindowSeconds,
    "Match window",
    RAID_WINDOW_MIN_SECONDS,
    RAID_WINDOW_MAX_SECONDS,
    RAID_WINDOW_DEFAULT_SECONDS,
  );
  if (!window.ok) return window;

  return {
    ok: true,
    trigger: {
      type: "raid_direction",
      raidMatch: "side",
      raidSide: side,
      raidOuterAlarmId: outer,
      raidInnerAlarmId: inner,
      raidWindowSeconds: window.value,
      raidCooldownSeconds: cooldown.value,
    },
  };
}

/**
 * Actions that cannot be guaranteed to stay on the source server. `toggle_switch` (and a group
 * toggle without an explicit value) first reads live state through an unbound Rust+ request, so a
 * raid rule may only use actions whose send is bound to the source server.
 */
export function raidUnsafeActionReason(action: AutomationAction): string | null {
  if (action.type === "toggle_switch") {
    return "toggle_switch reads live state and cannot be bound to the raid's server; use set_switch";
  }
  if (action.type === "toggle_switch_group" && typeof action.switchValue !== "boolean") {
    return "A switch group action on a raid rule needs an explicit on/off value";
  }
  return null;
}

/**
 * Boolean that was actually present on the object. Decoded protobuf (proto2) messages answer an
 * absent optional field with an inherited default (`false`), which must never count as a sample.
 */
export function ownBoolean(obj: unknown, key: string): boolean | null {
  if (obj == null || typeof obj !== "object") return null;
  if (!Object.prototype.hasOwnProperty.call(obj, key)) return null;
  const value = (obj as Record<string, unknown>)[key];
  return typeof value === "boolean" ? value : null;
}

/** Explicit `value` of an AppEntityPayload (an `entityChanged` payload). */
export function explicitPayloadValue(payload: unknown): boolean | null {
  return ownBoolean(payload, "value");
}

/** Explicit `payload.value` of an AppEntityInfo (a `getEntityInfo` / subscription response). */
export function explicitEntityInfoValue(info: unknown): boolean | null {
  if (info == null || typeof info !== "object") return null;
  if (!Object.prototype.hasOwnProperty.call(info, "payload")) return null;
  return explicitPayloadValue((info as { payload?: unknown }).payload);
}

/**
 * Explicit boolean of an entity's current state, from either shape the manager can return: a
 * `getEntityInfo` answer (`{ payload: { value } }`) or a cached `entityChanged` push, which is the
 * bare `AppEntityPayload` (`{ value }`). If an own `payload` is present it alone decides; an
 * absent own value is unknown, never the protobuf default `false`.
 */
export function explicitEntityStateValue(info: unknown): boolean | null {
  if (info == null || typeof info !== "object") return null;
  if (Object.prototype.hasOwnProperty.call(info, "payload")) {
    return explicitPayloadValue((info as { payload?: unknown }).payload);
  }
  return ownBoolean(info, "value");
}

export interface RaidRuleView {
  id: string;
  enabled: boolean;
  trigger: AutomationTrigger;
}

export interface RaidRuleAnalysis {
  /** Enabled, valid, conflict-free side rules. */
  sides: Array<{ ruleId: string; trigger: RaidSideTrigger }>;
  /** Enabled, valid `multiple` rules. */
  multiples: Array<{ ruleId: string; trigger: RaidMultipleTrigger }>;
  /** Enabled raid rules that are unusable, with the reason. Disabled rules are never reported. */
  errors: Map<string, string>;
}

/**
 * Classify a server's raid rules. Enabled sides may not repeat an alarm (in any role, including
 * across rules) or a label; every rule involved in a repeat is rejected, not just the later one.
 */
export function analyzeRaidRules(rules: RaidRuleView[]): RaidRuleAnalysis {
  const errors = new Map<string, string>();
  const sides: RaidRuleAnalysis["sides"] = [];
  const multiples: RaidRuleAnalysis["multiples"] = [];

  for (const rule of rules) {
    if (!rule.enabled || rule.trigger?.type !== "raid_direction") continue;
    const result = normalizeRaidDirectionTrigger(rule.trigger);
    if (!result.ok) {
      errors.set(rule.id, result.error);
    } else if (result.trigger.raidMatch === "multiple") {
      multiples.push({ ruleId: rule.id, trigger: result.trigger });
    } else {
      sides.push({ ruleId: rule.id, trigger: result.trigger });
    }
  }

  const alarmOwners = new Map<string, Set<string>>();
  const labelOwners = new Map<string, Set<string>>();
  const own = (map: Map<string, Set<string>>, key: string, ruleId: string): void => {
    const set = map.get(key) ?? new Set<string>();
    set.add(ruleId);
    map.set(key, set);
  };
  for (const { ruleId, trigger } of sides) {
    own(alarmOwners, trigger.raidOuterAlarmId, ruleId);
    own(alarmOwners, trigger.raidInnerAlarmId, ruleId);
    own(labelOwners, raidSideLabelKey(trigger.raidSide), ruleId);
  }
  for (const [alarmId, owners] of alarmOwners) {
    if (owners.size > 1) {
      for (const ruleId of owners) {
        errors.set(ruleId, `Alarm ${alarmId} is used by more than one enabled side`);
      }
    }
  }
  for (const [, owners] of labelOwners) {
    if (owners.size > 1) {
      for (const ruleId of owners) {
        if (!errors.has(ruleId)) errors.set(ruleId, "Another enabled side already uses this side name");
      }
    }
  }

  return {
    sides: sides.filter((s) => !errors.has(s.ruleId)),
    multiples,
    errors,
  };
}
