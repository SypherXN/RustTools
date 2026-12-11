/**
 * Pure helpers for "linked alarm triggered recently" highlighting. The only import is the shared
 * contract, so a focused check can load this file directly (it re-points that import at the
 * built shared package).
 *
 * Activity is keyed by BOTH the marker and the exact alarm row it was recorded for. A marker is
 * highlighted only when the server reported a rise for that marker AND the marker's current
 * saved link is that same alarm. Alarm-only matching would replay an older receipt onto a
 * marker that was just linked to, or moved onto, an alarm another marker already used.
 */
import { MAP_SENSOR_ACTIVITY_WINDOW_MS } from "@rusttools/shared";
import type { MapSensorActivityResponse } from "@rusttools/shared";

/** How long a rise counts as recent; the API and the web share one value. */
export const SENSOR_ACTIVITY_WINDOW_MS = MAP_SENSOR_ACTIVITY_WINDOW_MS;
export const SENSOR_ACTIVITY_POLL_MS = 5_000;

/** Receipt identity: one marker + the exact alarm row the rise was recorded for. */
export function markerAlarmKey(markerId: string, alarmEntityDbId: string): string {
  return `${markerId}\u0000${alarmEntityDbId}`;
}

export interface SensorActivityExpiry {
  markerId: string;
  alarmEntityDbId: string;
  /** Local monotonic ms. */
  expiresAt: number;
}

/**
 * Convert a snapshot into local expiry times, keyed by marker + alarm.
 *
 * Remaining life is `window - (asOf - roseAt)` on the SERVER clock, so client clock skew never
 * matters. It is anchored at the moment the request was SENT (`requestStartedAt`, any local
 * monotonic clock in ms): the server took the snapshot after that, so anchoring there only ever
 * expires highlights early, never late, however slow the response was. Entries with nothing
 * left are dropped. Duplicates of the same marker + alarm keep the latest expiry.
 */
export function activityExpiries(
  response: Pick<MapSensorActivityResponse, "asOf" | "activity">,
  requestStartedAt: number,
  windowMs: number = SENSOR_ACTIVITY_WINDOW_MS,
): Map<string, SensorActivityExpiry> {
  const expiries = new Map<string, SensorActivityExpiry>();
  if (!Number.isFinite(response.asOf) || !Array.isArray(response.activity)) return expiries;
  for (const entry of response.activity) {
    if (!entry || typeof entry.markerId !== "string" || !entry.markerId) continue;
    if (typeof entry.alarmEntityDbId !== "string" || !entry.alarmEntityDbId) continue;
    if (!Number.isFinite(entry.roseAt)) continue;
    const remaining = windowMs - Math.max(0, response.asOf - entry.roseAt);
    if (remaining <= 0) continue;
    const expiresAt = requestStartedAt + remaining;
    const key = markerAlarmKey(entry.markerId, entry.alarmEntityDbId);
    const prev = expiries.get(key);
    if (!prev || expiresAt > prev.expiresAt) {
      expiries.set(key, { markerId: entry.markerId, alarmEntityDbId: entry.alarmEntityDbId, expiresAt });
    }
  }
  return expiries;
}

/** Marker + alarm keys whose rise has not expired yet. */
export function activeActivityKeys(
  expiries: ReadonlyMap<string, SensorActivityExpiry>,
  now: number,
): Set<string> {
  const active = new Set<string>();
  for (const [key, entry] of expiries) {
    if (entry.expiresAt > now) active.add(key);
  }
  return active;
}

/** Earliest future expiry, or null when nothing is recent. */
export function nextExpiry(
  expiries: ReadonlyMap<string, SensorActivityExpiry>,
  now: number,
): number | null {
  let next: number | null = null;
  for (const { expiresAt } of expiries.values()) {
    if (expiresAt > now && (next === null || expiresAt < next)) next = expiresAt;
  }
  return next;
}

export function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) if (!b.has(value)) return false;
  return true;
}

/**
 * A sensor is highlighted only when a rise was received for this exact marker and the alarm it
 * is linked to right now. Unlinked markers never are; a marker sharing an alarm is highlighted
 * only if the server also sent a row for that marker. This marks a possible source, not the
 * cause, and the alarm may have gone back OFF since.
 */
export function isSensorAlarmRecent(
  sensor: { id: string; alarmEntityDbId: string | null },
  recentLinks: ReadonlySet<string>,
): boolean {
  return sensor.alarmEntityDbId != null && recentLinks.has(markerAlarmKey(sensor.id, sensor.alarmEntityDbId));
}

export interface SensorActivityPollerDeps {
  serverId: string;
  fetchActivity: () => Promise<MapSensorActivityResponse>;
  /** Local monotonic clock in ms. */
  now: () => number;
  isVisible: () => boolean;
  /** Called only with a changed set, and never after `stop()`. */
  onChange: (recentLinks: ReadonlySet<string>) => void;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
}

/**
 * One polling context's lifecycle, with every side effect injected so it can be tested without
 * a browser. At most one request is outstanding. A failed poll (a 409, a network error, anything)
 * or a response naming another server clears what is shown: stale highlights are never kept past
 * an authoritative failure, and nothing is surfaced as an error. After `stop()` nothing is ever
 * published, including from a request that was already in flight.
 */
export function createSensorActivityPoller(deps: SensorActivityPollerDeps) {
  let stopped = false;
  let inFlight = false;
  let expiries = new Map<string, SensorActivityExpiry>();
  let shown: ReadonlySet<string> = new Set();
  let timer: unknown;
  let hasTimer = false;

  const dropTimer = () => {
    if (hasTimer) deps.clearTimer(timer);
    hasTimer = false;
  };

  const publish = () => {
    if (stopped) return;
    const now = deps.now();
    const next = activeActivityKeys(expiries, now);
    if (!sameSet(shown, next)) {
      shown = next;
      deps.onChange(next);
    }
    dropTimer();
    const upcoming = nextExpiry(expiries, now);
    if (upcoming !== null) {
      timer = deps.setTimer(publish, Math.max(50, upcoming - now + 20));
      hasTimer = true;
    }
  };

  const clearAll = () => {
    expiries = new Map();
    publish();
  };

  return {
    async poll(): Promise<void> {
      if (stopped || inFlight || !deps.isVisible()) return;
      inFlight = true;
      const startedAt = deps.now();
      try {
        const res = await deps.fetchActivity();
        if (stopped) return;
        if (!res || res.serverId !== deps.serverId) {
          clearAll();
          return;
        }
        expiries = activityExpiries(res, startedAt);
        publish();
      } catch {
        if (!stopped) clearAll();
      } finally {
        inFlight = false;
      }
    },
    stop(): void {
      stopped = true;
      dropTimer();
    },
  };
}

/** Changes whenever any marker's alarm link changes, so in-flight polls can be discarded. */
export function sensorLinkSignature(
  sensors: ReadonlyArray<{ id: string; alarmEntityDbId: string | null }>,
): string {
  return sensors
    .filter((s) => s.alarmEntityDbId)
    .map((s) => `${s.id}:${s.alarmEntityDbId}`)
    .sort()
    .join("|");
}

export const SENSOR_RECENT_BADGE = "RECENT ALARM · POSSIBLE SOURCE";
export const SENSOR_RECENT_NOTE = `A rise was recorded for this sensor's saved alarm link in the last ${SENSOR_ACTIVITY_WINDOW_MS / 1000} s. The alarm may have turned off since. This sensor is a possible source only: the alarm may be shared or wired to other devices, and this map does not say which one triggered it.`;
