import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import type {
  AutomationBaseSettings,
  MapCoordinateTransform,
  MapDrawingPoint,
  MapDrawingStroke,
  MapOverlaysResponse,
  MapPin,
  MapSensorListResponse,
  MapSensorMarker,
} from "@rusttools/shared";
import { MAP_DRAWING_COLORS, formatProximityRadiusMeters, proximityRadiusPatch, resolveAutomationBaseCoords, resolveProximityRadiusMeters } from "@rusttools/shared";
import { DEFAULT_PROCGEN_LAYERS, type MapProcgenLayers, type ProcgenMapStatus, type ProcgenPath, type ProcgenPrefabPoint } from "@rusttools/shared";
import { MapAutomationBaseOverlay } from "../components/MapAutomationBaseOverlay";
import { MapGridOverlay } from "../components/MapGridOverlay";
import {
  MapDetailPanel,
  type MapSelection,
  type NewSensorInput,
  type SensorPatch,
} from "../components/MapDetailPanel";
import type { MapLayers, MapMonument, MapTeamMember } from "../components/MapOverlay";
import { MapOverlay } from "../components/MapOverlay";
import { MapLayersPanel } from "../components/MapLayersPanel";
import { MapViewport, type MapFocusTarget } from "../components/MapViewport";
import { MapDrawingLayer, type MapAnnotateTool } from "../components/MapDrawingLayer";
import { MapProcgenOverlays } from "../components/MapProcgenOverlays";
import { MapPathsOverlay } from "../components/MapPathsOverlay";
import { MapPrefabOverlay } from "../components/MapPrefabOverlay";
import { Map3DView } from "../components/Map3DView";
import { useWebSocket } from "../hooks/WebSocketProvider";
import { useCan } from "../hooks/usePermissions";
import { useActiveServer } from "../hooks/useActiveServer";
import { apiFetch } from "../lib/api";
import { invalidateApiCache, peekApiCache } from "../lib/api-cache";
import { LastUpdatedLine } from "../components/LastUpdatedLine";
import { sensorLinkSignature } from "../lib/map-sensor-activity";
import { useSensorActivity } from "../lib/use-sensor-activity";
import { demoMapSize, demoMonuments, demoTeam, demoMapTransform, isDemoMode } from "../lib/demo";

interface MapData {
  map: { width?: number; height?: number; imageBase64: string | null };
  transform: MapCoordinateTransform;
  team: MapTeamMember[];
  monuments: MapMonument[];
  /** Server this map belongs to. Absent on old cached payloads; those cannot enable sensors. */
  serverId?: string;
}

/** Sensor list tagged with the active-server epoch it was loaded in. */
interface SensorState {
  epoch: number;
  serverId: string;
  sensors: MapSensorMarker[];
  smartAlarms: { id: string; label: string }[];
}

interface PendingSensorPoint {
  x: number;
  y: number;
  /** Server and epoch the point was placed on; used as the write precondition. */
  serverId: string;
  epoch: number;
}

const NO_SENSORS: MapSensorMarker[] = [];
const NO_ALARMS: { id: string; label: string }[] = [];


function sensorUrl(serverId: string, id?: string): string {
  return `/servers/active/map/sensors${id ? `/${encodeURIComponent(id)}` : ""}?serverId=${encodeURIComponent(serverId)}`;
}

const DEFAULT_LAYERS: MapLayers = {
  team: true,
  monuments: true,
  grid: true,
  base: true,
};

const MAP_DATA_PATH = "/servers/active/map?includeImage=1";
const MAP_OVERLAYS_PATH = "/servers/active/map/overlays";

export function MapPage() {
  const canSwitch = useCan("switch");
  const canAdmin = useCan("admin");
  const { epoch } = useActiveServer();
  const [searchParams, setSearchParams] = useSearchParams();
  const memberParam = searchParams.get("member");
  const [mapImage, setMapImage] = useState<MapData["map"] | null>(null);
  const [team, setTeam] = useState<MapTeamMember[]>([]);
  const [monuments, setMonuments] = useState<MapMonument[]>([]);
  const [transform, setTransform] = useState<MapCoordinateTransform | null>(
    isDemoMode() ? demoMapTransform : null,
  );
  const [layers, setLayers] = useState<MapLayers>(DEFAULT_LAYERS);
  const [procgenLayers, setProcgenLayers] = useState<MapProcgenLayers>(DEFAULT_PROCGEN_LAYERS);
  const [procgenStatus, setProcgenStatus] = useState<ProcgenMapStatus | null>(null);
  const [procgenPaths, setProcgenPaths] = useState<ProcgenPath[]>([]);
  const [procgenPrefabs, setProcgenPrefabs] = useState<ProcgenPrefabPoint[]>([]);
  const [mapViewMode, setMapViewMode] = useState<"2d" | "3d">("2d");
  const [showTeamOverlays, setShowTeamOverlays] = useState(true);
  const [annotateMode, setAnnotateMode] = useState(false);
  const [annotateTool, setAnnotateTool] = useState<MapAnnotateTool>("pen");
  const [selection, setSelection] = useState<MapSelection | null>(null);
  const [focusTarget, setFocusTarget] = useState<MapFocusTarget | null>(null);
  const mapLayoutRef = useRef<HTMLDivElement>(null);
  const lastMemberFocusRef = useRef<string | null>(null);
  const [drawings, setDrawings] = useState<MapDrawingStroke[]>([]);
  const [pins, setPins] = useState<MapPin[]>([]);
  const [pendingPin, setPendingPin] = useState<{ x: number; y: number } | null>(null);
  const [pendingDrawing, setPendingDrawing] = useState<{ points: MapDrawingPoint[] } | null>(null);
  const [drawColor, setDrawColor] = useState<string>(MAP_DRAWING_COLORS[0].value);
  const [pendingDrawingColor, setPendingDrawingColor] = useState<string>(MAP_DRAWING_COLORS[0].value);
  const [followSteamId, setFollowSteamId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [dataFetchedAt, setDataFetchedAt] = useState<number | null>(null);
  const [automationBase, setAutomationBase] = useState<AutomationBaseSettings | null>(null);
  const [setBaseMode, setSetBaseMode] = useState(() => searchParams.get("setBase") === "1");
  const [pendingBasePoint, setPendingBasePoint] = useState<{ x: number; y: number } | null>(null);

  const [sensorState, setSensorState] = useState<SensorState | null>(null);
  const [sensorError, setSensorError] = useState<string | null>(null);
  const [mapIdentity, setMapIdentity] = useState<{ epoch: number; serverId: string } | null>(null);
  const [pendingSensor, setPendingSensor] = useState<PendingSensorPoint | null>(null);
  const [showSensors, setShowSensors] = useState(true);
  /** Epoch for which the map and sensor list named different servers. Never unlocked by a later match. */
  const [mismatchEpoch, setMismatchEpoch] = useState<number | null>(null);
  const epochRef = useRef(epoch);
  epochRef.current = epoch;

  // Synchronously drop everything tied to the previous server in the same render the
  // epoch changes, so no frame shows A's sensors, pending form or selection over B.
  const [seenEpoch, setSeenEpoch] = useState(epoch);
  if (seenEpoch !== epoch) {
    setSeenEpoch(epoch);
    setSensorState(null);
    setSensorError(null);
    setMapIdentity(null);
    setPendingSensor(null);
    setSelection(null);
  }

  // Sensors may be drawn or edited only when the list's server matches the rendered map's.
  const sensorsMatchMap =
    sensorState != null &&
    mapIdentity != null &&
    sensorState.epoch === epoch &&
    mapIdentity.epoch === epoch &&
    sensorState.serverId === mapIdentity.serverId;
  const matchedSensors = sensorsMatchMap ? sensorState.sensors : NO_SENSORS;
  const matchedAlarms = sensorsMatchMap ? sensorState.smartAlarms : NO_ALARMS;
  const visibleSensors = showSensors ? matchedSensors : NO_SENSORS;
  // Both responses name a server and the names differ: the overlay and automation endpoints
  // carry no identity, so nothing on this page can be trusted. Latch for this epoch (a later
  // matching response must not unlock it); a local server change or a reload resets it.
  const idsDiffer =
    sensorState != null &&
    mapIdentity != null &&
    sensorState.epoch === epoch &&
    mapIdentity.epoch === epoch &&
    sensorState.serverId !== mapIdentity.serverId;
  if (idsDiffer && mismatchEpoch !== epoch) setMismatchEpoch(epoch);
  const mapMismatch = mismatchEpoch === epoch;
  // Recent linked-alarm activity: polled only while the sensor layer is shown on a matched,
  // unlatched map and some marker has a saved link. The key restarts the poll (and drops late
  // results) on a server epoch/identity change or any link edit.
  const activityKey = `${epoch}|${sensorState?.serverId ?? ""}|${sensorLinkSignature(matchedSensors)}`;
  const recentAlarmLinks = useSensorActivity(
    !isDemoMode() &&
      !mapMismatch &&
      sensorsMatchMap &&
      showSensors &&
      matchedSensors.some((s) => s.alarmEntityDbId != null),
    sensorState?.serverId ?? null,
    activityKey,
  );
  const canPlaceSensor = sensorsMatchMap && !isDemoMode();
  const activePendingSensor =
    pendingSensor != null &&
    sensorsMatchMap &&
    pendingSensor.epoch === epoch &&
    pendingSensor.serverId === sensorState.serverId
      ? pendingSensor
      : null;

  useEffect(() => {
    let cancelled = false;
    const requestEpoch = epoch;
    void apiFetch<MapSensorListResponse>("/servers/active/map/sensors")
      .then((res) => {
        if (cancelled || epochRef.current !== requestEpoch) return;
        setSensorError(null);
        setSensorState({
          epoch: requestEpoch,
          serverId: res.serverId,
          sensors: res.sensors,
          smartAlarms: res.smartAlarms,
        });
      })
      .catch((err) => {
        if (cancelled || epochRef.current !== requestEpoch) return;
        setSensorState(null);
        setSensorError(err instanceof Error ? err.message : "Sensors unavailable");
      });
    return () => {
      cancelled = true;
    };
  }, [epoch]);

  // On a mismatch, clear the cached map, overlays and settings so a reload starts clean.
  useEffect(() => {
    if (!mapMismatch) return;
    invalidateApiCache(MAP_DATA_PATH);
    invalidateApiCache(MAP_OVERLAYS_PATH);
    invalidateApiCache("/automation-settings");
  }, [mapMismatch]);

  const discardPendingSensor = useCallback(() => {
    setPendingSensor(null);
    setSelection((sel) => (sel?.kind === "pendingSensor" ? null : sel));
  }, []);

  const savePendingSensor = useCallback(
    async (input: NewSensorInput) => {
      if (!activePendingSensor) return;
      const { serverId, epoch: placedEpoch, x, y } = activePendingSensor;
      const created = await apiFetch<MapSensorMarker>(sensorUrl(serverId), {
        method: "POST",
        body: JSON.stringify({ ...input, x, y }),
      });
      // A switch (including A -> B -> A) while the request was in flight: ignore the result.
      if (epochRef.current !== placedEpoch) return;
      setSensorState((prev) =>
        prev && prev.epoch === placedEpoch && prev.serverId === serverId
          ? { ...prev, sensors: [...prev.sensors, created] }
          : prev,
      );
      setPendingSensor(null);
      setShowSensors(true);
      setSelection({ kind: "sensor", sensorId: created.id });
    },
    [activePendingSensor],
  );

  const patchSensor = useCallback(
    async (sensorId: string, patch: SensorPatch) => {
      if (!sensorState || !sensorsMatchMap) return;
      const { serverId, epoch: stateEpoch } = sensorState;
      const updated = await apiFetch<MapSensorMarker>(sensorUrl(serverId, sensorId), {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      if (epochRef.current !== stateEpoch) return;
      setSensorState((prev) =>
        prev && prev.epoch === stateEpoch && prev.serverId === serverId
          ? { ...prev, sensors: prev.sensors.map((s) => (s.id === updated.id ? updated : s)) }
          : prev,
      );
    },
    [sensorState, sensorsMatchMap],
  );

  const deleteSensor = useCallback(
    async (sensorId: string) => {
      if (!sensorState || !sensorsMatchMap) return;
      const { serverId, epoch: stateEpoch } = sensorState;
      await apiFetch(sensorUrl(serverId, sensorId), { method: "DELETE" });
      if (epochRef.current !== stateEpoch) return;
      setSensorState((prev) =>
        prev && prev.epoch === stateEpoch && prev.serverId === serverId
          ? { ...prev, sensors: prev.sensors.filter((s) => s.id !== sensorId) }
          : prev,
      );
      setSelection((sel) => (sel?.kind === "sensor" && sel.sensorId === sensorId ? null : sel));
    },
    [sensorState, sensorsMatchMap],
  );

  useEffect(() => {
    void apiFetch<{ automationBase: AutomationBaseSettings }>("/automation-settings")
      .then((res) => setAutomationBase(res.automationBase))
      .catch(() => setAutomationBase(null));
  }, [epoch]);

  const saveAutomationBase = useCallback(async (patch: Partial<AutomationBaseSettings>) => {
    try {
      const res = await apiFetch<{ automationBase: AutomationBaseSettings }>("/automation-settings", {
        method: "PATCH",
        body: JSON.stringify({ automationBase: patch }),
      });
      invalidateApiCache("/automation-settings");
      setAutomationBase(res.automationBase);
      setLayers((prev) => ({ ...prev, base: true }));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save server base");
    }
  }, []);

  const exitSetBaseMode = useCallback(() => {
    setSetBaseMode(false);
    setPendingBasePoint(null);
    setSelection((sel) => (sel?.kind === "pendingBase" ? null : sel));
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete("setBase");
      return next;
    });
  }, [setSearchParams]);

  const enterSetBaseMode = useCallback(() => {
    setSetBaseMode(true);
    setAnnotateMode(false);
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set("setBase", "1");
      return next;
    });
  }, [setSearchParams]);

  const setServerBaseFromPin = useCallback(
    (pin: MapPin) => {
      void saveAutomationBase({
        mapPinId: pin.id,
        label: pin.label,
        x: pin.x,
        y: pin.y,
      }).then(() => exitSetBaseMode());
    },
    [saveAutomationBase, exitSetBaseMode],
  );

  const confirmPendingBase = useCallback(
    (label: string, radiusMeters: number) => {
      if (!pendingBasePoint) return;
      void saveAutomationBase({
        x: pendingBasePoint.x,
        y: pendingBasePoint.y,
        mapPinId: null,
        label,
        ...proximityRadiusPatch(radiusMeters),
      }).then(() => exitSetBaseMode());
    },
    [pendingBasePoint, saveAutomationBase, exitSetBaseMode],
  );

  const refreshLive = useCallback(async () => {
    if (isDemoMode()) {
      setTeam(demoTeam);
      setDataFetchedAt(Date.now());
      return;
    }

    const live = await apiFetch<{ team: { members: MapTeamMember[] } }>("/servers/active/team");
    setTeam(live.team.members);
    setDataFetchedAt(Date.now());
  }, []);

  const mapImageSrc = useMemo(() => {
    const base64 = mapImage?.imageBase64;
    if (!base64) return null;
    return `data:image/jpeg;base64,${base64}`;
  }, [mapImage?.imageBase64]);

  useEffect(() => {
    type MapPayload = Omit<MapData, "map"> & {
      map: { width: number; height: number; imageBase64: string | null };
    };

    const applyMapData = (
      data: MapPayload,
      overlays: MapOverlaysResponse,
      fetchedAt: number,
    ) => {
      setMapImage(data.map);
      setMapIdentity(
        typeof data.serverId === "string" && data.serverId
          ? { epoch, serverId: data.serverId }
          : null,
      );
      setTransform(data.transform);
      setTeam(data.team);
      setMonuments(data.monuments);
      setDrawings(overlays.drawings);
      setPins(overlays.pins);
      setDataFetchedAt(fetchedAt);
      setError(null);
    };

    // Late responses from a previous epoch (including A -> B -> A) must not apply.
    let cancelled = false;
    const cachedMap = peekApiCache<MapPayload>(MAP_DATA_PATH);
    const cachedOverlays = peekApiCache<MapOverlaysResponse>(MAP_OVERLAYS_PATH);
    if (cachedMap) {
      applyMapData(
        cachedMap.value,
        cachedOverlays?.value ?? { drawings: [], pins: [] },
        cachedMap.fetchedAt,
      );
      setLoading(false);
      // Cached paint is kept, but a payload that cannot name its server must be re-read from
      // the network (the cache would otherwise keep serving it for its whole TTL).
      if (!cachedMap.value.serverId) invalidateApiCache(MAP_DATA_PATH);
    } else {
      setLoading(true);
      setMapImage(null);
    }

    setSelection(null);
    setFocusTarget(null);
    setFollowSteamId(null);
    setRefreshing(true);

    Promise.all([
      apiFetch<MapPayload>(MAP_DATA_PATH),
      apiFetch<MapOverlaysResponse>(MAP_OVERLAYS_PATH).catch(() => ({
        drawings: [],
        pins: [],
      })),
    ])
      .then(([data, overlays]) => {
        if (!cancelled) applyMapData(data, overlays, Date.now());
      })
      .catch((err: Error) => {
        if (!cancelled && !cachedMap) setError(err.message);
      })
      .finally(() => {
        if (cancelled) return;
        setLoading(false);
        setRefreshing(false);
      });

    return () => {
      cancelled = true;
    };
  }, [epoch]);

  const procgenReady = procgenStatus?.parseStatus === "ready";

  useEffect(() => {
    void apiFetch<ProcgenMapStatus>("/servers/active/map/procgen/status")
      .then(setProcgenStatus)
      .catch(() => setProcgenStatus(null));
  }, [epoch]);

  useEffect(() => {
    if (!procgenReady) {
      setProcgenPaths([]);
      setProcgenPrefabs([]);
      return;
    }
    void apiFetch<{ paths: ProcgenPath[] }>("/servers/active/map/procgen/paths")
      .then((res) => setProcgenPaths(res.paths))
      .catch(() => setProcgenPaths([]));
    void apiFetch<{ prefabs: ProcgenPrefabPoint[] }>("/servers/active/map/procgen/prefabs")
      .then((res) => setProcgenPrefabs(res.prefabs))
      .catch(() => setProcgenPrefabs([]));
  }, [procgenReady, epoch]);

  useWebSocket((event, payload) => {
    if (event === "teamChanged") {
      const p = payload as { team?: { members?: MapTeamMember[] } } | null;
      if (p?.team?.members) {
        setTeam(p.team.members);
        setDataFetchedAt(Date.now());
      }
    }
  });

  const toggleLayer = (key: keyof MapLayers) => {
    setLayers((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const toggleProcgenLayer = (key: keyof MapProcgenLayers) => {
    setProcgenLayers((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const deleteDrawing = async (id: string) => {
    try {
      await apiFetch(`/servers/active/map/drawings/${id}`, { method: "DELETE" });
      invalidateApiCache(MAP_OVERLAYS_PATH);
      setDrawings((prev) => prev.filter((d) => d.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete drawing");
    }
  };

  const deletePin = async (id: string) => {
    try {
      await apiFetch(`/servers/active/map/pins/${id}`, { method: "DELETE" });
      invalidateApiCache(MAP_OVERLAYS_PATH);
      invalidateApiCache("/automation-settings");
      setPins((prev) => prev.filter((p) => p.id !== id));
      if (selection?.kind === "pin" && selection.pinId === id) {
        setSelection(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete pin");
    }
  };

  const discardPendingPin = useCallback(() => {
    setPendingPin(null);
    setSelection((sel) => (sel?.kind === "pendingPin" ? null : sel));
  }, []);

  const discardPendingDrawing = useCallback(() => {
    setPendingDrawing(null);
    setSelection((sel) => (sel?.kind === "pendingDrawing" ? null : sel));
  }, []);

  const savePendingPin = useCallback(
    async (label: string, notes: string) => {
      if (!pendingPin) return;
      try {
        const pin = await apiFetch<MapPin>("/servers/active/map/pins", {
          method: "POST",
          body: JSON.stringify({ label, notes, x: pendingPin.x, y: pendingPin.y }),
        });
        invalidateApiCache(MAP_OVERLAYS_PATH);
        invalidateApiCache("/automation-settings");
        setPins((prev) => [...prev, pin]);
        setPendingPin(null);
        setSelection({ kind: "pin", pinId: pin.id });
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to place pin");
      }
    },
    [pendingPin],
  );

  const savePendingDrawing = useCallback(
    async (label: string, color: string) => {
      if (!pendingDrawing) return;
      try {
        const stroke = await apiFetch<MapDrawingStroke>("/servers/active/map/drawings", {
          method: "POST",
          body: JSON.stringify({
            tool: "pen",
            label,
            color,
            width: 3,
            points: pendingDrawing.points,
          }),
        });
        invalidateApiCache(MAP_OVERLAYS_PATH);
        setDrawings((prev) => [...prev, stroke]);
        setPendingDrawing(null);
        setSelection({ kind: "drawing", drawingId: stroke.id });
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to save drawing");
      }
    },
    [pendingDrawing],
  );

  useEffect(() => {
    if (!annotateMode) {
      setPendingPin(null);
      setPendingDrawing(null);
      setSelection((sel) =>
        sel?.kind === "pendingPin" || sel?.kind === "pendingDrawing" ? null : sel,
      );
    }
  }, [annotateMode]);

  useEffect(() => {
    if (annotateTool !== "pin") {
      discardPendingPin();
    }
  }, [annotateTool, discardPendingPin]);

  useEffect(() => {
    if (annotateTool !== "pen") {
      discardPendingDrawing();
    }
  }, [annotateTool, discardPendingDrawing]);

  useEffect(() => {
    if (!annotateMode || annotateTool !== "sensor" || !canSwitch) {
      discardPendingSensor();
    }
  }, [annotateMode, annotateTool, canSwitch, discardPendingSensor]);

  useEffect(() => {
    if (!setBaseMode) return;
    setAnnotateMode(false);
  }, [setBaseMode]);

  useEffect(() => {
    if (annotateMode) {
      setSetBaseMode(false);
      setPendingBasePoint(null);
      setSelection((sel) => (sel?.kind === "pendingBase" ? null : sel));
    }
  }, [annotateMode]);

  useEffect(() => {
    if (!canAdmin && setBaseMode) {
      exitSetBaseMode();
    }
  }, [canAdmin, setBaseMode, exitSetBaseMode]);

  const mapW = mapImage?.width ?? demoMapSize.width;
  const mapH = mapImage?.height ?? demoMapSize.height;
  const teamOnMap = team.length > 0 ? team : isDemoMode() ? demoTeam : [];
  const monumentList = monuments.length > 0 ? monuments : isDemoMode() ? demoMonuments : [];
  const showDemoMap = isDemoMode() && mapImage && !mapImage.imageBase64;
  const onlineCount = teamOnMap.filter((m) => m.isOnline).length;

  const mapTransform = transform ?? demoMapTransform;
  const worldSize = mapTransform.worldSize;
  const mapReady = Boolean(mapImage?.imageBase64 || showDemoMap);

  const resolvedAutomationBase = useMemo(() => {
    if (!automationBase) return null;
    return resolveAutomationBaseCoords(
      automationBase,
      pins.map((p) => ({ id: p.id, x: p.x, y: p.y, label: p.label })),
    );
  }, [automationBase, pins]);

  const setBaseToolbar =
    canAdmin && mapReady ? (
      <button
        type="button"
        className={`btn-secondary${setBaseMode ? " active" : ""}`}
        onClick={() => (setBaseMode ? exitSetBaseMode() : enterSetBaseMode())}
      >
        {setBaseMode ? "Cancel base" : "Set server base"}
      </button>
    ) : null;

  const annotateToolbar =
    canSwitch && mapReady ? (
      <>
        <button
          type="button"
          className={`btn-secondary${annotateMode ? " active" : ""}`}
          onClick={() => setAnnotateMode((v) => !v)}
        >
          {annotateMode ? "Done" : "Annotate"}
        </button>
        {annotateMode && (
          <>
            <button
              type="button"
              className={`btn-secondary${annotateTool === "pen" ? " active" : ""}`}
              onClick={() => setAnnotateTool("pen")}
            >
              Draw
            </button>
            <button
              type="button"
              className={`btn-secondary${annotateTool === "pin" ? " active" : ""}`}
              onClick={() => setAnnotateTool("pin")}
            >
              Pin
            </button>
            <button
              type="button"
              className={`btn-secondary${annotateTool === "sensor" ? " active" : ""}`}
              disabled={!canPlaceSensor}
              title={
                canPlaceSensor
                  ? "Place an HBHF or seismic sensor with its configured range"
                  : "Sensors are unavailable until this server's sensor list has loaded"
              }
              onClick={() => setAnnotateTool("sensor")}
            >
              Sensor
            </button>
            {annotateTool === "pen" && pendingDrawing == null && (
              <div className="map-annotate-colors" role="group" aria-label="Stroke color">
                {MAP_DRAWING_COLORS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    className={`map-drawing-color-swatch${drawColor === option.value ? " active" : ""}`}
                    style={{ background: option.value }}
                    title={option.name}
                    aria-label={option.name}
                    aria-pressed={drawColor === option.value}
                    onClick={() => setDrawColor(option.value)}
                  />
                ))}
              </div>
            )}
          </>
        )}
      </>
    ) : null;

  const followMember = followSteamId
    ? teamOnMap.find((m) => m.steamId === followSteamId)
    : undefined;

  const trackTarget = useMemo(() => {
    if (followMember?.x != null && followMember?.y != null) {
      return { worldX: followMember.x, worldY: followMember.y };
    }
    return null;
  }, [followMember]);

  useEffect(() => {
    if (!memberParam) {
      lastMemberFocusRef.current = null;
      return;
    }
    if (!mapReady) return;

    const match = teamOnMap.find((m) => m.steamId === memberParam);
    if (!match || match.locationKnown === false || match.x == null || match.y == null) return;

    setLayers((prev) => ({ ...prev, team: true }));
    setSelection({ kind: "team", steamId: memberParam });

    if (lastMemberFocusRef.current === memberParam) return;
    lastMemberFocusRef.current = memberParam;

    setFocusTarget({ worldX: match.x, worldY: match.y, nonce: Date.now() });
    requestAnimationFrame(() => {
      mapLayoutRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }, [memberParam, mapReady, teamOnMap]);

  const mapContent = mapMismatch ? (
    <div className="alert alert-error" role="alert">
      <p>
        The map and the sensor list report different servers, so the map is not shown. The active
        server may have changed in another browser tab.
      </p>
      <button type="button" className="btn-secondary" onClick={() => window.location.reload()}>
        Reload map
      </button>
    </div>
  ) :
    mapReady && mapTransform ? (
      <div className="map-layout" ref={mapLayoutRef}>
        <MapLayersPanel
          layers={layers}
          procgenLayers={procgenLayers}
          procgenReady={procgenReady}
          onlineCount={onlineCount}
          teamOnMapCount={teamOnMap.length}
          monumentCount={monumentList.length}
          showTeamOverlays={showTeamOverlays}
          drawings={drawings}
          pins={pins}
          canSwitch={canSwitch}
          onToggleLayer={toggleLayer}
          onToggleProcgenLayer={toggleProcgenLayer}
          onShowTeamOverlaysChange={setShowTeamOverlays}
          onRefresh={() => void refreshLive()}
          onDeletePin={deletePin}
          onDeleteDrawing={deleteDrawing}
          onSelectPin={(pinId) => setSelection({ kind: "pin", pinId })}
          onSelectDrawing={(drawingId) => setSelection({ kind: "drawing", drawingId })}
          resolvedAutomationBase={resolvedAutomationBase}
          onFocusAutomationBase={() => {
            if (!resolvedAutomationBase) return;
            setLayers((prev) => ({ ...prev, base: true }));
            setFocusTarget({
              worldX: resolvedAutomationBase.x,
              worldY: resolvedAutomationBase.y,
              nonce: Date.now(),
            });
          }}
          canEditAutomationBase={canAdmin}
          automationBaseRadiusMeters={resolveProximityRadiusMeters(automationBase ?? undefined)}
          onAutomationBaseRadiusChange={(meters) =>
            void saveAutomationBase(proximityRadiusPatch(meters))
          }
          sensors={matchedSensors}
          recentAlarmLinks={recentAlarmLinks}
          showSensors={showSensors}
          onShowSensorsChange={setShowSensors}
          sensorStatus={
            sensorError
              ? `Sensors unavailable: ${sensorError}`
              : !sensorsMatchMap && !isDemoMode()
                ? "Loading sensors for this server…"
                : null
          }
          onSelectSensor={(sensorId) => {
            const sensor = matchedSensors.find((s) => s.id === sensorId);
            setSelection({ kind: "sensor", sensorId });
            if (sensor) {
              setFocusTarget({ worldX: sensor.x, worldY: sensor.y, nonce: Date.now() });
            }
          }}
        />
        <div className="map-layout-main">
          {mapViewMode === "3d" && procgenReady ? (
            <Map3DView
              key={epoch}
              worldSize={worldSize}
              mapImageSrc={mapImageSrc}
              transform={mapTransform}
              team={teamOnMap}
              monuments={monumentList}
              layers={layers}
              drawings={drawings}
              pins={pins}
              sensors={visibleSensors}
              recentAlarmLinks={recentAlarmLinks}
              expectedServerId={mapIdentity?.epoch === epoch ? mapIdentity.serverId : null}
              showTeamOverlays={showTeamOverlays}
              procgenLayers={procgenLayers}
              procgenPaths={procgenPaths}
              procgenPrefabs={procgenPrefabs}
              automationBase={resolvedAutomationBase}
              selection={selection}
              focusTarget={focusTarget}
              trackTarget={trackTarget}
              onUserPan={() => {
                setFollowSteamId(null);
              }}
              onSelect={setSelection}
            />
          ) : (
          <MapViewport
            width={mapW}
            height={mapH}
            imageSrc={mapImageSrc}
            demo={Boolean(showDemoMap)}
            transform={mapTransform}
            focusTarget={focusTarget}
            trackTarget={trackTarget}
            disablePan={(annotateMode && canSwitch) || (setBaseMode && canAdmin)}
            toolbarExtra={
              <>
                {setBaseToolbar}
                {annotateToolbar}
              </>
            }
            onUserPan={() => {
              setFollowSteamId(null);
            }}
          >
            <MapProcgenOverlays
              width={mapW}
              height={mapH}
              transform={mapTransform}
              layers={procgenLayers}
              procgenReady={procgenReady}
            />
            {layers.grid && (
              <MapGridOverlay width={mapW} height={mapH} transform={mapTransform} />
            )}
            {layers.base && resolvedAutomationBase && (
              <MapAutomationBaseOverlay
                width={mapW}
                height={mapH}
                transform={mapTransform}
                base={resolvedAutomationBase}
              />
            )}
            <MapPathsOverlay
              width={mapW}
              height={mapH}
              transform={mapTransform}
              paths={procgenPaths}
              visible={procgenLayers.paths}
            />
            <MapPrefabOverlay
              width={mapW}
              height={mapH}
              transform={mapTransform}
              prefabs={procgenPrefabs}
              showCaves={procgenLayers.caves}
              showIcebergs={procgenLayers.icebergs}
            />
            <MapOverlay
              width={mapW}
              height={mapH}
              transform={mapTransform}
              team={teamOnMap}
              monuments={monumentList}
              layers={layers}
              selection={selection}
              onSelect={setSelection}
            />
            <MapDrawingLayer
              width={mapW}
              height={mapH}
              transform={mapTransform}
              drawings={drawings}
              pins={pins}
              visible={showTeamOverlays}
              editMode={annotateMode}
              canEdit={canSwitch}
              tool={annotateTool}
              hasPendingPin={pendingPin != null}
              hasPendingDrawing={pendingDrawing != null}
              pendingPin={pendingPin}
              pendingDrawing={pendingDrawing}
              drawColor={drawColor}
              pendingDrawingColor={pendingDrawingColor}
              onPendingPin={(point) => {
                setPendingPin({ x: point.x, y: point.y });
                setSelection({ kind: "pendingPin" });
              }}
              onPendingDrawing={(points) => {
                setPendingDrawing({ points });
                setPendingDrawingColor(drawColor);
                setSelection({ kind: "pendingDrawing" });
              }}
              onSelectPin={(pin) => setSelection({ kind: "pin", pinId: pin.id })}
              onSelectDrawing={(drawing) => setSelection({ kind: "drawing", drawingId: drawing.id })}
              basePickMode={setBaseMode && canAdmin}
              pendingBasePoint={pendingBasePoint}
              onBasePick={(point) => {
                setPendingBasePoint({ x: point.x, y: point.y });
                setSelection({ kind: "pendingBase" });
              }}
              sensors={visibleSensors}
              recentAlarmLinks={recentAlarmLinks}
              selectedSensorId={selection?.kind === "sensor" ? selection.sensorId : null}
              onSelectSensor={(sensor) => setSelection({ kind: "sensor", sensorId: sensor.id })}
              canPlaceSensor={canPlaceSensor}
              hasPendingSensor={activePendingSensor != null}
              pendingSensor={activePendingSensor}
              onPendingSensor={(point) => {
                if (!sensorState) return;
                setPendingSensor({
                  x: point.x,
                  y: point.y,
                  serverId: sensorState.serverId,
                  epoch: sensorState.epoch,
                });
                setSelection({ kind: "pendingSensor" });
              }}
            />
          </MapViewport>
          )}
        </div>
        <MapDetailPanel
          selection={selection}
          monuments={monumentList}
          team={teamOnMap}
          pins={pins}
          drawings={drawings}
          worldSize={worldSize}
          onClose={() => {
            if (selection?.kind === "pendingPin") {
              discardPendingPin();
              return;
            }
            if (selection?.kind === "pendingDrawing") {
              discardPendingDrawing();
              return;
            }
            if (selection?.kind === "pendingBase") {
              exitSetBaseMode();
              return;
            }
            if (selection?.kind === "pendingSensor") {
              discardPendingSensor();
              return;
            }
            setSelection(null);
          }}
          onSelect={setSelection}
          onFollowTeam={(steamId) => {
            setFollowSteamId(steamId);
            setSelection({ kind: "team", steamId });
          }}
          followingSteamId={followSteamId}
          canEditPins={canSwitch}
          onPinUpdated={(pin) => setPins((prev) => prev.map((p) => (p.id === pin.id ? pin : p)))}
          onPinDeleted={deletePin}
          onDrawingUpdated={(drawing) =>
            setDrawings((prev) => prev.map((d) => (d.id === drawing.id ? drawing : d)))
          }
          onDrawingDeleted={deleteDrawing}
          pendingPin={pendingPin}
          pendingDrawing={pendingDrawing}
          pendingDrawingColor={pendingDrawingColor}
          onPendingDrawingColorChange={setPendingDrawingColor}
          onPendingPinSave={(label, notes) => void savePendingPin(label, notes)}
          onPendingPinDiscard={discardPendingPin}
          onPendingDrawingSave={(label, color) => void savePendingDrawing(label, color)}
          onPendingDrawingDiscard={discardPendingDrawing}
          canSetServerBase={canAdmin}
          serverBasePinId={automationBase?.mapPinId ?? null}
          onSetServerBaseFromPin={setServerBaseFromPin}
          pendingBasePoint={pendingBasePoint}
          serverBaseRadiusMeters={resolveProximityRadiusMeters(automationBase ?? undefined)}
          onConfirmPendingBase={(label, radiusMeters) => confirmPendingBase(label, radiusMeters)}
          onDiscardPendingBase={exitSetBaseMode}
          sensors={matchedSensors}
          recentAlarmLinks={recentAlarmLinks}
          smartAlarms={matchedAlarms}
          canEditSensors={canSwitch && sensorsMatchMap && !isDemoMode()}
          pendingSensor={activePendingSensor}
          onSensorSave={patchSensor}
          onSensorDelete={deleteSensor}
          onPendingSensorSave={savePendingSensor}
          onPendingSensorDiscard={discardPendingSensor}
        />
      </div>
    ) : loading ? (
      <p className="muted">Loading map from Rust+ server (this can take up to a minute)...</p>
    ) : error ? (
      <p className="muted">Could not load map: {error}</p>
    ) : (
      <p className="muted">Map image unavailable from the server.</p>
    );

  return (
    <div>
      <header className="page-header">
        <h1>Map</h1>
        <p>Live team positions, monuments, and team annotations.</p>
        <div className="map-view-mode-toggle">
          <button
            type="button"
            className={`btn-secondary${mapViewMode === "2d" ? " active" : ""}`}
            onClick={() => setMapViewMode("2d")}
          >
            2D map
          </button>
          <button
            type="button"
            className={`btn-secondary${mapViewMode === "3d" ? " active" : ""}`}
            disabled={!procgenReady}
            title={procgenReady ? undefined : "Upload a .map file in Settings to enable 3D view"}
            onClick={() => setMapViewMode("3d")}
          >
            3D terrain
          </button>
        </div>
        <LastUpdatedLine
          fetchedAt={dataFetchedAt}
          refreshing={refreshing}
          className="muted map-updated"
        />
      </header>

      {error && <div className="alert alert-error">{error}</div>}

      {setBaseMode && canAdmin && !mapMismatch && (
        <div className="alert alert-info map-set-base-banner">
          Click the map to place the server automation base. The blue zone shows the current proximity radius
          {resolvedAutomationBase
            ? ` (${formatProximityRadiusMeters(resolvedAutomationBase.radiusMeters)})`
            : ""}.{" "}
          <Link to="/automations">Adjust radius in Automations</Link>.
        </div>
      )}

      {mapContent}
    </div>
  );
}
