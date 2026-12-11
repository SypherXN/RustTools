import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type {
  AutomationAction,
  AutomationBaseSettings,
  AutomationCondition,
  AutomationRuleRecord,
  AutomationRuleTemplateRecord,
  AutomationTrigger,
  SwitchAutoMode,
  TeamMemberFilter,
  TeamProximityCheck,
} from "@rusttools/shared";
import {
  activeAllAwayFromBaseCondition,
  formatProximityRadiusMeters,
  normalizeRaidDirectionTrigger,
  proximityRadiusPatch,
  RAID_CLASSIFICATION_MS,
  RAID_COOLDOWN_DEFAULT_SECONDS,
  RAID_COOLDOWN_MAX_SECONDS,
  RAID_COOLDOWN_MIN_SECONDS,
  RAID_SIDE_MAX_LENGTH,
  RAID_WINDOW_DEFAULT_SECONDS,
  RAID_WINDOW_MAX_SECONDS,
  RAID_WINDOW_MIN_SECONDS,
  raidUnsafeActionReason,
  resolveProximityRadiusMeters,
} from "@rusttools/shared";
import { apiFetch } from "../lib/api";
import { useWebSocket } from "../hooks/WebSocketProvider";
import { useRustPlusStatus } from "../hooks/useRustPlusStatus";
import { invalidateApiCache } from "../lib/api-cache";
import { DeviceMemberPicker } from "../components/DeviceMemberPicker";
import { DiscordRolePicker } from "../components/DiscordRolePicker";
import { useCan } from "../hooks/usePermissions";

import { useActiveServer } from "../hooks/useActiveServer";

const LIVE_CAMERAS_ENABLED = import.meta.env.VITE_LIVE_CAMERAS !== "false";

interface Device {
  id: string;
  name: string;
  displayName: string | null;
  entityType: string;
}

interface SwitchGroup {
  id: string;
  name: string;
  displayName: string | null;
  chatCommand: string | null;
  memberEntityIds: string[];
}

interface LibraryGroup {
  id: string;
  name: string;
  parentId: string | null;
  memberEntityIds: string[];
  childGroupIds: string[];
}

interface MapPinOption {
  id: string;
  label: string;
  x: number;
  y: number;
}

function LibraryFolderCard({
  group,
  allGroups,
  devices,
  canAdmin,
  onMembersChange,
}: {
  group: LibraryGroup;
  allGroups: LibraryGroup[];
  devices: Device[];
  canAdmin: boolean;
  onMembersChange: (groupId: string, memberEntityIds: string[]) => Promise<void>;
}) {
  const children = allGroups.filter((g) => g.parentId === group.id);

  return (
    <li className="card device-card library-folder-card">
      <div className="library-folder-header">
        <strong>{group.name}</strong>
        <span className="badge">{group.memberEntityIds.length}</span>
      </div>
      <DeviceMemberPicker
        devices={devices}
        memberEntityIds={group.memberEntityIds}
        onMembersChange={(ids) => onMembersChange(group.id, ids)}
        readOnly={!canAdmin}
        addLabel="Add to folder…"
        emptyLabel="Folder is empty — add devices to organize them for your team."
      />
      {children.length > 0 && (
        <ul className="device-library-tree">
          {children.map((child) => (
            <LibraryFolderCard
              key={child.id}
              group={child}
              allGroups={allGroups}
              devices={devices}
              canAdmin={canAdmin}
              onMembersChange={onMembersChange}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

const TRIGGER_LABELS: Record<AutomationTrigger["type"], string> = {
  smart_alarm: "Smart alarm triggered",
  storage_changed: "Storage monitor changed",
  tc_upkeep_low: "TC upkeep low",
  team_online_change: "Teammate came online",
  team_all_offline_change: "Whole team went offline",
  team_presence_change: "Team base presence changes",
  raid_direction: "Raid direction detected",
  time_of_day: "Time of day",
  schedule_window: "Schedule window",
  interval: "On a schedule",
};

const MEMBER_FILTER_LABELS: Record<TeamMemberFilter, string> = {
  active: "Active (online, not AFK, has position)",
  online: "Online (includes AFK)",
  not_offline: "Anyone not offline",
};

const PROXIMITY_LABELS: Record<TeamProximityCheck, string> = {
  any_near: "Any matching member near base",
  all_near: "All matching members near base",
  none_near: "No matching members near base",
  all_away: "All matching members away from base",
  any_away: "Any matching member away from base",
};

const CONDITION_LABELS: Record<AutomationCondition["type"], string> = {
  switch_is: "Switch is on/off",
  team_any_online: "Any teammate online",
  team_all_offline: "All teammates offline",
  upkeep_below_hours: "TC upkeep below hours",
  time_is_day: "It is day",
  time_is_night: "It is night",
  team_near_point: "Team near point",
  team_away_from_point: "Team away from point",
};

const ACTION_LABELS: Record<AutomationAction["type"], string> = {
  set_switch: "Set switch on/off",
  toggle_switch: "Toggle switch",
  toggle_switch_group: "Toggle switch group",
  send_team_chat: "Send team chat",
  send_discord: "Send Discord message",
};

const AUTO_MODES: Array<{ value: SwitchAutoMode; label: string }> = [
  { value: "auto-day-night", label: "On at night" },
  { value: "auto-night-day", label: "On at day" },
  { value: "auto-on", label: "Always on" },
  { value: "auto-off", label: "Always off" },
  { value: "any-online", label: "On when any teammate online" },
  { value: "proximity", label: "On when teammate nearby" },
];

const RAID_WINDOW_DEFAULT = RAID_WINDOW_DEFAULT_SECONDS;
const RAID_COOLDOWN_DEFAULT = RAID_COOLDOWN_DEFAULT_SECONDS;

function deviceLabel(device: Device): string {
  return device.displayName ?? device.name;
}

/** Returns what is still missing before a raid-direction trigger can be saved, or null when it is complete. */
function raidTriggerIssue(trigger: AutomationTrigger): string | null {
  if (trigger.type !== "raid_direction") return null;
  const result = normalizeRaidDirectionTrigger(trigger);
  return result.ok ? null : result.error;
}

/** First action a raid rule cannot safely run, or null. Only applies to raid triggers. */
function raidActionIssue(trigger: AutomationTrigger, actions: AutomationAction[]): string | null {
  if (trigger.type !== "raid_direction") return null;
  for (const action of actions) {
    const reason = raidUnsafeActionReason(action);
    if (reason) return reason;
  }
  return null;
}

function triggerSummary(trigger: AutomationTrigger): string {
  if (trigger.type === "raid_direction") {
    if (trigger.raidMatch === "multiple") return "Raid from multiple sides";
    const side = (trigger.raidSide ?? "").trim();
    return side ? `Raid from ${side} side` : TRIGGER_LABELS.raid_direction;
  }
  return TRIGGER_LABELS[trigger.type];
}

function clampInteger(raw: string, min: number, max: number): number | undefined {
  if (raw.trim() === "") return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) return undefined;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function defaultTrigger(type: AutomationTrigger["type"]): AutomationTrigger {
  switch (type) {
    case "interval":
      return { type, intervalMinutes: 60 };
    case "time_of_day":
      return { type, phase: "night" };
    case "schedule_window":
      return {
        type,
        startHour: 18,
        startMinute: 0,
        endHour: 6,
        endMinute: 0,
        overnight: true,
        scheduleEdge: "enter",
      };
    case "tc_upkeep_low":
      return { type, upkeepHours: 24 };
    case "raid_direction":
      return {
        type,
        raidMatch: "side",
        raidSide: "",
        raidWindowSeconds: RAID_WINDOW_DEFAULT,
        raidCooldownSeconds: RAID_COOLDOWN_DEFAULT,
      };
    case "team_presence_change":
      return {
        type,
        memberFilter: "active",
        proximityCheck: "none_near",
        useServerBase: true,
        radiusMeters: 150,
      };
    default:
      return { type };
  }
}

function defaultCondition(type: AutomationCondition["type"]): AutomationCondition {
  switch (type) {
    case "team_away_from_point":
      return activeAllAwayFromBaseCondition();
    case "team_near_point":
      return {
        type,
        memberFilter: "active",
        proximityCheck: "any_near",
        useServerBase: true,
        radiusMeters: 150,
      };
    case "switch_is":
      return { type, switchValue: true };
    case "upkeep_below_hours":
      return { type, upkeepHours: 24 };
    default:
      return { type };
  }
}

function defaultAction(type: AutomationAction["type"]): AutomationAction {
  switch (type) {
    case "send_team_chat":
      return { type, message: "Automation fired" };
    case "send_discord":
      return { type, message: "Automation fired" };
    case "set_switch":
      return { type, switchValue: true };
    case "toggle_switch":
      return { type };
    case "toggle_switch_group":
      return { type, switchValue: true };
    default:
      return { type: "send_team_chat", message: "Automation fired" };
  }
}

function summarizeRuleParts(
  trigger: AutomationTrigger,
  conditions: AutomationCondition[],
  actions: AutomationAction[],
): string {
  const actionText =
    actions.length > 0 ? actions.map((a) => ACTION_LABELS[a.type]).join(", ") : "No action";
  const condText = conditions.length > 0 ? ` · ${conditions.length} condition(s)` : "";
  return `${triggerSummary(trigger)}${condText} → ${actionText}`;
}

function summarizeRule(rule: AutomationRuleRecord): string {
  return summarizeRuleParts(rule.trigger, rule.conditions, rule.actions);
}

function ActionFields({
  action,
  onChange,
  switches,
  groups,
  raid = false,
}: {
  action: AutomationAction;
  onChange: (next: AutomationAction) => void;
  switches: Device[];
  groups: SwitchGroup[];
  /** Raid rules cannot toggle from live state; they need an explicit on/off. */
  raid?: boolean;
}) {
  const raidReason = raid ? raidUnsafeActionReason(action) : null;
  return (
    <>
      <label>
        Action type
        <select
          value={action.type}
          onChange={(e) => onChange(defaultAction(e.target.value as AutomationAction["type"]))}
        >
          {(Object.keys(ACTION_LABELS) as AutomationAction["type"][])
            // Raid rules can't use Toggle switch; keep it listed only while an existing action still uses it.
            .filter((type) => !(raid && type === "toggle_switch" && action.type !== "toggle_switch"))
            .map((type) => (
              <option key={type} value={type}>
                {ACTION_LABELS[type]}
              </option>
            ))}
        </select>
      </label>

      {raidReason && (
        <div className="alert alert-error" role="alert">
          <p>{raidReason}.</p>
          {action.type === "toggle_switch" && (
            <div className="btn-row">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => onChange({ type: "set_switch", entityId: action.entityId, switchValue: true })}
              >
                Use Set switch: On
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => onChange({ type: "set_switch", entityId: action.entityId, switchValue: false })}
              >
                Use Set switch: Off
              </button>
            </div>
          )}
        </div>
      )}

      {(action.type === "set_switch" || action.type === "toggle_switch") && (
        <label>
          Switch
          <select
            value={action.entityId ?? ""}
            onChange={(e) => onChange({ ...action, entityId: e.target.value || undefined })}
          >
            <option value="">Select switch…</option>
            {switches.map((sw) => (
              <option key={sw.id} value={sw.id}>
                {deviceLabel(sw)}
              </option>
            ))}
          </select>
        </label>
      )}

      {action.type === "set_switch" && (
        <label>
          State
          <select
            value={action.switchValue === false ? "off" : "on"}
            onChange={(e) => onChange({ ...action, switchValue: e.target.value === "on" })}
          >
            <option value="on">On</option>
            <option value="off">Off</option>
          </select>
        </label>
      )}

      {action.type === "toggle_switch_group" && (
        <>
          <label>
            Switch group
            <select
              value={action.groupId ?? ""}
              onChange={(e) => onChange({ ...action, groupId: e.target.value || undefined })}
            >
              <option value="">Select group…</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.displayName ?? g.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Set switches
            <select
              value={
                action.switchValue === false
                  ? "off"
                  : action.switchValue === true
                    ? "on"
                    : raid
                      ? "unset"
                      : "toggle"
              }
              onChange={(e) => {
                const mode = e.target.value;
                onChange({
                  ...action,
                  switchValue: mode === "toggle" || mode === "unset" ? undefined : mode === "on",
                });
              }}
            >
              {raid ? (
                action.switchValue === undefined && (
                  <option value="unset" disabled>
                    Choose On or Off…
                  </option>
                )
              ) : (
                <option value="toggle">Toggle each switch</option>
              )}
              <option value="on">On</option>
              <option value="off">Off</option>
            </select>
          </label>
        </>
      )}

      {(action.type === "send_team_chat" || action.type === "send_discord") && (
        <>
          <label>
            Message
            <input
              value={action.message ?? ""}
              onChange={(e) => onChange({ ...action, message: e.target.value })}
              placeholder="Message to send"
            />
          </label>
          {action.type === "send_discord" && (
            <>
              <label className="automation-checkbox">
                <input
                  type="checkbox"
                  checked={action.pingEveryone === true}
                  onChange={(e) => onChange({ ...action, pingEveryone: e.target.checked })}
                />
                Ping @everyone
              </label>
              <DiscordRolePicker
                selectedIds={action.pingRoleIds ?? []}
                onChange={(pingRoleIds) => onChange({ ...action, pingRoleIds })}
                label="Ping roles"
                hint="Optional role mentions for this automation action."
              />
            </>
          )}
        </>
      )}
    </>
  );
}

function RaidAlarmSelect({
  label,
  value,
  otherValue,
  alarms,
  onChange,
}: {
  label: string;
  value?: string;
  otherValue?: string;
  alarms: Device[];
  onChange: (next: string | undefined) => void;
}) {
  const missing = Boolean(value) && !alarms.some((a) => a.id === value);
  return (
    <label>
      {label}
      <select value={value ?? ""} onChange={(e) => onChange(e.target.value || undefined)}>
        <option value="">Select alarm…</option>
        {missing && <option value={value}>Unavailable alarm (not on this server)</option>}
        {alarms.map((alarm) => (
          <option key={alarm.id} value={alarm.id} disabled={alarm.id === otherValue}>
            {deviceLabel(alarm)}
          </option>
        ))}
      </select>
    </label>
  );
}

function RaidDirectionFields({
  trigger,
  alarms,
  onChange,
}: {
  trigger: AutomationTrigger;
  alarms: Device[];
  onChange: (next: AutomationTrigger) => void;
}) {
  const match = trigger.raidMatch === "multiple" ? "multiple" : "side";
  const issue = raidTriggerIssue(trigger);

  return (
    <>
      <label>
        Respond when the raid comes from
        <select
          value={match}
          onChange={(e) =>
            onChange(
              e.target.value === "multiple"
                ? {
                    type: "raid_direction",
                    raidMatch: "multiple",
                    raidCooldownSeconds: trigger.raidCooldownSeconds ?? RAID_COOLDOWN_DEFAULT,
                  }
                : {
                    ...defaultTrigger("raid_direction"),
                    raidCooldownSeconds: trigger.raidCooldownSeconds ?? RAID_COOLDOWN_DEFAULT,
                  },
            )
          }
        >
          <option value="side">One specific side</option>
          <option value="multiple">More than one side</option>
        </select>
      </label>

      {match === "side" && (
        <>
          <label>
            Side name
            <input
              value={trigger.raidSide ?? ""}
              maxLength={RAID_SIDE_MAX_LENGTH}
              placeholder="e.g. North"
              onChange={(e) => onChange({ ...trigger, raidSide: e.target.value })}
            />
          </label>
          <RaidAlarmSelect
            label="Outer alarm"
            value={trigger.raidOuterAlarmId}
            otherValue={trigger.raidInnerAlarmId}
            alarms={alarms}
            onChange={(raidOuterAlarmId) => onChange({ ...trigger, raidOuterAlarmId })}
          />
          <RaidAlarmSelect
            label="Inner alarm"
            value={trigger.raidInnerAlarmId}
            otherValue={trigger.raidOuterAlarmId}
            alarms={alarms}
            onChange={(raidInnerAlarmId) => onChange({ ...trigger, raidInnerAlarmId })}
          />
          {alarms.length === 0 && (
            <p className="muted device-card-hint">
              No Smart Alarms are paired on this server yet. Pair two alarms for this side, then pick them here.
            </p>
          )}
          <label>
            Match window (seconds)
            <input
              type="number"
              min={RAID_WINDOW_MIN_SECONDS}
              max={RAID_WINDOW_MAX_SECONDS}
              step={1}
              value={trigger.raidWindowSeconds ?? ""}
              placeholder={String(RAID_WINDOW_DEFAULT)}
              onChange={(e) =>
                onChange({
                  ...trigger,
                  raidWindowSeconds: clampInteger(e.target.value, RAID_WINDOW_MIN_SECONDS, RAID_WINDOW_MAX_SECONDS),
                })
              }
            />
            <span className="muted device-card-hint">
              The outer alarm must go off (OFF→ON) first. The inner alarm must then go off (OFF→ON) within this
              many seconds. {RAID_WINDOW_MIN_SECONDS}–{RAID_WINDOW_MAX_SECONDS}, default {RAID_WINDOW_DEFAULT}.
            </span>
          </label>
        </>
      )}

      <label>
        Cooldown (seconds)
        <input
          type="number"
          min={RAID_COOLDOWN_MIN_SECONDS}
          max={RAID_COOLDOWN_MAX_SECONDS}
          step={1}
          value={trigger.raidCooldownSeconds ?? ""}
          placeholder={String(RAID_COOLDOWN_DEFAULT)}
          onChange={(e) =>
            onChange({
              ...trigger,
              raidCooldownSeconds: clampInteger(e.target.value, RAID_COOLDOWN_MIN_SECONDS, RAID_COOLDOWN_MAX_SECONDS),
            })
          }
        />
        <span className="muted device-card-hint">
          Minimum time before this rule can run again. {RAID_COOLDOWN_MIN_SECONDS}–{RAID_COOLDOWN_MAX_SECONDS},
          default {RAID_COOLDOWN_DEFAULT}.
        </span>
      </label>

      <p className="muted device-card-hint">
        {match === "side"
          ? `When alarms on more than one side go off close together, the server waits a fixed ${RAID_CLASSIFICATION_MS / 1000} seconds before deciding, so it can tell whether the raid is single-sided or not. `
          : `When alarms on more than one side go off close together, the server waits a fixed ${RAID_CLASSIFICATION_MS / 1000} seconds before deciding. If it finds several sides, only rules set to “More than one side” run; side-specific rules stay quiet. `}
        Only one defended base is supported per server, and each alarm can belong to only one enabled side.
      </p>
      <p className="muted device-card-hint">
        Experimental: this relies on how Rust+ reports Smart Alarm changes, which has not been verified on a live
        server yet. Test it before relying on it for defense.
      </p>
      {issue && <p className="muted device-card-hint">Before saving: {issue}.</p>}
    </>
  );
}

function ProximityFields({
  memberFilter,
  proximityCheck,
  radiusMeters,
  defaultRadiusMeters,
  useServerBase,
  mapPinId,
  pins,
  onChange,
}: {
  memberFilter: TeamMemberFilter;
  proximityCheck: TeamProximityCheck;
  radiusMeters?: number;
  defaultRadiusMeters: number;
  useServerBase: boolean;
  mapPinId?: string;
  pins: MapPinOption[];
  onChange: (patch: {
    memberFilter?: TeamMemberFilter;
    proximityCheck?: TeamProximityCheck;
    radiusMeters?: number;
    useServerBase?: boolean;
    mapPinId?: string;
  }) => void;
}) {
  const displayedMeters = radiusMeters ?? defaultRadiusMeters;

  return (
    <>
      <label>
        Teammates to count
        <select
          value={memberFilter}
          onChange={(e) => onChange({ memberFilter: e.target.value as TeamMemberFilter })}
        >
          {(Object.keys(MEMBER_FILTER_LABELS) as TeamMemberFilter[]).map((key) => (
            <option key={key} value={key}>
              {MEMBER_FILTER_LABELS[key]}
            </option>
          ))}
        </select>
      </label>
      <label>
        Proximity
        <select
          value={proximityCheck}
          onChange={(e) => onChange({ proximityCheck: e.target.value as TeamProximityCheck })}
        >
          {(Object.keys(PROXIMITY_LABELS) as TeamProximityCheck[]).map((key) => (
            <option key={key} value={key}>
              {PROXIMITY_LABELS[key]}
            </option>
          ))}
        </select>
      </label>
      <label>
        Radius (m)
        <input
          type="number"
          min={0}
          max={10000}
          step={1}
          value={displayedMeters}
          onChange={(e) => {
            const meters = Math.max(0, Number(e.target.value) || 0);
            onChange(proximityRadiusPatch(meters));
          }}
        />
        <span className="muted device-card-hint">
          Circular distance ({formatProximityRadiusMeters(displayedMeters)}).
          {useServerBase && radiusMeters == null
            ? " Using server base default until you change this."
            : null}
        </span>
      </label>
      <label>
        Base location
        <select
          value={mapPinId ?? (useServerBase ? "__server_base__" : "")}
          onChange={(e) => {
            const value = e.target.value;
            if (value === "__server_base__") {
              onChange({ useServerBase: true, mapPinId: undefined });
            } else if (!value) {
              onChange({ useServerBase: false, mapPinId: undefined });
            } else {
              onChange({ useServerBase: false, mapPinId: value });
            }
          }}
        >
          <option value="__server_base__">Server base (configured below)</option>
          {pins.map((pin) => (
            <option key={pin.id} value={pin.id}>
              Map pin: {pin.label} ({Math.round(pin.x)}, {Math.round(pin.y)})
            </option>
          ))}
        </select>
      </label>
    </>
  );
}

function AutomationRuleEditor({
  rule,
  draft,
  devices,
  groups,
  pins,
  serverBaseRadiusMeters,
  onSave,
  onDelete,
  onCancel,
  onSaveAsTemplate,
  isCreate = false,
}: {
  rule?: AutomationRuleRecord;
  draft?: {
    name?: string;
    enabled?: boolean;
    trigger?: AutomationTrigger;
    conditions?: AutomationCondition[];
    actions?: AutomationAction[];
  };
  devices: Device[];
  groups: SwitchGroup[];
  pins: MapPinOption[];
  serverBaseRadiusMeters: number;
  onSave: (patch: {
    name: string;
    enabled: boolean;
    trigger: AutomationTrigger;
    conditions: AutomationCondition[];
    actions: AutomationAction[];
  }) => Promise<void>;
  onDelete?: () => Promise<void>;
  onCancel?: () => void;
  onSaveAsTemplate?: (data: {
    name: string;
    trigger: AutomationTrigger;
    conditions: AutomationCondition[];
    actions: AutomationAction[];
  }) => Promise<void>;
  isCreate?: boolean;
}) {
  const [name, setName] = useState(draft?.name ?? rule?.name ?? "New rule");
  const [enabled, setEnabled] = useState(draft?.enabled ?? rule?.enabled ?? true);
  const [trigger, setTrigger] = useState<AutomationTrigger>(
    draft?.trigger ?? rule?.trigger ?? defaultTrigger("interval"),
  );
  const [conditions, setConditions] = useState<AutomationCondition[]>(
    draft?.conditions ?? rule?.conditions ?? [],
  );
  const [actions, setActions] = useState<AutomationAction[]>(
    draft?.actions ?? rule?.actions ?? [defaultAction("send_team_chat")],
  );
  const [saving, setSaving] = useState(false);
  const [showTemplateSave, setShowTemplateSave] = useState(false);
  const [templateName, setTemplateName] = useState("");

  const switches = devices.filter((d) => d.entityType === "smart_switch");
  const alarms = devices.filter((d) => d.entityType === "smart_alarm");
  const storage = devices.filter((d) => d.entityType === "storage_monitor");
  const raidIssue = raidTriggerIssue(trigger);
  const raidActionProblem = raidActionIssue(trigger, actions);
  const saveBlocked = raidIssue !== null || raidActionProblem !== null;
  const [saveError, setSaveError] = useState<string | null>(null);

  // Send the same canonical raid trigger the API will store (trimmed side, defaults filled in).
  const raidResult = trigger.type === "raid_direction" ? normalizeRaidDirectionTrigger(trigger) : null;
  const trimmedTrigger: AutomationTrigger = raidResult?.ok ? raidResult.trigger : trigger;

  const run = async (task: () => Promise<void>, fallback: string) => {
    setSaveError(null);
    try {
      await task();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : fallback);
    }
  };

  const save = async () => {
    if (saveBlocked) return;
    setSaving(true);
    try {
      await onSave({
        name: name.trim() || "Untitled rule",
        enabled,
        trigger: trimmedTrigger,
        conditions,
        actions: actions.length > 0 ? actions : [defaultAction("send_team_chat")],
      });
    } finally {
      setSaving(false);
    }
  };

  const saveTemplate = async () => {
    if (!onSaveAsTemplate || !templateName.trim()) return;
    setSaving(true);
    try {
      await onSaveAsTemplate({
        name: templateName.trim(),
        trigger: trimmedTrigger,
        conditions,
        actions: actions.length > 0 ? actions : [defaultAction("send_team_chat")],
      });
      setShowTemplateSave(false);
      setTemplateName("");
    } finally {
      setSaving(false);
    }
  };

  return (
    <li className={`card device-card automation-rule-card${isCreate ? " automation-rule-card-create" : ""}`}>
      {isCreate && <h3 className="automation-rule-create-title">New rule</h3>}

      <label>
        Rule name
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>

      <label className="automation-checkbox">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        Enabled
      </label>

      <label>
        When (trigger)
        <select
          value={trigger.type}
          onChange={(e) => setTrigger(defaultTrigger(e.target.value as AutomationTrigger["type"]))}
        >
          {(Object.keys(TRIGGER_LABELS) as AutomationTrigger["type"][]).map((type) => (
            <option key={type} value={type}>
              {TRIGGER_LABELS[type]}
            </option>
          ))}
        </select>
      </label>

      {trigger.type === "interval" && (
        <label>
          Every (minutes)
          <input
            type="number"
            min={1}
            value={trigger.intervalMinutes ?? 60}
            onChange={(e) =>
              setTrigger({ ...trigger, intervalMinutes: Math.max(1, Number(e.target.value) || 60) })
            }
          />
        </label>
      )}

      {trigger.type === "time_of_day" && (
        <label>
          Phase
          <select
            value={trigger.phase ?? "night"}
            onChange={(e) => setTrigger({ ...trigger, phase: e.target.value as "day" | "night" })}
          >
            <option value="day">Day</option>
            <option value="night">Night</option>
          </select>
        </label>
      )}

      {trigger.type === "schedule_window" && (
        <>
          <label>
            Start (local time)
            <div className="inline-time-row">
              <input
                type="number"
                min={0}
                max={23}
                value={trigger.startHour ?? 18}
                onChange={(e) =>
                  setTrigger({ ...trigger, startHour: Math.min(23, Math.max(0, Number(e.target.value) || 0)) })
                }
              />
              <span>:</span>
              <input
                type="number"
                min={0}
                max={59}
                value={trigger.startMinute ?? 0}
                onChange={(e) =>
                  setTrigger({
                    ...trigger,
                    startMinute: Math.min(59, Math.max(0, Number(e.target.value) || 0)),
                  })
                }
              />
            </div>
          </label>
          <label>
            End (local time)
            <div className="inline-time-row">
              <input
                type="number"
                min={0}
                max={23}
                value={trigger.endHour ?? 6}
                onChange={(e) =>
                  setTrigger({ ...trigger, endHour: Math.min(23, Math.max(0, Number(e.target.value) || 0)) })
                }
              />
              <span>:</span>
              <input
                type="number"
                min={0}
                max={59}
                value={trigger.endMinute ?? 0}
                onChange={(e) =>
                  setTrigger({
                    ...trigger,
                    endMinute: Math.min(59, Math.max(0, Number(e.target.value) || 0)),
                  })
                }
              />
            </div>
          </label>
          <label className="automation-checkbox">
            <input
              type="checkbox"
              checked={trigger.overnight ?? false}
              onChange={(e) => setTrigger({ ...trigger, overnight: e.target.checked })}
            />
            <span>Window crosses midnight (e.g. 18:00–06:00)</span>
          </label>
          <label className="automation-field-compact">
            Fire when
            <select
              value={trigger.scheduleEdge ?? "enter"}
              onChange={(e) =>
                setTrigger({
                  ...trigger,
                  scheduleEdge: e.target.value as "enter" | "exit" | "both",
                })
              }
            >
              <option value="enter">Window starts</option>
              <option value="exit">Window ends</option>
              <option value="both">Window starts or ends</option>
            </select>
          </label>
        </>
      )}

      {trigger.type === "tc_upkeep_low" && (
        <label>
          Upkeep below (hours)
          <input
            type="number"
            min={1}
            value={trigger.upkeepHours ?? 24}
            onChange={(e) =>
              setTrigger({ ...trigger, upkeepHours: Math.max(1, Number(e.target.value) || 24) })
            }
          />
        </label>
      )}

      {(trigger.type === "smart_alarm" || trigger.type === "storage_changed") && (
        <label>
          Device (optional — leave blank for any)
          <select
            value={trigger.entityId ?? ""}
            onChange={(e) => setTrigger({ ...trigger, entityId: e.target.value || undefined })}
          >
            <option value="">Any {trigger.type === "smart_alarm" ? "alarm" : "storage monitor"}</option>
            {(trigger.type === "smart_alarm" ? alarms : storage).map((d) => (
              <option key={d.id} value={d.id}>
                {deviceLabel(d)}
              </option>
            ))}
          </select>
        </label>
      )}

      {trigger.type === "raid_direction" && (
        <RaidDirectionFields trigger={trigger} alarms={alarms} onChange={setTrigger} />
      )}

      {trigger.type === "team_presence_change" && (
        <ProximityFields
          memberFilter={trigger.memberFilter ?? "active"}
          proximityCheck={trigger.proximityCheck ?? "none_near"}
          radiusMeters={trigger.radiusMeters}
          defaultRadiusMeters={serverBaseRadiusMeters}
          useServerBase={trigger.useServerBase !== false}
          mapPinId={trigger.mapPinId}
          pins={pins}
          onChange={(patch) => setTrigger({ ...trigger, ...patch })}
        />
      )}

      <fieldset className="automation-conditions">
        <legend>And only if (optional conditions)</legend>
        {conditions.length === 0 && (
          <p className="muted device-card-hint">No extra conditions — the trigger alone controls when this runs.</p>
        )}
        {conditions.map((condition, index) => (
          <div key={index} className="automation-condition-block">
            <label>
              Condition
              <select
                value={condition.type}
                onChange={(e) => {
                  const next = [...conditions];
                  next[index] = defaultCondition(e.target.value as AutomationCondition["type"]);
                  setConditions(next);
                }}
              >
                {(Object.keys(CONDITION_LABELS) as AutomationCondition["type"][]).map((type) => (
                  <option key={type} value={type}>
                    {CONDITION_LABELS[type]}
                  </option>
                ))}
              </select>
            </label>
            {condition.type === "switch_is" && (
              <>
                <label>
                  Switch
                  <select
                    value={condition.entityId ?? ""}
                    onChange={(e) => {
                      const next = [...conditions];
                      next[index] = { ...condition, entityId: e.target.value || undefined };
                      setConditions(next);
                    }}
                  >
                    <option value="">Select switch…</option>
                    {switches.map((sw) => (
                      <option key={sw.id} value={sw.id}>
                        {deviceLabel(sw)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  State
                  <select
                    value={condition.switchValue === false ? "off" : "on"}
                    onChange={(e) => {
                      const next = [...conditions];
                      next[index] = { ...condition, switchValue: e.target.value === "on" };
                      setConditions(next);
                    }}
                  >
                    <option value="on">On</option>
                    <option value="off">Off</option>
                  </select>
                </label>
              </>
            )}
            {condition.type === "upkeep_below_hours" && (
              <>
                <label>
                  Storage monitor (TC)
                  <select
                    value={condition.entityId ?? ""}
                    onChange={(e) => {
                      const next = [...conditions];
                      next[index] = { ...condition, entityId: e.target.value || undefined };
                      setConditions(next);
                    }}
                  >
                      <option value="">Select monitor…</option>
                      {storage.map((d) => (
                        <option key={d.id} value={d.id}>
                          {deviceLabel(d)}
                        </option>
                      ))}
                    </select>
                </label>
                <label>
                  Below (hours)
                  <input
                    type="number"
                    min={1}
                    value={condition.upkeepHours ?? 24}
                    onChange={(e) => {
                      const next = [...conditions];
                      next[index] = {
                        ...condition,
                        upkeepHours: Math.max(1, Number(e.target.value) || 24),
                      };
                      setConditions(next);
                    }}
                  />
                </label>
              </>
            )}
            {(condition.type === "team_near_point" || condition.type === "team_away_from_point") && (
              <ProximityFields
                memberFilter={condition.memberFilter ?? "active"}
                proximityCheck={
                  condition.proximityCheck ??
                  (condition.type === "team_near_point" ? "any_near" : "none_near")
                }
                radiusMeters={condition.radiusMeters}
                defaultRadiusMeters={serverBaseRadiusMeters}
                useServerBase={condition.useServerBase !== false}
                mapPinId={condition.mapPinId}
                pins={pins}
                onChange={(patch) => {
                  const next = [...conditions];
                  next[index] = { ...condition, ...patch };
                  setConditions(next);
                }}
              />
            )}
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setConditions(conditions.filter((_, i) => i !== index))}
            >
              Remove condition
            </button>
          </div>
        ))}
        <button
          type="button"
          className="btn-secondary"
          onClick={() => setConditions([...conditions, defaultCondition("time_is_day")])}
        >
          Add condition
        </button>
      </fieldset>

      <fieldset className="automation-actions">
        <legend>Then (actions)</legend>
        {actions.map((action, index) => (
          <div key={index} className="automation-action-block">
            <ActionFields
              action={action}
              switches={switches}
              groups={groups}
              raid={trigger.type === "raid_direction"}
              onChange={(next) => {
                const updated = [...actions];
                updated[index] = next;
                setActions(updated);
              }}
            />
            {actions.length > 1 && (
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setActions(actions.filter((_, i) => i !== index))}
              >
                Remove action
              </button>
            )}
          </div>
        ))}
        <button
          type="button"
          className="btn-secondary"
          onClick={() => setActions([...actions, defaultAction("send_team_chat")])}
        >
          Add action
        </button>
      </fieldset>

      <p className="muted device-card-hint">
        {summarizeRuleParts(trigger, conditions, actions)}
      </p>

      {raidActionProblem && (
        <p className="muted device-card-hint">Before saving: fix the highlighted action. {raidActionProblem}.</p>
      )}
      {saveError && (
        <div className="alert alert-error" role="alert">
          {saveError}
        </div>
      )}

      <div className="btn-row">
        <button
          type="button"
          disabled={saving || saveBlocked}
          onClick={() => void run(save, "Failed to save rule")}
        >
          {saving ? "Saving…" : isCreate ? "Create rule" : "Save rule"}
        </button>
        {onSaveAsTemplate && !showTemplateSave && (
          <button
            type="button"
            className="btn-secondary"
            disabled={saving}
            onClick={() => {
              setTemplateName(name.trim() || "My template");
              setShowTemplateSave(true);
            }}
          >
            Save as template
          </button>
        )}
        {onCancel && (
          <button type="button" className="btn-secondary" disabled={saving} onClick={onCancel}>
            Cancel
          </button>
        )}
        {onDelete && (
          <button
            type="button"
            className="btn-secondary"
            disabled={saving}
            onClick={() => void run(onDelete, "Failed to delete rule")}
          >
            Delete
          </button>
        )}
      </div>

      {showTemplateSave && onSaveAsTemplate && (
        <form
          className="automation-template-save"
          onSubmit={(e) => {
            e.preventDefault();
            void run(saveTemplate, "Failed to save template");
          }}
        >
          <label>
            Template name
            <input
              value={templateName}
              onChange={(e) => setTemplateName(e.target.value)}
              placeholder="Name for this template"
            />
          </label>
          <div className="btn-row">
            <button type="submit" disabled={saving || !templateName.trim()}>
              Save template
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setShowTemplateSave(false)}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </li>
  );
}

export function AutomationsPage() {
  const canAdmin = useCan("admin");
  const { epoch } = useActiveServer();
  const [tab, setTab] = useState<"rules" | "groups" | "library">("rules");
  const [devices, setDevices] = useState<Device[]>([]);
  const [rules, setRules] = useState<AutomationRuleRecord[]>([]);
  const [templates, setTemplates] = useState<AutomationRuleTemplateRecord[]>([]);
  const [groups, setGroups] = useState<SwitchGroup[]>([]);
  const [library, setLibrary] = useState<{
    groups: LibraryGroup[];
    cameras: Array<{ id: string; cameraId: string; label: string }>;
  }>({ groups: [], cameras: [] });
  const [automationBase, setAutomationBase] = useState<AutomationBaseSettings | null>(null);
  const [mapPins, setMapPins] = useState<MapPinOption[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [newGroupName, setNewGroupName] = useState("");
  const [newLibraryName, setNewLibraryName] = useState("");
  const [showCreateRule, setShowCreateRule] = useState(false);
  const [createDraft, setCreateDraft] = useState<{
    name?: string;
    trigger?: AutomationTrigger;
    conditions?: AutomationCondition[];
    actions?: AutomationAction[];
  } | null>(null);

  const load = async () => {
    try {
      const [deviceData, ruleData, templateData, groupData, libraryData, settingsData] = await Promise.all([
        apiFetch<{ devices: Device[] }>("/devices"),
        apiFetch<{ rules: AutomationRuleRecord[] }>("/automation-rules"),
        apiFetch<{ templates: AutomationRuleTemplateRecord[] }>("/automation-rule-templates"),
        apiFetch<{ groups: SwitchGroup[] }>("/switch-groups"),
        apiFetch<{
          groups: LibraryGroup[];
          cameras: Array<{ id: string; cameraId: string; label: string }>;
        }>("/device-library"),
        apiFetch<{ automationBase: AutomationBaseSettings; pins: MapPinOption[] }>("/automation-settings"),
      ]);
      setDevices(deviceData.devices);
      setRules(ruleData.rules);
      setTemplates(templateData.templates);
      setGroups(groupData.groups);
      setLibrary(libraryData);
      setAutomationBase(settingsData.automationBase);
      setMapPins(settingsData.pins);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load");
    }
  };

  useEffect(() => {
    void load();
  }, [epoch]);

  // Latest raidDirection result. The API broadcasts it to every client tagged with its server id.
  // Keep the newest one as received (the active server may not be resolved yet, or /health may be
  // stale) and only render it while it matches the resolved active server.
  const { health } = useRustPlusStatus();
  const activeServerId = health?.rustplus.connected ? health.rustplus.activeServerId : null;
  const [lastRaid, setLastRaid] = useState<{
    serverId: string;
    kind: "side" | "multiple";
    sides: string[];
    at: number;
  } | null>(null);
  const latestRaid = lastRaid && activeServerId && lastRaid.serverId === activeServerId ? lastRaid : null;

  useWebSocket((event, payload) => {
    if (event !== "raidDirection" || payload == null || typeof payload !== "object") return;
    const p = payload as { serverId?: unknown; kind?: unknown; sides?: unknown; at?: unknown };
    if (typeof p.serverId !== "string" || !p.serverId) return;
    if ((p.kind !== "side" && p.kind !== "multiple") || !Array.isArray(p.sides)) return;
    const sides = p.sides.filter((s): s is string => typeof s === "string");
    if (sides.length === 0) return;
    setLastRaid({ serverId: p.serverId, kind: p.kind, sides, at: typeof p.at === "number" ? p.at : Date.now() });
  });

  const switches = devices.filter((d) => d.entityType === "smart_switch");

  const startCreateRule = (draft?: {
    name?: string;
    trigger?: AutomationTrigger;
    conditions?: AutomationCondition[];
    actions?: AutomationAction[];
  }) => {
    setCreateDraft(draft ?? null);
    setShowCreateRule(true);
  };

  const createRule = async (data: {
    name: string;
    enabled: boolean;
    trigger: AutomationTrigger;
    conditions: AutomationCondition[];
    actions: AutomationAction[];
  }) => {
    await apiFetch("/automation-rules", {
      method: "POST",
      body: JSON.stringify(data),
    });
    setShowCreateRule(false);
    setCreateDraft(null);
    await load();
  };

  const saveTemplate = async (data: {
    name: string;
    trigger: AutomationTrigger;
    conditions: AutomationCondition[];
    actions: AutomationAction[];
  }) => {
    await apiFetch("/automation-rule-templates", {
      method: "POST",
      body: JSON.stringify(data),
    });
    await load();
  };

  const deleteTemplate = async (templateId: string) => {
    if (!window.confirm("Delete this template? This cannot be undone.")) return;
    await apiFetch(`/automation-rule-templates/${templateId}`, { method: "DELETE" });
    await load();
  };

  const createGroup = async () => {
    if (!newGroupName.trim()) return;
    await apiFetch("/switch-groups", {
      method: "POST",
      body: JSON.stringify({ name: newGroupName.trim(), memberEntityIds: [] }),
    });
    invalidateApiCache("/switch-groups");
    setNewGroupName("");
    await load();
  };

  const updateLibraryMembers = async (groupId: string, memberEntityIds: string[]) => {
    await apiFetch(`/device-library/groups/${groupId}`, {
      method: "PATCH",
      body: JSON.stringify({ memberEntityIds }),
    });
    await load();
  };

  const updateGroupMembers = async (groupId: string, memberEntityIds: string[]) => {
    await apiFetch(`/switch-groups/${groupId}`, {
      method: "PATCH",
      body: JSON.stringify({ memberEntityIds }),
    });
    invalidateApiCache("/switch-groups");
    await load();
  };

  const createLibraryGroup = async () => {
    if (!newLibraryName.trim()) return;
    await apiFetch("/device-library/groups", {
      method: "POST",
      body: JSON.stringify({ name: newLibraryName.trim(), memberEntityIds: [] }),
    });
    setNewLibraryName("");
    await load();
  };

  const updateRule = async (ruleId: string, patch: Partial<AutomationRuleRecord>) => {
    await apiFetch(`/automation-rules/${ruleId}`, {
      method: "PATCH",
      body: JSON.stringify({
        name: patch.name,
        enabled: patch.enabled,
        trigger: patch.trigger,
        conditions: patch.conditions,
        actions: patch.actions,
      }),
    });
    await load();
  };

  const saveAutomationBase = async (patch: Partial<AutomationBaseSettings>) => {
    const res = await apiFetch<{ automationBase: AutomationBaseSettings }>("/automation-settings", {
      method: "PATCH",
      body: JSON.stringify({ automationBase: patch }),
    });
    invalidateApiCache("/automation-settings");
    setAutomationBase(res.automationBase);
  };

  const serverBaseRadiusMeters = resolveProximityRadiusMeters(automationBase ?? undefined);

  return (
    <div>
      <header className="page-header">
        <h1>Automations</h1>
        <p>IFTTT-style rules, switch groups, and a shared device library for your team.</p>
      </header>

      {error && <div className="alert alert-error">{error}</div>}

      <div className="btn-row" style={{ marginBottom: "1rem" }}>
        <button
          type="button"
          className={tab === "rules" ? "btn-primary" : "btn-secondary"}
          onClick={() => setTab("rules")}
        >
          Logic rules
        </button>
        <button
          type="button"
          className={tab === "groups" ? "btn-primary" : "btn-secondary"}
          onClick={() => setTab("groups")}
        >
          Switch groups
        </button>
        <button
          type="button"
          className={tab === "library" ? "btn-primary" : "btn-secondary"}
          onClick={() => setTab("library")}
        >
          Device library
        </button>
        {LIVE_CAMERAS_ENABLED && (
          <Link to="/cameras" className="btn-secondary">
            Cameras →
          </Link>
        )}
      </div>

      {tab === "rules" && (
        <section className="card">
          <h2>Logic rules</h2>
          <p className="muted automation-tab-intro">
            Build rules from any combination of triggers, conditions, and actions. Use{" "}
            <strong>Save as template</strong> on a rule to store a reusable configuration. Saved templates
            appear below — each has a <strong>Delete</strong> button to remove it from this server.
          </p>
          {(latestRaid || rules.some((r) => r.trigger.type === "raid_direction")) && (
            <div className="automation-base-card" aria-live="polite">
              <h3>Latest raid direction</h3>
              {latestRaid ? (
                <p>
                  <strong>
                    {latestRaid.kind === "side"
                      ? `${latestRaid.sides[0]} side`
                      : `Multiple sides: ${latestRaid.sides.join(", ")}`}
                  </strong>{" "}
                  <span className="muted">at {new Date(latestRaid.at).toLocaleTimeString()}</span>
                </p>
              ) : (
                <p className="muted">No raid detected since you opened this page.</p>
              )}
              <p className="muted device-card-hint">
                Shows the result even if a rule's conditions or cooldown skipped its actions. Experimental and not
                yet verified on a live server — don't rely on it as proof that an alert was delivered.
              </p>
            </div>
          )}
          {canAdmin && automationBase && (
            <div className="automation-base-card">
              <div className="automation-base-card-header">
                <h3>Server base location</h3>
                <Link to="/map?setBase=1" className="btn-secondary">
                  Pick on map
                </Link>
              </div>
              <p className="muted device-card-hint">
                Used by proximity rules unless a rule picks a specific map pin. Set coordinates here, pick a
                point on the map, or link an existing pin.
              </p>
              <div className="automation-base-grid">
                <label>
                  World X
                  <input
                    type="number"
                    value={automationBase.x ?? ""}
                    placeholder="e.g. 1200"
                    onChange={(e) =>
                      setAutomationBase({
                        ...automationBase,
                        x: e.target.value === "" ? null : Number(e.target.value),
                      })
                    }
                    onBlur={() =>
                      void saveAutomationBase({ x: automationBase.x, y: automationBase.y }).catch(() => load())
                    }
                  />
                </label>
                <label>
                  World Y
                  <input
                    type="number"
                    value={automationBase.y ?? ""}
                    placeholder="e.g. 800"
                    onChange={(e) =>
                      setAutomationBase({
                        ...automationBase,
                        y: e.target.value === "" ? null : Number(e.target.value),
                      })
                    }
                    onBlur={() =>
                      void saveAutomationBase({ x: automationBase.x, y: automationBase.y }).catch(() => load())
                    }
                  />
                </label>
                <label>
                  Radius (m)
                  <input
                    type="number"
                    min={0}
                    max={10000}
                    step={1}
                    value={resolveProximityRadiusMeters(automationBase)}
                    onChange={(e) => {
                      const meters = Math.max(0, Number(e.target.value) || 0);
                      setAutomationBase({
                        ...automationBase,
                        ...proximityRadiusPatch(meters),
                      });
                    }}
                    onBlur={() =>
                      void saveAutomationBase(
                        proximityRadiusPatch(resolveProximityRadiusMeters(automationBase)),
                      ).catch(() => load())
                    }
                  />
                  <span className="muted device-card-hint">
                    Circular distance from base ({formatProximityRadiusMeters(resolveProximityRadiusMeters(automationBase))}).
                  </span>
                </label>
                <label>
                  Or map pin
                  <select
                    value={automationBase.mapPinId ?? ""}
                    onChange={(e) => {
                      const mapPinId = e.target.value || null;
                      setAutomationBase({ ...automationBase, mapPinId });
                      void saveAutomationBase({ mapPinId });
                    }}
                  >
                      <option value="">Coordinates above</option>
                      {mapPins.map((pin) => (
                        <option key={pin.id} value={pin.id}>
                          {pin.label}
                        </option>
                      ))}
                    </select>
                </label>
              </div>
            </div>
          )}
          {!canAdmin && (
            <p className="muted">Admin permission is required to create or edit rules.</p>
          )}
          {canAdmin && (
            <>
              <div className="automation-templates">
                <h3>Saved templates</h3>
                {templates.length === 0 ? (
                  <p className="muted automation-templates-empty">
                    No saved templates yet. Create or edit a rule, then click{" "}
                    <strong>Save as template</strong> to add one here.
                  </p>
                ) : (
                  <ul className="automation-template-list">
                    {templates.map((template) => (
                      <li key={template.id} className="automation-template-item">
                        <div>
                          <strong>{template.name}</strong>
                          <p className="muted device-card-hint">
                            {summarizeRuleParts(template.trigger, template.conditions, template.actions)}
                          </p>
                        </div>
                        <div className="btn-row">
                          <button
                            type="button"
                            onClick={() =>
                              startCreateRule({
                                name: template.name,
                                trigger: template.trigger,
                                conditions: template.conditions,
                                actions: template.actions,
                              })
                            }
                          >
                            New rule from template
                          </button>
                          <button
                            type="button"
                            className="btn-secondary"
                            onClick={() => void deleteTemplate(template.id)}
                          >
                            Delete
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              {!showCreateRule ? (
                <div className="btn-row">
                  <button type="button" className="btn-primary" onClick={() => startCreateRule()}>
                    New rule
                  </button>
                </div>
              ) : null}
            </>
          )}
          {rules.length === 0 && !showCreateRule && <p className="muted">No automation rules yet.</p>}
          <ul className="device-list">
            {showCreateRule && canAdmin && (
              <AutomationRuleEditor
                key={createDraft ? `draft-${createDraft.name}` : "draft-new"}
                draft={createDraft ?? undefined}
                devices={devices}
                groups={groups}
                pins={mapPins}
                serverBaseRadiusMeters={serverBaseRadiusMeters}
                isCreate
                onSave={createRule}
                onSaveAsTemplate={saveTemplate}
                onCancel={() => {
                  setShowCreateRule(false);
                  setCreateDraft(null);
                }}
              />
            )}
            {rules.map((rule) =>
              canAdmin ? (
                <AutomationRuleEditor
                  key={rule.id}
                  rule={rule}
                  devices={devices}
                  groups={groups}
                  pins={mapPins}
                  serverBaseRadiusMeters={serverBaseRadiusMeters}
                  onSave={(patch) => updateRule(rule.id, patch)}
                  onSaveAsTemplate={saveTemplate}
                  onDelete={async () => {
                    await apiFetch(`/automation-rules/${rule.id}`, { method: "DELETE" });
                    await load();
                  }}
                />
              ) : (
                <li key={rule.id} className="card device-card">
                  <strong>{rule.name}</strong>
                  <p className="muted">{summarizeRule(rule)}</p>
                  <p className="muted">{rule.enabled ? "Enabled" : "Disabled"}</p>
                </li>
              ),
            )}
          </ul>
        </section>
      )}

      {tab === "groups" && (
        <section className="card">
          <h2>Switch groups</h2>
          <p className="muted automation-tab-intro">
            <strong>Switch groups</strong> are for <em>doing things</em>: toggle several smart switches
            together from the Devices page, via team chat (<code>!lights</code> if you set a chat alias),
            or from automation rules. They only include smart switches.
          </p>
          {canAdmin && (
            <form
              className="automation-inline-create"
              onSubmit={(e) => {
                e.preventDefault();
                void createGroup();
              }}
            >
              <input
                value={newGroupName}
                onChange={(e) => setNewGroupName(e.target.value)}
                placeholder="Group name"
              />
              <button type="submit" disabled={!newGroupName.trim()}>
                Create group
              </button>
            </form>
          )}
          {groups.length === 0 && (
            <p className="muted">No switch groups yet. Create one to toggle multiple switches together.</p>
          )}
          <ul className="device-list">
            {groups.map((group) => (
              <li key={group.id} className="card device-card">
                <strong>{group.displayName ?? group.name}</strong>
                {group.chatCommand && (
                  <p className="muted">
                    Chat command: <code>!{group.chatCommand}</code>
                  </p>
                )}
                <p className="muted">{group.memberEntityIds.length} switch(es)</p>
                {canAdmin && (
                  <>
                    <label>
                      Chat alias
                      <input
                        defaultValue={group.chatCommand ?? ""}
                        placeholder="e.g. lights"
                        onBlur={(e) =>
                          void apiFetch(`/switch-groups/${group.id}`, {
                            method: "PATCH",
                            body: JSON.stringify({ chatCommand: e.target.value || null }),
                          }).then(() => {
                            invalidateApiCache("/switch-groups");
                            return load();
                          })
                        }
                      />
                    </label>
                    <DeviceMemberPicker
                      devices={switches}
                      memberEntityIds={group.memberEntityIds}
                      onMembersChange={(ids) => updateGroupMembers(group.id, ids)}
                      entityTypes={["smart_switch"]}
                      addLabel="Add switch…"
                      emptyLabel="No switches in this group yet."
                    />
                  </>
                )}
                {!canAdmin && group.memberEntityIds.length > 0 && (
                  <DeviceMemberPicker
                    devices={switches}
                    memberEntityIds={group.memberEntityIds}
                    onMembersChange={() => {}}
                    entityTypes={["smart_switch"]}
                    readOnly
                    emptyLabel="No switches in this group."
                  />
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {tab === "library" && (
        <section className="card">
          <h2>Team device library</h2>
          <p className="muted automation-tab-intro">
            <strong>Device library</strong> is for <em>organizing</em>: nested folders of all paired
            devices (switches, alarms, storage) plus saved CCTV bookmarks. It does not toggle anything
            by itself — use switch groups or rules for actions. Per-switch auto modes (day/night,
            proximity) are configured on the Devices page.
          </p>
          {canAdmin && (
            <form
              className="automation-inline-create"
              onSubmit={(e) => {
                e.preventDefault();
                void createLibraryGroup();
              }}
            >
              <input
                value={newLibraryName}
                onChange={(e) => setNewLibraryName(e.target.value)}
                placeholder="Folder name"
              />
              <button type="submit" disabled={!newLibraryName.trim()}>
                New folder
              </button>
            </form>
          )}
          {library.groups.length === 0 && (
            <p className="muted">Organize devices into nested folders shared with your team.</p>
          )}
          <ul className="device-list">
            {library.groups
              .filter((g) => !g.parentId)
              .map((group) => (
                <LibraryFolderCard
                  key={group.id}
                  group={group}
                  allGroups={library.groups}
                  devices={devices}
                  canAdmin={canAdmin}
                  onMembersChange={updateLibraryMembers}
                />
              ))}
          </ul>
          {library.cameras.length > 0 && (
            <>
              <h3>Saved cameras</h3>
              <ul>
                {library.cameras.map((cam) => (
                  <li key={cam.id}>
                    {cam.label} — <code>{cam.cameraId}</code>
                  </li>
                ))}
              </ul>
            </>
          )}
          <p className="muted device-card-hint">
            Switch auto modes (Devices page): {AUTO_MODES.map((m) => m.label).join(" · ")}
          </p>
        </section>
      )}
    </div>
  );
}
