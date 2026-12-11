import type { MapSensorKind } from "@rusttools/shared";

export interface MapSensorStyle {
  /** Short type name shown in lists, details and marker text. */
  label: string;
  /** Single-glyph icon, so type is not carried by color alone. */
  glyph: string;
  /** Marker + ring color (CSS hex). */
  color: string;
  /** Ring dash pattern in the SVG sense (empty = solid), as a second non-color cue. */
  dashed: boolean;
}

export const MAP_SENSOR_STYLES: Record<MapSensorKind, MapSensorStyle> = {
  hbhf: { label: "HBHF sensor", glyph: "◆", color: "#f97316", dashed: false },
  seismic: { label: "Seismic sensor", glyph: "▲", color: "#d946ef", dashed: true },
};

export function mapSensorStyle(kind: MapSensorKind): MapSensorStyle {
  return MAP_SENSOR_STYLES[kind];
}

/**
 * Stroke widths (px) for the accurate range edge drawn above the marker. They are capped
 * relative to the projected radius so a tiny ring is never swallowed by its own stroke
 * (a stroke centered on r covers r ± width/2, so width stays below r). Geometry is never
 * inflated: a sub-pixel ring stays sub-pixel.
 */
export function sensorEdgeStrokes(ringPx: number) {
  return {
    halo: Math.min(3.5, ringPx * 0.8),
    core: Math.min(1.5, ringPx * 0.4),
  };
}

/**
 * Radius text for labels. Keeps meaningful fractions (0.25, 2.55, 0.043) without trailing
 * zeros: two decimals at 1 m and above, two significant digits below 1 m.
 */
export function formatSensorRadius(radiusMeters: number): string {
  if (!Number.isFinite(radiusMeters)) return "— m";
  const text =
    Math.abs(radiusMeters) >= 1
      ? String(Number(radiusMeters.toFixed(2)))
      : String(Number(radiusMeters.toPrecision(2)));
  return `${text} m`;
}
