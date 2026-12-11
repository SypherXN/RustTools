import { useState, type ReactNode } from "react";
import { formatMonumentRecyclers, formatProximityRadiusMeters, formatWorldCoords, formatRustGameDataLabel, getCctvForMonument, getMonumentInfo, CCTV_STREAMING_DISCLAIMER } from "@rusttools/shared";
import type { MapDrawingPoint, MapDrawingStroke, MapPin, MapOverlaysResponse, MapSensorKind, MapSensorMarker } from "@rusttools/shared";
import { formatSensorRadius, MAP_SENSOR_STYLES, mapSensorStyle } from "../lib/map-sensor-style";
import { isSensorAlarmRecent, SENSOR_RECENT_NOTE } from "../lib/map-sensor-activity";

const NO_RECENT_LINKS: ReadonlySet<string> = new Set();
import { MAP_DRAWING_COLORS } from "@rusttools/shared";
import { apiFetch, apiUpload } from "../lib/api";
import { invalidateApiCache } from "../lib/api-cache";
import { useAuthenticatedImageSrc } from "../hooks/useAuthenticatedImageSrc";
import type { MapSelection } from "../lib/map-clusters";
import type { MapMonument, MapTeamMember } from "./MapOverlay";

export type { MapSelection } from "../lib/map-clusters";

interface MapDetailPanelProps {
  selection: MapSelection | null;
  monuments: MapMonument[];
  team: MapTeamMember[];
  pins: MapPin[];
  drawings: MapDrawingStroke[];
  worldSize: number;
  onClose: () => void;
  onSelect?: (selection: MapSelection) => void;
  onFollowTeam?: (steamId: string) => void;
  followingSteamId?: string | null;
  canEditPins?: boolean;
  onPinUpdated?: (pin: MapPin) => void;
  onPinDeleted?: (pinId: string) => void;
  onDrawingUpdated?: (drawing: MapDrawingStroke) => void;
  onDrawingDeleted?: (drawingId: string) => void;
  pendingPin?: { x: number; y: number } | null;
  pendingDrawing?: { points: MapDrawingPoint[] } | null;
  pendingDrawingColor?: string;
  onPendingDrawingColorChange?: (color: string) => void;
  onPendingPinSave?: (label: string, notes: string) => void;
  onPendingPinDiscard?: () => void;
  onPendingDrawingSave?: (label: string, color: string) => void;
  onPendingDrawingDiscard?: () => void;
  canSetServerBase?: boolean;
  serverBasePinId?: string | null;
  onSetServerBaseFromPin?: (pin: MapPin) => void;
  pendingBasePoint?: { x: number; y: number } | null;
  serverBaseRadiusMeters?: number;
  onConfirmPendingBase?: (label: string, radiusMeters: number) => void;
  onDiscardPendingBase?: () => void;
  sensors?: MapSensorMarker[];
  recentAlarmLinks?: ReadonlySet<string>;
  smartAlarms?: SensorAlarmOption[];
  canEditSensors?: boolean;
  pendingSensor?: { x: number; y: number } | null;
  /** Resolves on success; throws with a user-readable message on failure. */
  onSensorSave?: (sensorId: string, patch: SensorPatch) => Promise<void>;
  onSensorDelete?: (sensorId: string) => Promise<void>;
  onPendingSensorSave?: (input: NewSensorInput) => Promise<void>;
  onPendingSensorDiscard?: () => void;
}

export interface SensorAlarmOption {
  id: string;
  label: string;
}

export interface SensorPatch {
  label?: string;
  radiusMeters?: number;
  /** Omit = unchanged, null = unlink. */
  alarmEntityDbId?: string | null;
}

export interface NewSensorInput {
  kind: MapSensorKind;
  label: string;
  radiusMeters: number;
  alarmEntityDbId: string | null;
}

function formatCoords(x: number, y: number, worldSize: number): string {
  return formatWorldCoords(x, y, worldSize);
}

function MonumentDetails({
  monument,
  worldSize,
}: {
  monument: MapMonument;
  worldSize: number;
}) {
  const info = getMonumentInfo(monument.token);

  const facts: Array<{ label: string; value: string }> = [
    { label: "Radiation", value: info.radiation },
    { label: "Loot reset", value: info.lootReset },
    { label: "Recycler", value: formatMonumentRecyclers(info.recyclers) },
  ];

  if (info.keycards) facts.push({ label: "Keycards", value: info.keycards });
  if (info.workbench) facts.push({ label: "Workbench", value: info.workbench });
  if (info.scientists) facts.push({ label: "Scientists", value: info.scientists });

  const cctv = getCctvForMonument(monument.token) ?? getCctvForMonument(monument.name);

  return (
    <>
      <p className="map-detail-category">{info.category}</p>
      <p className="map-detail-meta">{formatCoords(monument.x, monument.y, worldSize)}</p>
      <p>{info.description}</p>
      <dl className="map-detail-facts">
        {facts.map((fact) => (
          <div key={fact.label}>
            <dt>{fact.label}</dt>
            <dd>{fact.value}</dd>
          </div>
        ))}
      </dl>
      {cctv && (
        <>
          <h4>CCTV codes</h4>
          {cctv.dynamic && (
            <p className="muted">Dynamic codes — 4-digit suffix varies per wipe; copy from the in-game computer station.</p>
          )}
          <ul className="map-detail-cctv">
            {cctv.codes.map((code) => (
              <li key={code}>
                <code>{code}</code>
              </li>
            ))}
          </ul>
          {cctv.notes && <p className="muted">{cctv.notes}</p>}
          <p className="muted">{CCTV_STREAMING_DISCLAIMER}</p>
        </>
      )}
      {info.notes.length > 0 && (
        <>
          <h4>Notes</h4>
          <ul className="map-detail-notes">
            {info.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </>
      )}
      <p className="muted map-detail-disclaimer">
        Game data: {formatRustGameDataLabel()}. Reference info — reset times and radiation vary by server and
        updates.
      </p>
    </>
  );
}

function TeamDetails({
  member,
  worldSize,
  onFollow,
  following,
}: {
  member: MapTeamMember;
  worldSize: number;
  onFollow?: (steamId: string) => void;
  following?: boolean;
}) {
  const hasLocation = member.locationKnown !== false && member.x != null && member.y != null;
  return (
    <>
      <p className="map-detail-meta">
        <span className={member.isOnline ? "dot online" : "dot offline"} />
        {member.isOnline ? "Online" : "Offline"}
      </p>
      {hasLocation ? (
        <p>{formatCoords(member.x!, member.y!, worldSize)}</p>
      ) : (
        <p className="muted">Location unknown</p>
      )}
      {hasLocation && onFollow && (
        <button type="button" className="btn-secondary" onClick={() => onFollow(member.steamId)}>
          {following ? "Following" : "Follow on map"}
        </button>
      )}
      <p className="muted map-detail-steam">Steam ID: {member.steamId}</p>
    </>
  );
}

function PinDetails({
  pin,
  worldSize,
  canEdit,
  onUpdated,
  onDeleted,
  isServerBase,
  canSetServerBase,
  onSetAsServerBase,
}: {
  pin: MapPin;
  worldSize: number;
  canEdit?: boolean;
  onUpdated?: (pin: MapPin) => void;
  onDeleted?: (pinId: string) => void;
  isServerBase?: boolean;
  canSetServerBase?: boolean;
  onSetAsServerBase?: (pin: MapPin) => void;
}) {
  const screenshotSrc = useAuthenticatedImageSrc(pin.screenshotUrl);
  return (
    <>
      <p className="map-detail-meta">{formatCoords(pin.x, pin.y, worldSize)}</p>
      {isServerBase && <p className="map-detail-badge">Server automation base</p>}
      {pin.notes && <p>{pin.notes}</p>}
      {screenshotSrc && (
        <img
          className="map-pin-screenshot"
          src={screenshotSrc}
          alt={`Screenshot for ${pin.label}`}
          loading="lazy"
        />
      )}
      {canEdit && (
        <label className="map-pin-upload">
          {pin.screenshotUrl ? "Replace screenshot" : "Add screenshot"}
          <input
            type="file"
            accept="image/jpeg,image/png,image/webp"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (!file) return;
              const form = new FormData();
              form.append("file", file);
              void apiUpload<{ ok: boolean; screenshotUrl: string }>(
                `/servers/active/map/pins/${pin.id}/screenshot`,
                form,
              ).then(() => {
                invalidateApiCache("/servers/active/map/overlays");
                return apiFetch<MapOverlaysResponse>(`/servers/active/map/overlays`).then((o) => {
                  const updated = o.pins.find((p) => p.id === pin.id);
                  if (updated) onUpdated?.(updated);
                });
              });
              e.target.value = "";
            }}
          />
        </label>
      )}
      {canSetServerBase && onSetAsServerBase && !isServerBase && (
        <button type="button" className="btn-primary" onClick={() => onSetAsServerBase(pin)}>
          Set as server base
        </button>
      )}
      {canEdit && onDeleted && (
        <button
          type="button"
          className="btn-secondary map-pin-delete"
          onClick={() => {
            if (window.confirm(`Delete pin "${pin.label}"?`)) {
              onDeleted(pin.id);
            }
          }}
        >
          Delete pin
        </button>
      )}
      <p className="muted">Added by {pin.createdBy}</p>
    </>
  );
}

function DrawingColorPicker({
  color,
  onChange,
}: {
  color: string;
  onChange: (color: string) => void;
}) {
  return (
    <fieldset className="map-drawing-colors">
      <legend>Color</legend>
      <div className="map-drawing-color-row">
        {MAP_DRAWING_COLORS.map((option) => (
          <button
            key={option.value}
            type="button"
            className={`map-drawing-color-swatch${color === option.value ? " active" : ""}`}
            style={{ background: option.value }}
            title={option.name}
            aria-label={option.name}
            aria-pressed={color === option.value}
            onClick={() => onChange(option.value)}
          />
        ))}
      </div>
    </fieldset>
  );
}

function PendingBaseConfirm({
  point,
  worldSize,
  defaultRadiusMeters,
  onSave,
  onDiscard,
}: {
  point: { x: number; y: number };
  worldSize: number;
  defaultRadiusMeters: number;
  onSave: (label: string, radiusMeters: number) => void;
  onDiscard: () => void;
}) {
  const [label, setLabel] = useState("Base");
  const [radiusMeters, setRadiusMeters] = useState(defaultRadiusMeters);

  return (
    <>
      <p className="map-detail-meta">{formatCoords(point.x, point.y, worldSize)}</p>
      <label>
        Label
        <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Base" />
      </label>
      <label>
        Proximity radius (m)
        <input
          type="number"
          min={0}
          max={10000}
          step={1}
          value={radiusMeters}
          onChange={(e) => setRadiusMeters(Math.max(0, Number(e.target.value) || 0))}
        />
        <span className="muted">
          Circular distance for automation rules ({formatProximityRadiusMeters(radiusMeters)}).
        </span>
      </label>
      <div className="map-detail-actions">
        <button
          type="button"
          className="btn-primary"
          onClick={() => onSave(label.trim() || "Base", radiusMeters)}
        >
          Save server base
        </button>
        <button type="button" className="btn-secondary" onClick={onDiscard}>
          Cancel
        </button>
      </div>
    </>
  );
}

function PendingPinCreate({
  point,
  worldSize,
  onSave,
  onDiscard,
}: {
  point: { x: number; y: number };
  worldSize: number;
  onSave: (label: string, notes: string) => void;
  onDiscard: () => void;
}) {
  const [label, setLabel] = useState("Base");
  const [notes, setNotes] = useState("");

  return (
    <>
      <p className="map-detail-meta">{formatCoords(point.x, point.y, worldSize)}</p>
      <label>
        Label
        <input
          value={label}
          autoFocus
          onChange={(e) => setLabel(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && label.trim()) onSave(label.trim(), notes.trim());
            if (e.key === "Escape") onDiscard();
          }}
        />
      </label>
      <label>
        Notes <span className="muted">(optional)</span>
        <input
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && label.trim()) onSave(label.trim(), notes.trim());
            if (e.key === "Escape") onDiscard();
          }}
        />
      </label>
      <div className="map-detail-actions">
        <button type="button" className="btn-secondary" onClick={onDiscard}>
          Discard
        </button>
        <button type="button" disabled={!label.trim()} onClick={() => onSave(label.trim(), notes.trim())}>
          Place pin
        </button>
      </div>
    </>
  );
}

function PendingDrawingCreate({
  points,
  worldSize,
  color,
  onColorChange,
  onSave,
  onDiscard,
}: {
  points: MapDrawingPoint[];
  worldSize: number;
  color: string;
  onColorChange: (color: string) => void;
  onSave: (label: string, color: string) => void;
  onDiscard: () => void;
}) {
  const [label, setLabel] = useState("");
  const start = points[0];

  return (
    <>
      <p className="map-detail-meta">
        {start ? formatCoords(start.x, start.y, worldSize) : "—"}
        <span className="muted"> · {points.length} points</span>
      </p>
      <label>
        Name <span className="muted">(optional)</span>
        <input
          value={label}
          autoFocus
          placeholder="e.g. Raid path"
          onChange={(e) => setLabel(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") onSave(label.trim(), color);
            if (e.key === "Escape") onDiscard();
          }}
        />
      </label>
      <DrawingColorPicker color={color} onChange={onColorChange} />
      <div className="map-detail-actions">
        <button type="button" className="btn-secondary" onClick={onDiscard}>
          Discard
        </button>
        <button type="button" onClick={() => onSave(label.trim(), color)}>
          Save drawing
        </button>
      </div>
    </>
  );
}

function DrawingDetails({
  drawing,
  worldSize,
  canEdit,
  onUpdated,
  onDeleted,
}: {
  drawing: MapDrawingStroke;
  worldSize: number;
  canEdit?: boolean;
  onUpdated?: (drawing: MapDrawingStroke) => void;
  onDeleted?: (drawingId: string) => void;
}) {
  const [label, setLabel] = useState(drawing.label);
  const [color, setColor] = useState(drawing.color);
  const start = drawing.points[0];

  const save = async () => {
    const updated = await apiFetch<MapDrawingStroke>(`/servers/active/map/drawings/${drawing.id}`, {
      method: "PATCH",
      body: JSON.stringify({ label: label.trim(), color }),
    });
    invalidateApiCache("/servers/active/map/overlays");
    onUpdated?.(updated);
  };

  return (
    <>
      <p className="map-detail-meta">
        {start ? formatCoords(start.x, start.y, worldSize) : "—"}
        <span className="muted"> · {drawing.points.length} points</span>
      </p>
      {canEdit ? (
        <>
          <label>
            Name
            <input value={label} onChange={(e) => setLabel(e.target.value)} />
          </label>
          <fieldset className="map-drawing-colors">
            <legend>Color</legend>
            <div className="map-drawing-color-row">
              {MAP_DRAWING_COLORS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  className={`map-drawing-color-swatch${color === option.value ? " active" : ""}`}
                  style={{ background: option.value }}
                  title={option.name}
                  aria-label={option.name}
                  aria-pressed={color === option.value}
                  onClick={() => setColor(option.value)}
                />
              ))}
            </div>
          </fieldset>
          <button type="button" onClick={() => void save()}>
            Save changes
          </button>
          {onDeleted && (
            <button
              type="button"
              className="btn-secondary map-pin-delete"
              onClick={() => {
                if (window.confirm("Delete this drawing?")) {
                  onDeleted(drawing.id);
                }
              }}
            >
              Delete drawing
            </button>
          )}
        </>
      ) : (
        <>
          {drawing.label && <p>{drawing.label}</p>}
          <p className="muted">
            Color: <span className="map-drawing-color-preview" style={{ background: drawing.color }} />
          </p>
        </>
      )}
      <p className="muted">Added by {drawing.createdBy}</p>
    </>
  );
}

const SENSOR_RANGE_HELP: Record<MapSensorKind, string> = {
  seismic:
    "Facepunch's stock seismic sensor range is 1–30 m. Enter the range you set in game; this map does not assume one.",
  hbhf:
    "HBHF range is adjustable in game and depends on line of sight. Enter the range you set; this map does not assume one.",
};

const SENSOR_RANGE_DISCLAIMER =
  "Configured horizontal range in meters. It is not a terrain or line-of-sight simulation and does not guarantee what triggers the device.";

/** Parse a user-typed radius. Blank, non-finite and non-positive values are rejected. */
function parseRadiusInput(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function SensorAlarmSelect({
  value,
  options,
  onChange,
  linkedMissing,
}: {
  value: string;
  options: SensorAlarmOption[];
  onChange: (value: string) => void;
  linkedMissing?: boolean;
}) {
  return (
    <label>
      Linked Smart Alarm <span className="muted">(optional)</span>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">No linked alarm</option>
        {linkedMissing && <option value={value}>Unavailable alarm (keep link)</option>}
        {options.map((alarm) => (
          <option key={alarm.id} value={alarm.id}>
            {alarm.label}
          </option>
        ))}
      </select>
      <span className="muted">
        A saved association only. It does not show activity or which sensor fired.
      </span>
    </label>
  );
}

function PendingSensorCreate({
  point,
  worldSize,
  alarms,
  onSave,
  onDiscard,
}: {
  point: { x: number; y: number };
  worldSize: number;
  alarms: SensorAlarmOption[];
  onSave: (input: NewSensorInput) => Promise<void>;
  onDiscard: () => void;
}) {
  const [kind, setKind] = useState<MapSensorKind | "">("");
  const [label, setLabel] = useState("");
  const [radius, setRadius] = useState("");
  const [alarmId, setAlarmId] = useState("");
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const radiusMeters = parseRadiusInput(radius);
  const canSave = kind !== "" && label.trim().length > 0 && radiusMeters != null && !saving;

  const submit = async () => {
    if (kind === "" || radiusMeters == null || !label.trim() || saving) return;
    setSaving(true);
    setFormError(null);
    try {
      await onSave({ kind, label: label.trim(), radiusMeters, alarmEntityDbId: alarmId || null });
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Failed to save sensor");
      setSaving(false);
    }
  };

  return (
    <>
      <p className="map-detail-meta">{formatCoords(point.x, point.y, worldSize)}</p>
      <label>
        Sensor type
        <select value={kind} autoFocus onChange={(e) => setKind(e.target.value as MapSensorKind | "")}>
          <option value="">Choose type…</option>
          {(Object.keys(MAP_SENSOR_STYLES) as MapSensorKind[]).map((k) => (
            <option key={k} value={k}>
              {MAP_SENSOR_STYLES[k].glyph} {MAP_SENSOR_STYLES[k].label}
            </option>
          ))}
        </select>
      </label>
      <label>
        Label
        <input
          value={label}
          placeholder="e.g. Front door"
          onChange={(e) => setLabel(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && canSave) void submit();
            if (e.key === "Escape") onDiscard();
          }}
        />
      </label>
      <label>
        Range (m)
        <input
          type="number"
          inputMode="decimal"
          min={0}
          step="any"
          value={radius}
          placeholder="Enter your in-game range"
          onChange={(e) => setRadius(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && canSave) void submit();
            if (e.key === "Escape") onDiscard();
          }}
        />
        <span className="muted">{kind ? SENSOR_RANGE_HELP[kind] : "Choose a type for range help."}</span>
      </label>
      {radius.trim() !== "" && radiusMeters == null && (
        <p className="muted" role="alert">Range must be a number above 0.</p>
      )}
      <SensorAlarmSelect value={alarmId} options={alarms} onChange={setAlarmId} />
      {formError && <p className="alert alert-error" role="alert">{formError}</p>}
      <div className="map-detail-actions">
        <button type="button" className="btn-secondary" onClick={onDiscard}>
          Discard
        </button>
        <button type="button" disabled={!canSave} onClick={() => void submit()}>
          {saving ? "Saving…" : "Place sensor"}
        </button>
      </div>
    </>
  );
}

function SensorDetails({
  sensor,
  worldSize,
  alarms,
  alarmRecent,
  canEdit,
  onSave,
  onDelete,
}: {
  sensor: MapSensorMarker;
  worldSize: number;
  alarms: SensorAlarmOption[];
  alarmRecent?: boolean;
  canEdit?: boolean;
  onSave?: (sensorId: string, patch: SensorPatch) => Promise<void>;
  onDelete?: (sensorId: string) => Promise<void>;
}) {
  const style = mapSensorStyle(sensor.kind);
  const [label, setLabel] = useState(sensor.label);
  const [radius, setRadius] = useState(String(sensor.radiusMeters));
  const [alarmId, setAlarmId] = useState(sensor.alarmEntityDbId ?? "");
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const linked = alarms.find((a) => a.id === sensor.alarmEntityDbId);
  const radiusMeters = parseRadiusInput(radius);
  const canSave = label.trim().length > 0 && radiusMeters != null && !busy;

  const save = async () => {
    if (!onSave || radiusMeters == null || !label.trim()) return;
    const patch: SensorPatch = {};
    if (label.trim() !== sensor.label) patch.label = label.trim();
    if (radiusMeters !== sensor.radiusMeters) patch.radiusMeters = radiusMeters;
    const nextAlarm = alarmId || null;
    if (nextAlarm !== sensor.alarmEntityDbId) patch.alarmEntityDbId = nextAlarm;
    if (Object.keys(patch).length === 0) return;
    setBusy(true);
    setFormError(null);
    try {
      await onSave(sensor.id, patch);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Failed to save sensor");
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!onDelete || busy) return;
    if (!window.confirm(`Delete sensor "${sensor.label}"?`)) return;
    setBusy(true);
    setFormError(null);
    try {
      await onDelete(sensor.id);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Failed to delete sensor");
      setBusy(false);
    }
  };

  return (
    <>
      <p className="map-detail-badge">
        <span aria-hidden="true">{style.glyph}</span> {style.label}
      </p>
      {alarmRecent && (
        <p className="alert alert-info" role="status">
          <strong>⚠ Recent alarm · possible source.</strong> {SENSOR_RECENT_NOTE}
        </p>
      )}
      <p className="map-detail-meta">{formatCoords(sensor.x, sensor.y, worldSize)}</p>
      <p>
        Configured range: <strong>{formatSensorRadius(sensor.radiusMeters)}</strong>
      </p>
      <p className="muted">{SENSOR_RANGE_DISCLAIMER}</p>
      {canEdit ? (
        <>
          <label>
            Label
            <input value={label} onChange={(e) => setLabel(e.target.value)} />
          </label>
          <label>
            Range (m)
            <input
              type="number"
              inputMode="decimal"
              min={0}
              step="any"
              value={radius}
              onChange={(e) => setRadius(e.target.value)}
            />
            <span className="muted">{SENSOR_RANGE_HELP[sensor.kind]}</span>
          </label>
          {radius.trim() !== "" && radiusMeters == null && (
            <p className="muted" role="alert">Range must be a number above 0.</p>
          )}
          <SensorAlarmSelect
            value={alarmId}
            options={alarms}
            onChange={setAlarmId}
            linkedMissing={Boolean(alarmId) && !alarms.some((a) => a.id === alarmId)}
          />
          {formError && <p className="alert alert-error" role="alert">{formError}</p>}
          <div className="map-detail-actions">
            <button type="button" disabled={!canSave} onClick={() => void save()}>
              {busy ? "Saving…" : "Save changes"}
            </button>
            {onDelete && (
              <button type="button" className="btn-secondary map-pin-delete" disabled={busy} onClick={() => void remove()}>
                Delete sensor
              </button>
            )}
          </div>
        </>
      ) : (
        <>
          <p>
            Linked Smart Alarm:{" "}
            {sensor.alarmEntityDbId ? (linked?.label ?? "Alarm no longer available") : "None"}
          </p>
          <p className="muted">{SENSOR_RANGE_HELP[sensor.kind]}</p>
        </>
      )}
      <p className="muted">Added by {sensor.createdBy}</p>
    </>
  );
}

function ClusterDetails({
  selection,
  worldSize,
  onSelect,
}: {
  selection: Extract<MapSelection, { kind: "cluster" }>;
  worldSize: number;
  onSelect?: (selection: MapSelection) => void;
}) {
  return (
    <>
      <p className="map-detail-meta">{formatCoords(selection.x, selection.y, worldSize)}</p>
      <p className="muted">{selection.items.length} markers stacked here — pick one:</p>
      <ul className="map-cluster-list">
        {selection.items.map((item) => (
          <li key={`${item.selection.kind}-${JSON.stringify(item.selection)}`}>
            <button
              type="button"
              className="map-cluster-item"
              onClick={() => onSelect?.(item.selection)}
            >
              <span className="map-cluster-type">{item.typeLabel}</span>
              <span className="map-cluster-label">{item.label}</span>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

export function MapDetailPanel({
  selection,
  monuments,
  team,
  pins,
  drawings,
  worldSize,
  onClose,
  onSelect,
  onFollowTeam,
  followingSteamId,
  canEditPins,
  onPinUpdated,
  onPinDeleted,
  onDrawingUpdated,
  onDrawingDeleted,
  pendingPin,
  pendingDrawing,
  pendingDrawingColor = MAP_DRAWING_COLORS[0].value,
  onPendingDrawingColorChange,
  onPendingPinSave,
  onPendingPinDiscard,
  onPendingDrawingSave,
  onPendingDrawingDiscard,
  canSetServerBase,
  serverBasePinId,
  onSetServerBaseFromPin,
  pendingBasePoint,
  serverBaseRadiusMeters = 150,
  onConfirmPendingBase,
  onDiscardPendingBase,
  sensors = [],
  recentAlarmLinks = NO_RECENT_LINKS,
  smartAlarms = [],
  canEditSensors,
  pendingSensor,
  onSensorSave,
  onSensorDelete,
  onPendingSensorSave,
  onPendingSensorDiscard,
}: MapDetailPanelProps) {
  if (!selection) {
    return (
      <aside className="map-detail-panel map-detail-panel-empty">
        <h2>Details</h2>
        <p className="muted">
          Click a monument, teammate, pin, or drawing on the map. Use{" "}
          <strong>Annotate</strong> to draw or place pins — name and color them in this panel.
          {canSetServerBase && (
            <>
              {" "}
              Admins can use <strong>Set server base</strong> to link automation proximity rules to a map
              location.
            </>
          )}
        </p>
      </aside>
    );
  }

  let title = "Details";
  let body: ReactNode = null;

  if (selection.kind === "monument") {
    const monument = monuments.find((m) => m.token === selection.token);
    if (!monument) {
      body = <p className="muted">Monument not found.</p>;
    } else {
      title = monument.name;
      body = <MonumentDetails monument={monument} worldSize={worldSize} />;
    }
  } else if (selection.kind === "team") {
    const member = team.find((m) => m.steamId === selection.steamId);
    if (!member) {
      body = <p className="muted">Teammate not found.</p>;
    } else {
      title = member.name;
      body = (
        <TeamDetails
          member={member}
          worldSize={worldSize}
          onFollow={onFollowTeam}
          following={followingSteamId === member.steamId}
        />
      );
    }
  } else if (selection.kind === "pin") {
    const pin = pins.find((p) => p.id === selection.pinId);
    if (!pin) {
      body = <p className="muted">Pin not found.</p>;
    } else {
      title = pin.label;
      body = (
        <PinDetails
          pin={pin}
          worldSize={worldSize}
          canEdit={canEditPins}
          onUpdated={onPinUpdated}
          onDeleted={onPinDeleted}
          isServerBase={serverBasePinId === pin.id}
          canSetServerBase={canSetServerBase}
          onSetAsServerBase={onSetServerBaseFromPin}
        />
      );
    }
  } else if (selection.kind === "drawing") {
    const drawing = drawings.find((d) => d.id === selection.drawingId);
    if (!drawing) {
      body = <p className="muted">Drawing not found.</p>;
    } else {
      title = drawing.label || "Drawing";
      body = (
        <DrawingDetails
          drawing={drawing}
          worldSize={worldSize}
          canEdit={canEditPins}
          onUpdated={onDrawingUpdated}
          onDeleted={onDrawingDeleted}
        />
      );
    }
  } else if (selection.kind === "pendingPin") {
    if (!pendingPin) {
      body = <p className="muted">Pin placement cancelled.</p>;
    } else {
      title = "New pin";
      body = (
        <PendingPinCreate
          point={pendingPin}
          worldSize={worldSize}
          onSave={(label, notes) => onPendingPinSave?.(label, notes)}
          onDiscard={() => onPendingPinDiscard?.()}
        />
      );
    }
  } else if (selection.kind === "pendingDrawing") {
    if (!pendingDrawing) {
      body = <p className="muted">Drawing discarded.</p>;
    } else {
      title = "New drawing";
      body = (
        <PendingDrawingCreate
          points={pendingDrawing.points}
          worldSize={worldSize}
          color={pendingDrawingColor}
          onColorChange={(color) => onPendingDrawingColorChange?.(color)}
          onSave={(label, color) => onPendingDrawingSave?.(label, color)}
          onDiscard={() => onPendingDrawingDiscard?.()}
        />
      );
    }
  } else if (selection.kind === "sensor") {
    const sensor = sensors.find((s) => s.id === selection.sensorId);
    if (!sensor) {
      body = <p className="muted">Sensor not found.</p>;
    } else {
      title = sensor.label;
      body = (
        <SensorDetails
          key={sensor.id}
          sensor={sensor}
          worldSize={worldSize}
          alarms={smartAlarms}
          alarmRecent={isSensorAlarmRecent(sensor, recentAlarmLinks)}
          canEdit={canEditSensors}
          onSave={onSensorSave}
          onDelete={onSensorDelete}
        />
      );
    }
  } else if (selection.kind === "pendingSensor") {
    if (!pendingSensor) {
      body = <p className="muted">Sensor placement cancelled.</p>;
    } else {
      title = "New sensor";
      body = (
        <PendingSensorCreate
          key={`${pendingSensor.x},${pendingSensor.y}`}
          point={pendingSensor}
          worldSize={worldSize}
          alarms={smartAlarms}
          onSave={async (input) => {
            await onPendingSensorSave?.(input);
          }}
          onDiscard={() => onPendingSensorDiscard?.()}
        />
      );
    }
  } else if (selection.kind === "pendingBase") {
    if (!pendingBasePoint) {
      body = <p className="muted">Base placement cancelled.</p>;
    } else {
      title = "Server base";
      body = (
        <PendingBaseConfirm
          point={pendingBasePoint}
          worldSize={worldSize}
          defaultRadiusMeters={serverBaseRadiusMeters}
          onSave={(label, radiusMeters) => onConfirmPendingBase?.(label, radiusMeters)}
          onDiscard={() => onDiscardPendingBase?.()}
        />
      );
    }
  } else if (selection.kind === "cluster") {
    title = `${selection.items.length} markers`;
    body = <ClusterDetails selection={selection} worldSize={worldSize} onSelect={onSelect} />;
  }

  return (
    <aside className="map-detail-panel">
      <div className="map-detail-header">
        <h2>{title}</h2>
        <button type="button" className="btn-secondary map-detail-close" onClick={onClose} aria-label="Close">
          ×
        </button>
      </div>
      <div className="map-detail-body">{body}</div>
    </aside>
  );
}
