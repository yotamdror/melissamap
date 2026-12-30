import type { Place } from '../types';

export const PIN_WIDTH = 22;
export const PIN_HEIGHT = 28;

// Anchoring origin-relative Web Mercator coordinates near NYC keeps Float32
// GPU vertex positions sub-centimeter accurate across the entire metro area.
export const PIN_ORIGIN = { lat: 40.7549, lng: -73.984 };

const WGS84_EQUATORIAL_RADIUS_M = 6378137;
const DEG_TO_RAD = Math.PI / 180;

export function latLngToMercator(lat: number, lng: number): [number, number] {
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const mx = (lng + 180) / 360;
  const sinLat = Math.sin(clampedLat * DEG_TO_RAD);
  const my = 0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI);
  return [mx, my];
}

/**
 * Returns a camera center offset from (lat, lng) by (dxPx, dyPx) CSS pixels at
 * the given zoom level. Positive dyPx moves the camera center South (downward)
 * so the target pin appears higher up in the visible area above a bottom sheet.
 */
export function offsetLatLngByPixels(
  lat: number,
  lng: number,
  dxPx: number,
  dyPx: number,
  zoom: number,
): { lat: number; lng: number } {
  const worldPx = 256 * Math.pow(2, zoom);
  const [mx, my] = latLngToMercator(lat, lng);
  const nextMx = mx + dxPx / worldPx;
  const nextMy = Math.max(0.0001, Math.min(0.9999, my + dyPx / worldPx));
  const nextLng = nextMx * 360 - 180;
  const nextLat = (2 * Math.atan(Math.exp((0.5 - nextMy) * 2 * Math.PI)) - Math.PI / 2) / DEG_TO_RAD;
  return { lat: nextLat, lng: nextLng };
}

const [ORIGIN_MX, ORIGIN_MY] = latLngToMercator(PIN_ORIGIN.lat, PIN_ORIGIN.lng);
const DEFAULT_METERS_PER_MERCATOR =
  2 * Math.PI * WGS84_EQUATORIAL_RADIUS_M * Math.cos(PIN_ORIGIN.lat * DEG_TO_RAD);

/**
 * Returns (east, north) Web Mercator offsets relative to PIN_ORIGIN.
 * Positive x = East, positive y = North (matching Google's ENU axes).
 */
export function latLngToOriginMercator(
  lat: number,
  lng: number,
): [number, number] {
  const [mx, my] = latLngToMercator(lat, lng);
  return [mx - ORIGIN_MX, ORIGIN_MY - my];
}

/**
 * Measures the exact meters-per-Mercator-unit scale factor used by Google Maps'
 * CoordinateTransformer.fromLatLngAltitude at PIN_ORIGIN.
 *
 * Since M0 maps local ENU meters (x, y, 0, 1) -> clip space and M1 is anchored
 * deltaLng degrees East of PIN_ORIGIN, col3(M1) - col3(M0) === metersEast * col0(M0)
 * regardless of zoom, tilt, heading, or perspective projection.
 */
export function calibrateMetersPerMercator(
  m0: ArrayLike<number>,
  mEast: ArrayLike<number>,
  deltaLng = 0.01,
): number {
  const c0x = m0[0];
  const c0y = m0[1];
  const c0z = m0[2];
  const c0w = m0[3];
  const denom = c0x * c0x + c0y * c0y + c0z * c0z + c0w * c0w;
  if (!Number.isFinite(denom) || denom < 1e-24) {
    return DEFAULT_METERS_PER_MERCATOR;
  }

  const dx = mEast[12] - m0[12];
  const dy = mEast[13] - m0[13];
  const dz = mEast[14] - m0[14];
  const dw = mEast[15] - m0[15];
  const metersEast = (dx * c0x + dy * c0y + dz * c0z + dw * c0w) / denom;
  const deltaMx = deltaLng / 360;
  const scale = metersEast / deltaMx;

  if (!Number.isFinite(scale) || scale <= 0) {
    return DEFAULT_METERS_PER_MERCATOR;
  }
  return scale;
}

/**
 * Scales the East (col 0) and North (col 1) basis vectors of Google's ENU
 * matrix so the vertex shader can transform origin-relative Mercator coords
 * directly into clip space with zero Earth-radius mismatch.
 */
export function buildMercatorMatrix(
  m0: ArrayLike<number>,
  metersPerMercator: number,
  out: Float32Array,
): Float32Array {
  for (let i = 0; i < 4; i++) {
    out[i] = m0[i] * metersPerMercator;
    out[4 + i] = m0[4 + i] * metersPerMercator;
    out[8 + i] = m0[8 + i];
    out[12 + i] = m0[12 + i];
  }
  return out;
}

export function projectMercatorToScreen(
  dx: number,
  dy: number,
  matrix: ArrayLike<number>,
  cssWidth: number,
  cssHeight: number,
): [number, number] | null {
  const cx = matrix[0] * dx + matrix[4] * dy + matrix[12];
  const cy = matrix[1] * dx + matrix[5] * dy + matrix[13];
  const cw = matrix[3] * dx + matrix[7] * dy + matrix[15];
  if (cw <= 0) return null;

  const ndcX = cx / cw;
  const ndcY = cy / cw;
  return [
    (ndcX * 0.5 + 0.5) * cssWidth,
    (0.5 - ndcY * 0.5) * cssHeight,
  ];
}

export interface PositionedPin<T> {
  item: T;
  dx: number;
  dy: number;
}

/**
 * Two-pass hit test against pins ordered back-to-front (draw order):
 *  1. Direct hit inside a pin's 22x28 visual box, picking the top-most pin.
 *  2. Touch-friendly fallback within touchSlop px of a pin's visual center,
 *     picking the closest pin so mobile taps near a pin still open reliably.
 */
export function hitTestPins<T>(
  pins: readonly PositionedPin<T>[],
  tapX: number,
  tapY: number,
  matrix: ArrayLike<number>,
  cssWidth: number,
  cssHeight: number,
  touchSlop = 10,
): T | null {
  const halfW = PIN_WIDTH / 2;
  const halfH = PIN_HEIGHT / 2;
  const maxDistSq = (Math.max(halfW, halfH) + touchSlop) ** 2;

  let nearest: T | null = null;
  let nearestDistSq = maxDistSq;

  for (let i = pins.length - 1; i >= 0; i--) {
    const pin = pins[i];
    const projected = projectMercatorToScreen(pin.dx, pin.dy, matrix, cssWidth, cssHeight);
    if (!projected) continue;
    const [px, py] = projected;

    // Exact visual pin bounds (bottom tip sits at (px, py)).
    if (tapX >= px - halfW && tapX <= px + halfW && tapY >= py - PIN_HEIGHT && tapY <= py) {
      return pin.item;
    }

    const ddx = tapX - px;
    const ddy = tapY - (py - halfH);
    const distSq = ddx * ddx + ddy * ddy;
    if (distSq < nearestDistSq) {
      nearestDistSq = distSq;
      nearest = pin.item;
    }
  }

  return nearest;
}

/**
 * Orders pins back-to-front:
 *  - Want-to-go draws behind visited pins so visited spots stay crisp on top.
 *  - Higher latitude (north) draws behind lower latitude (south) for natural overlap.
 *  - Selected pin (if any) always draws last on top.
 */
export function sortPinsForDraw(places: readonly Place[], selectedId: string | null): Place[] {
  return [...places].sort((a, b) => {
    const aSel = a.id === selectedId ? 1 : 0;
    const bSel = b.id === selectedId ? 1 : 0;
    if (aSel !== bSel) return aSel - bSel;

    const aVis = a.hasBeenTo ? 1 : 0;
    const bVis = b.hasBeenTo ? 1 : 0;
    if (aVis !== bVis) return aVis - bVis;

    return (b.lat ?? 0) - (a.lat ?? 0);
  });
}
