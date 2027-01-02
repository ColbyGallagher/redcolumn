import { normalizeNumberText } from '@nb/i18n';
import { formatLength, parseLength, typedLengthUnit, type LengthUnit, type Scale } from './scale.ts';
import type { Pt } from './measure.ts';

/**
 * A page's elevation reference level (datum): a line on the drawing whose real-world elevation is
 * known (typically 0.00). Elevations are measured perpendicular to this line along `up` (positive
 * above, negative below).
 */
export interface ElevationDatum {
  /** A point on the reference datum line, in page space (PDF points, y down). */
  origin: readonly [number, number];
  /**
   * Unit vector in page space pointing in the positive ("up") elevation direction.
   * For a standard horizontal datum line on a y-down page, this is `[0, -1]`.
   */
  up: readonly [number, number];
  /** Known elevation at the datum line, in meters (e.g. `0` for 0.00, `5` for +5.00 m). */
  elevation: number;
  /** Endpoints of the reference line in page space, used to display the datum guide. */
  line?: readonly [readonly [number, number], readonly [number, number]];
}

/** Builds an elevation datum from two points on a reference line and its elevation in meters. */
export function elevationDatumFromLine(p0: Pt, p1: Pt, elevationMeters: number): ElevationDatum {
  const dx = p1[0] - p0[0];
  const dy = p1[1] - p0[1];
  const len = Math.hypot(dx, dy);
  let ux = 0;
  let uy = -1;
  if (len >= 1e-6) {
    ux = -dy / len;
    uy = dx / len;
    // Prefer pointing upward on the page (negative y in y-down space); for a vertical line, point right.
    if (uy > 1e-9 || (Math.abs(uy) <= 1e-9 && ux < 0)) {
      ux = -ux;
      uy = -uy;
    }
    if (Math.abs(ux) < 1e-9) {
      ux = 0;
      uy = -1;
    } else if (Math.abs(uy) < 1e-9) {
      ux = 1;
      uy = 0;
    }
  }
  return {
    origin: [(p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2],
    up: [ux, uy],
    elevation: elevationMeters,
    line: [
      [p0[0], p0[1]],
      [p1[0], p1[1]],
    ],
  };
}

/** Elevation (in meters) at `point` relative to `datum`, respecting separate Y scales when present. */
export function elevationAt(point: Pt, datum: ElevationDatum, metersPerPoint: number, yMetersPerPoint?: number): number {
  const distPts = (point[0] - datum.origin[0]) * datum.up[0] + (point[1] - datum.origin[1]) * datum.up[1];
  const yMpp = yMetersPerPoint !== undefined && yMetersPerPoint > 0 ? yMetersPerPoint : metersPerPoint;
  const mppAlongUp = Math.hypot(datum.up[0] * metersPerPoint, datum.up[1] * yMpp);
  return datum.elevation + distPts * mppAlongUp;
}

/** Formats an elevation (meters) with CAD sign convention: `+3.50 m`, `-1.25 m`, or `±0.00 m`. */
export function formatElevation(meters: number, scale: Scale): string {
  const magnitude = formatLength(Math.abs(meters), scale);
  if (!/[1-9]/.test(magnitude)) return `±${magnitude}`;
  return meters > 0 ? `+${magnitude}` : `-${magnitude}`;
}

const MAX_SIGNED_LENGTH = 64;

/**
 * Parses a signed length (positive, negative, or zero) into `unit`s. Accepts `+5.00`, `-2.5`,
 * `0`, `±0.00`, `-10'-6"`, `+12' 3 1/2"`, `500mm`, etc.
 */
export function parseSignedLength(text: string, unit: LengthUnit): number | null {
  if (text.length > MAX_SIGNED_LENGTH) return null;
  let raw = text.trim();
  if (!raw) return null;
  let sign = 1;
  if (raw.startsWith('±')) {
    raw = raw.slice(1).trim();
  } else if (raw.startsWith('+')) {
    raw = raw.slice(1).trim();
  } else if (raw.startsWith('-')) {
    sign = -1;
    raw = raw.slice(1).trim();
  }
  if (!raw) return null;
  const positive = parseLength(raw, unit);
  if (positive !== null) return sign * positive;
  // parseLength rejects zero; accept explicit zero forms like `0`, `0.00`, `0 m`, `0'-0"`, `0"`
  // by replacing zero runs with `1` and letting parseLength validate the units and syntax.
  const normalized = normalizeNumberText(raw)
    .toLowerCase()
    .replace(/[“”″]/g, '"')
    .replace(/[‘’′]/g, "'");
  if (!/[1-9]/.test(normalized) && normalized.includes('0')) {
    const probe = normalized.replace(/0+(?:\.0+)?/g, '1');
    if (parseLength(probe, unit) !== null) return 0;
  }
  return null;
}

/** The unit named in a signed length string (e.g. `ft` from `-10'-6"`, `mm` from `+500mm`), or null. */
export function typedSignedLengthUnit(text: string): LengthUnit | null {
  if (text.length > MAX_SIGNED_LENGTH) return null;
  let raw = text.trim();
  if (raw.startsWith('±') || raw.startsWith('+') || raw.startsWith('-')) raw = raw.slice(1).trim();
  if (!raw) return null;
  const direct = typedLengthUnit(raw);
  if (direct) return direct;
  const normalized = normalizeNumberText(raw);
  if (/^0/.test(normalized)) {
    return typedLengthUnit(normalized.replace(/0+(?:\.0+)?/g, '1'));
  }
  return null;
}
