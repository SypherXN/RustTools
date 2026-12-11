import { useEffect, useState } from "react";
import type { MapSensorActivityResponse } from "@rusttools/shared";
import { apiFetch } from "./api";
import { createSensorActivityPoller, SENSOR_ACTIVITY_POLL_MS } from "./map-sensor-activity";

const NO_RECENT: ReadonlySet<string> = new Set();

/**
 * Polls recent linked-alarm activity (uncached, one request in flight at a time) while enabled
 * and the document is visible. Returns the marker + alarm keys (see `markerAlarmKey`) whose rise
 * was received within the activity window; match them with `isSensorAlarmRecent`.
 *
 * The result is tagged with the context it was produced for and only returned while that tag is
 * the current one, so a context change (server epoch, server id, any saved link change, or
 * disabling the layer) hides old highlights in the same render, before any effect runs. The
 * poller (see `createSensorActivityPoller`) clears on any failed poll or wrong-server response
 * and never publishes after cleanup.
 */
export function useSensorActivity(
  enabled: boolean,
  serverId: string | null,
  contextKey: string,
): ReadonlySet<string> {
  const tag = `${serverId ?? ""}\u0000${contextKey}`;
  const [state, setState] = useState<{ tag: string; keys: ReadonlySet<string> }>({
    tag: "",
    keys: NO_RECENT,
  });

  useEffect(() => {
    if (!enabled || !serverId) return;

    const poller = createSensorActivityPoller({
      serverId,
      fetchActivity: () =>
        apiFetch<MapSensorActivityResponse>(
          `/servers/active/map/sensors/activity?serverId=${encodeURIComponent(serverId)}`,
        ),
      now: () => performance.now(),
      isVisible: () => document.visibilityState === "visible",
      onChange: (keys) => setState({ tag, keys }),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    });

    void poller.poll();
    const interval = setInterval(() => void poller.poll(), SENSOR_ACTIVITY_POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void poller.poll();
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      poller.stop();
      // Drop this context's result so an identical context later cannot revive stale keys.
      setState({ tag: "", keys: NO_RECENT });
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [enabled, serverId, contextKey, tag]);

  return enabled && state.tag === tag ? state.keys : NO_RECENT;
}
