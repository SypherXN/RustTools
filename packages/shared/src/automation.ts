/** IFTTT-style automation rules (#52). */

export type AutomationTriggerType =
  | "smart_alarm"
  | "storage_changed"
  | "tc_upkeep_low"
  | "team_online_change"
  | "team_all_offline_change"
  | "team_presence_change"
  | "time_of_day"
  | "schedule_window"
  | "interval"
  | "raid_direction";

/** Which teammates count for proximity rules. */
export type TeamMemberFilter = "active" | "online" | "not_offline";

/** How to interpret distance to a base point. */
export type TeamProximityCheck =
  | "any_near"
  | "all_near"
  | "none_near"
  | "all_away"
  | "any_away";

export type AutomationConditionType =
  | "switch_is"
  | "team_any_online"
  | "team_all_offline"
  | "upkeep_below_hours"
  | "time_is_day"
  | "time_is_night"
  | "team_near_point"
  | "team_away_from_point";

export type AutomationActionType =
  | "set_switch"
  | "toggle_switch"
  | "toggle_switch_group"
  | "send_team_chat"
  | "send_discord";

export interface AutomationTrigger {
  type: AutomationTriggerType;
  /** Entity DB id for device triggers. */
  entityId?: string;
  /** Hours threshold for tc_upkeep_low. */
  upkeepHours?: number;
  /** day | night for time_of_day. */
  phase?: "day" | "night";
  /** schedule_window — local time 0–23. */
  startHour?: number;
  startMinute?: number;
  endHour?: number;
  endMinute?: number;
  /** schedule_window — window crosses midnight (e.g. 18:00–06:00). */
  overnight?: boolean;
  /** schedule_window — run actions on window enter, exit, or both. */
  scheduleEdge?: "enter" | "exit" | "both";
  /** Interval minutes for interval trigger. */
  intervalMinutes?: number;
  /** team_presence_change — fire when team crosses into this proximity state. */
  memberFilter?: TeamMemberFilter;
  proximityCheck?: TeamProximityCheck;
  baseX?: number;
  baseY?: number;
  /** Circular proximity radius in world meters (overrides server base when set). */
  radiusMeters?: number;
  /** @deprecated Legacy read fallback in 150 m units — UI writes {@link radiusMeters} only. */
  radiusGrid?: number;
  useServerBase?: boolean;
  mapPinId?: string;
  /** raid_direction — one specific side (`side`, default) or several sides at once (`multiple`). */
  raidMatch?: "side" | "multiple";
  /** raid_direction side — operator-chosen label, e.g. "North" (1–40 chars). */
  raidSide?: string;
  /** raid_direction side — outer Smart Alarm DB id (same server). Must trigger first. */
  raidOuterAlarmId?: string;
  /** raid_direction side — inner Smart Alarm DB id (same server). Must trigger after the outer one. */
  raidInnerAlarmId?: string;
  /** raid_direction side — seconds the inner alarm may trail the outer one (integer 1–120, default 20). */
  raidWindowSeconds?: number;
  /** raid_direction — minimum seconds between runs of this rule (integer 0–600, default 60). */
  raidCooldownSeconds?: number;
}

export interface AutomationCondition {
  type: AutomationConditionType;
  entityId?: string;
  switchValue?: boolean;
  upkeepHours?: number;
  memberFilter?: TeamMemberFilter;
  proximityCheck?: TeamProximityCheck;
  baseX?: number;
  baseY?: number;
  radiusMeters?: number;
  /** @deprecated Legacy read fallback — UI writes {@link radiusMeters} only. */
  radiusGrid?: number;
  useServerBase?: boolean;
  mapPinId?: string;
}

export interface AutomationAction {
  type: AutomationActionType;
  entityId?: string;
  groupId?: string;
  switchValue?: boolean;
  message?: string;
  pingEveryone?: boolean;
  pingRoleIds?: string[];
}

export interface AutomationRuleRecord {
  id: string;
  serverId: string;
  name: string;
  enabled: boolean;
  trigger: AutomationTrigger;
  conditions: AutomationCondition[];
  actions: AutomationAction[];
  createdAt: string;
  updatedAt: string;
}

export interface AutomationRuleInput {
  name: string;
  enabled?: boolean;
  trigger: AutomationTrigger;
  conditions?: AutomationCondition[];
  actions: AutomationAction[];
}

/** Default proximity check for condition types. */
export function defaultProximityCheckForCondition(
  type: "team_near_point" | "team_away_from_point",
): TeamProximityCheck {
  return type === "team_near_point" ? "any_near" : "none_near";
}

export function isLocalTimeInScheduleWindow(
  trigger: Pick<
    AutomationTrigger,
    "startHour" | "startMinute" | "endHour" | "endMinute" | "overnight"
  >,
  now = new Date(),
): boolean {
  const startHour = trigger.startHour ?? 0;
  const startMinute = trigger.startMinute ?? 0;
  const endHour = trigger.endHour ?? 0;
  const endMinute = trigger.endMinute ?? 0;
  const cur = now.getHours() * 60 + now.getMinutes();
  const start = startHour * 60 + startMinute;
  const end = endHour * 60 + endMinute;
  const overnight = trigger.overnight === true || end <= start;
  if (overnight) return cur >= start || cur < end;
  return cur >= start && cur < end;
}

/** Preset: no active (online, not AFK) teammates near base. */
export function activeAllAwayFromBaseCondition(
  overrides: Partial<AutomationCondition> = {},
): AutomationCondition {
  return {
    type: "team_away_from_point",
    memberFilter: "active",
    proximityCheck: "none_near",
    useServerBase: true,
    radiusMeters: 150,
    ...overrides,
  };
}

/** Preset: at least one active teammate near base. */
export function activeAnyNearBaseCondition(
  overrides: Partial<AutomationCondition> = {},
): AutomationCondition {
  return {
    type: "team_near_point",
    memberFilter: "active",
    proximityCheck: "any_near",
    useServerBase: true,
    radiusMeters: 150,
    ...overrides,
  };
}

export interface AutomationRuleTemplateRecord {
  id: string;
  serverId: string;
  name: string;
  trigger: AutomationTrigger;
  conditions: AutomationCondition[];
  actions: AutomationAction[];
  createdAt: string;
  updatedAt: string;
}

export interface AutomationRuleTemplateInput {
  name: string;
  trigger: AutomationTrigger;
  conditions?: AutomationCondition[];
  actions: AutomationAction[];
}
