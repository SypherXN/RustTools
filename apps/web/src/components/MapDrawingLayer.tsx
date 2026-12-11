import { useCallback, useEffect, useRef, useState } from "react";
import type { MapCoordinateTransform, MapDrawingPoint, MapDrawingStroke, MapPin, MapSensorMarker } from "@rusttools/shared";
import { worldLengthToMapPixels, worldToMapPixel } from "@rusttools/shared";
import { formatSensorRadius, mapSensorStyle, sensorEdgeStrokes } from "../lib/map-sensor-style";
import { isSensorAlarmRecent, SENSOR_RECENT_BADGE } from "../lib/map-sensor-activity";

const NO_RECENT_LINKS: ReadonlySet<string> = new Set();
const RECENT_COLOR = "#fde047";

export type MapAnnotateTool = "pen" | "pin" | "sensor";

/** Diamond (HBHF) or triangle (seismic) outline around a pixel center, so type is not color-only. */
function sensorShapePoints(kind: MapSensorMarker["kind"], x: number, y: number): string {
  if (kind === "hbhf") {
    return `${x},${y - 10} ${x + 10},${y} ${x},${y + 10} ${x - 10},${y}`;
  }
  return `${x},${y - 10} ${x + 10},${y + 8} ${x - 10},${y + 8}`;
}

interface MapDrawingLayerProps {
  width: number;
  height: number;
  transform: MapCoordinateTransform;
  drawings: MapDrawingStroke[];
  pins: MapPin[];
  visible: boolean;
  editMode: boolean;
  canEdit: boolean;
  tool: MapAnnotateTool;
  hasPendingPin: boolean;
  hasPendingDrawing: boolean;
  pendingPin?: { x: number; y: number } | null;
  pendingDrawing?: { points: MapDrawingPoint[] } | null;
  drawColor: string;
  pendingDrawingColor: string;
  onPendingPin?: (point: MapDrawingPoint) => void;
  onPendingDrawing?: (points: MapDrawingPoint[]) => void;
  onSelectPin?: (pin: MapPin) => void;
  onSelectDrawing?: (drawing: MapDrawingStroke) => void;
  /** Click map to pick server automation base (admin). */
  basePickMode?: boolean;
  pendingBasePoint?: { x: number; y: number } | null;
  onBasePick?: (point: MapDrawingPoint) => void;
  /** Sensors for this map's server only; drawn independently of the annotation toggle. */
  sensors?: MapSensorMarker[];
  /** Marker + alarm keys with a recent rise (see `markerAlarmKey`); matching sensors are possible sources. */
  recentAlarmLinks?: ReadonlySet<string>;
  selectedSensorId?: string | null;
  onSelectSensor?: (sensor: MapSensorMarker) => void;
  /** Sensor placement is allowed only when the sensor list matches the rendered map's server. */
  canPlaceSensor?: boolean;
  hasPendingSensor?: boolean;
  pendingSensor?: { x: number; y: number } | null;
  onPendingSensor?: (point: MapDrawingPoint) => void;
}

function pixelToWorld(
  px: number,
  py: number,
  transform: MapCoordinateTransform,
): MapDrawingPoint {
  const { imageHeight, oceanMargin, worldSize } = transform;
  const scale = (transform.imageWidth - oceanMargin * 2) / worldSize;
  return {
    x: (px - oceanMargin) / scale,
    y: (imageHeight - oceanMargin - py) / scale,
  };
}

function eventToWorld(
  e: React.PointerEvent,
  svg: SVGSVGElement,
  width: number,
  height: number,
  transform: MapCoordinateTransform,
): MapDrawingPoint {
  const rect = svg.getBoundingClientRect();
  const scaleX = width / rect.width;
  const scaleY = height / rect.height;
  const px = (e.clientX - rect.left) * scaleX;
  const py = (e.clientY - rect.top) * scaleY;
  return pixelToWorld(px, py, transform);
}

function strokePointsToSvg(
  points: MapDrawingPoint[],
  transform: MapCoordinateTransform,
): string {
  return points
    .map((p) => worldToMapPixel(p.x, p.y, transform))
    .map((p) => `${p.x},${p.y}`)
    .join(" ");
}

function labelAnchor(points: MapDrawingPoint[]): MapDrawingPoint {
  if (points.length === 0) return { x: 0, y: 0 };
  const mid = Math.floor(points.length / 2);
  return points[mid] ?? points[0]!;
}

export function MapDrawingLayer({
  width,
  height,
  transform,
  drawings,
  pins,
  visible,
  editMode,
  canEdit,
  tool,
  hasPendingPin,
  hasPendingDrawing,
  pendingPin,
  pendingDrawing,
  drawColor,
  pendingDrawingColor,
  onPendingPin,
  onPendingDrawing,
  onSelectPin,
  onSelectDrawing,
  basePickMode = false,
  pendingBasePoint,
  onBasePick,
  sensors = [],
  recentAlarmLinks = NO_RECENT_LINKS,
  selectedSensorId = null,
  onSelectSensor,
  canPlaceSensor = false,
  hasPendingSensor = false,
  pendingSensor,
  onPendingSensor,
}: MapDrawingLayerProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [draft, setDraft] = useState<MapDrawingPoint[]>([]);

  // The layer stays mounted for sensors alone; ordinary markup (drawings, pins, their pending
  // marks and tools) must keep its old rule of rendering only while annotations are visible.
  const ordinary = visible || basePickMode;
  const canInteract = editMode && canEdit;
  const penActive = ordinary && canInteract && tool === "pen" && !hasPendingDrawing;
  const pinActive = ordinary && canInteract && tool === "pin" && !hasPendingPin;
  const sensorActive = canInteract && canPlaceSensor && tool === "sensor" && !hasPendingSensor;
  const baseActive = basePickMode && !pendingBasePoint;

  useEffect(() => {
    if (!editMode || tool !== "pen") {
      setDraft([]);
    }
  }, [editMode, tool]);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (!penActive) return;
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      const svg = svgRef.current;
      if (!svg) return;
      setDraft([eventToWorld(e, svg, width, height, transform)]);
    },
    [penActive, width, height, transform],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent) => {
      if (!penActive || draft.length === 0) return;
      e.stopPropagation();
      const svg = svgRef.current;
      if (!svg) return;
      const world = eventToWorld(e, svg, width, height, transform);
      setDraft((prev) => [...prev, world]);
    },
    [penActive, draft.length, width, height, transform],
  );

  const finishStroke = useCallback(() => {
    if (draft.length < 2) {
      setDraft([]);
      return;
    }
    const points = draft;
    setDraft([]);
    onPendingDrawing?.(points);
  }, [draft, onPendingDrawing]);

  const handleMapClick = useCallback(
    (e: React.PointerEvent) => {
      if (!pinActive && !baseActive && !sensorActive) return;
      e.stopPropagation();
      const svg = svgRef.current;
      if (!svg) return;
      const point = eventToWorld(e, svg, width, height, transform);
      if (baseActive) {
        onBasePick?.(point);
        return;
      }
      if (sensorActive) {
        onPendingSensor?.(point);
        return;
      }
      onPendingPin?.(point);
    },
    [pinActive, baseActive, sensorActive, width, height, transform, onPendingPin, onBasePick, onPendingSensor],
  );

  const clickPlacing = pinActive || baseActive || sensorActive;
  // Keep the surface mounted for sensors, a pending sensor mark, or an active sensor tool
  // (placing the first sensor with annotations hidden and zero sensors saved).
  if (!visible && !basePickMode && sensors.length === 0 && !pendingSensor && !sensorActive) return null;

  return (
    <div className="map-drawing-wrap">
      <svg
        ref={svgRef}
        className={`map-drawing-layer${penActive || clickPlacing ? " editable" : ""}`}
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        onPointerDown={penActive ? handlePointerDown : clickPlacing ? handleMapClick : undefined}
        onPointerMove={penActive ? handlePointerMove : undefined}
        onPointerUp={penActive ? finishStroke : undefined}
        onPointerLeave={penActive ? finishStroke : undefined}
      >
        {ordinary && drawings.map((stroke) => {
          const pts = strokePointsToSvg(stroke.points, transform);
          const labelPoint = stroke.label ? labelAnchor(stroke.points) : null;
          const labelPixel = labelPoint ? worldToMapPixel(labelPoint.x, labelPoint.y, transform) : null;
          return (
            <g key={stroke.id}>
              <polyline
                points={pts}
                fill="none"
                stroke={stroke.color}
                strokeWidth={stroke.width}
                strokeLinecap="round"
                strokeLinejoin="round"
                pointerEvents="stroke"
                style={{ cursor: penActive || clickPlacing ? "crosshair" : "pointer" }}
                onPointerDown={(e) => {
                  // While a placement tool is active the event bubbles to the svg so a
                  // pin, sensor or base can be placed on top of an existing drawing.
                  if (penActive || clickPlacing) return;
                  e.stopPropagation();
                  onSelectDrawing?.(stroke);
                }}
              />
              {labelPixel && (
                <text
                  x={labelPixel.x + 6}
                  y={labelPixel.y - 6}
                  fontSize={11}
                  fill={stroke.color}
                  stroke="#0f1419"
                  strokeWidth={3}
                  paintOrder="stroke"
                  pointerEvents="none"
                >
                  {stroke.label}
                </text>
              )}
            </g>
          );
        })}
        {ordinary && draft.length > 1 && (
          <polyline
            points={strokePointsToSvg(draft, transform)}
            fill="none"
            stroke={drawColor}
            strokeWidth={3}
            strokeLinecap="round"
            pointerEvents="none"
          />
        )}
        {ordinary && pendingDrawing && (
          <polyline
            points={strokePointsToSvg(pendingDrawing.points, transform)}
            fill="none"
            stroke={pendingDrawingColor}
            strokeWidth={3}
            strokeLinecap="round"
            strokeDasharray="6 4"
            pointerEvents="none"
          />
        )}
        {ordinary && pendingPin && (
          <g className="map-pin-marker map-pin-marker-pending" pointerEvents="none">
            {(() => {
              const { x, y } = worldToMapPixel(pendingPin.x, pendingPin.y, transform);
              return <circle cx={x} cy={y} r={8} fill="#eab308" stroke="#fff" strokeWidth={2} opacity={0.85} />;
            })()}
          </g>
        )}
        {pendingSensor && (
          <g className="map-sensor-pending" pointerEvents="none">
            {(() => {
              const { x, y } = worldToMapPixel(pendingSensor.x, pendingSensor.y, transform);
              return (
                <>
                  <circle cx={x} cy={y} r={12} fill="none" stroke="#fff" strokeWidth={2} strokeDasharray="4 3" />
                  <circle cx={x} cy={y} r={3} fill="#fff" />
                </>
              );
            })()}
          </g>
        )}
        {ordinary && pendingBasePoint && (
          <g className="map-automation-base-pending" pointerEvents="none">
            {(() => {
              const { x, y } = worldToMapPixel(pendingBasePoint.x, pendingBasePoint.y, transform);
              return (
                <>
                  <circle cx={x} cy={y} r={10} fill="none" stroke="#38bdf8" strokeWidth={2} opacity={0.9} />
                  <circle cx={x} cy={y} r={4} fill="#38bdf8" stroke="#fff" strokeWidth={1.5} />
                </>
              );
            })()}
          </g>
        )}
        {sensors.map((sensor) => {
          if (!Number.isFinite(sensor.radiusMeters) || sensor.radiusMeters <= 0) return null;
          const style = mapSensorStyle(sensor.kind);
          const { x, y } = worldToMapPixel(sensor.x, sensor.y, transform);
          const ringPx = worldLengthToMapPixels(sensor.radiusMeters, transform);
          const alarmRecent = isSensorAlarmRecent(sensor, recentAlarmLinks);
          return (
            <circle
              key={`ring-${sensor.id}`}
              className="map-sensor-range"
              cx={x}
              cy={y}
              r={ringPx}
              fill={style.color}
              fillOpacity={alarmRecent ? 0.22 : 0.08}
              stroke={style.color}
              strokeWidth={2}
              strokeDasharray={style.dashed ? "8 5" : undefined}
              pointerEvents="none"
            />
          );
        })}
        {sensors.map((sensor) => {
          const style = mapSensorStyle(sensor.kind);
          const { x, y } = worldToMapPixel(sensor.x, sensor.y, transform);
          const selected = selectedSensorId === sensor.id;
          const alarmRecent = isSensorAlarmRecent(sensor, recentAlarmLinks);
          return (
            <g
              key={sensor.id}
              className={`map-sensor-marker${alarmRecent ? " map-sensor-alarm-recent" : ""}`}
              role="button"
              aria-label={`${style.label}: ${sensor.label}, ${formatSensorRadius(sensor.radiusMeters)}${alarmRecent ? ", linked alarm triggered recently, possible source" : ""}`}
              onPointerDown={(e) => {
                if (penActive || clickPlacing) return;
                e.stopPropagation();
                onSelectSensor?.(sensor);
              }}
              style={{ cursor: penActive || clickPlacing ? "crosshair" : "pointer", pointerEvents: "auto" }}
            >
              {alarmRecent && (
                <polygon
                  points={sensorShapePoints(sensor.kind, x, y)}
                  fill="none"
                  stroke={RECENT_COLOR}
                  strokeWidth={7}
                  strokeLinejoin="round"
                />
              )}
              <polygon
                points={sensorShapePoints(sensor.kind, x, y)}
                fill={style.color}
                stroke="#fff"
                strokeWidth={selected ? 3 : 1.5}
              />
              <text
                x={x + 14}
                y={y + 4}
                fontSize={11}
                fill="#fff"
                stroke="#0f1419"
                strokeWidth={3}
                paintOrder="stroke"
                pointerEvents="none"
              >
                {`${alarmRecent ? "⚠ " : ""}${style.glyph} ${sensor.kind === "hbhf" ? "HBHF" : "Seismic"} · ${sensor.label} · ${formatSensorRadius(sensor.radiusMeters)}${alarmRecent ? ` · ${SENSOR_RECENT_BADGE}` : ""}`}
              </text>
            </g>
          );
        })}
        {sensors.map((sensor) => {
          // Accurate-radius edge drawn above the marker glyph: a small range (e.g. 10 m at
          // 0.25 px/m is 2.5 px) would otherwise sit entirely behind the 10 px glyph.
          if (!Number.isFinite(sensor.radiusMeters) || sensor.radiusMeters <= 0) return null;
          const style = mapSensorStyle(sensor.kind);
          const { x, y } = worldToMapPixel(sensor.x, sensor.y, transform);
          const ringPx = worldLengthToMapPixels(sensor.radiusMeters, transform);
          const edge = sensorEdgeStrokes(ringPx);
          const alarmRecent = isSensorAlarmRecent(sensor, recentAlarmLinks);
          return (
            <g key={`edge-${sensor.id}`} className="map-sensor-range-edge" pointerEvents="none">
              <circle
                cx={x}
                cy={y}
                r={ringPx}
                fill="none"
                stroke={alarmRecent ? RECENT_COLOR : "#0f1419"}
                strokeWidth={edge.halo}
                opacity={alarmRecent ? 1 : 0.85}
              />
              <circle
                cx={x}
                cy={y}
                r={ringPx}
                fill="none"
                stroke="#fff"
                strokeWidth={edge.core}
                strokeDasharray={style.dashed && ringPx >= 12 ? "4 3" : undefined}
              />
            </g>
          );
        })}
        {ordinary &&
          pins.map((pin) => {
          const { x, y } = worldToMapPixel(pin.x, pin.y, transform);
          return (
            <g
              key={pin.id}
              className="map-pin-marker"
              onPointerDown={(e) => {
                if (clickPlacing) return;
                e.stopPropagation();
                onSelectPin?.(pin);
              }}
              style={{ cursor: clickPlacing ? "crosshair" : "pointer", pointerEvents: "auto" }}
            >
              <circle cx={x} cy={y} r={8} fill="#eab308" stroke="#fff" strokeWidth={2} />
              <text x={x + 10} y={y + 4} fontSize={11} fill="#fff" pointerEvents="none">
                {pin.label}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
