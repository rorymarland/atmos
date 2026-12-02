/**
 * Skylines: how high the hills stand all the way round a place, one value per degree of
 * bearing in fifths of a degree (−25.6° to +25.4°, plenty for the UK). Worked out once per
 * hill and zone from terrain (by the alerts service), they tell when the sun is really up at
 * a place, not just above a flat horizon.
 */
import { skyAt } from './astro.js';
import { buildPanorama } from './panorama.js';

/** Fifths of a degree per unit. */
export const SKYLINE_UNIT = 0.2;
/** Change when the way skylines are worked out changes, so they're redone. */
export const SKYLINE_VERSION = 1;

/** The skyline's height at a bearing, degrees, between the whole degrees stored. */
export function skylineAltAt(skyline: Int8Array, azDeg: number): number {
  const a = ((azDeg % 360) + 360) % 360;
  const i = Math.floor(a);
  const f = a - i;
  return (skyline[i % 360]! * (1 - f) + skyline[(i + 1) % 360]! * f) * SKYLINE_UNIT;
}

/** Packs a skyline (degrees per whole bearing) into its stored form. */
export function packSkyline(degrees: ArrayLike<number>): Int8Array {
  const out = new Int8Array(360);
  for (let i = 0; i < 360; i++) {
    const v = Math.round((degrees[i] ?? 0) / SKYLINE_UNIT);
    out[i] = Math.max(-128, Math.min(127, v));
  }
  return out;
}

/** As text (base64), for JSON. */
export function encodeSkyline(s: Int8Array): string {
  let bin = '';
  for (const b of new Uint8Array(s.buffer, s.byteOffset, s.byteLength))
    bin += String.fromCharCode(b);
  return btoa(bin);
}
export function decodeSkyline(text: string): Int8Array {
  const bin = atob(text);
  const out = new Int8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = (bin.charCodeAt(i) << 24) >> 24;
  return out;
}

/**
 * Works out a place's skyline from terrain: rays every degree out to 100 km, with the same
 * curve and refraction maths as the panorama.
 */
export function computeSkyline(
  lat: number,
  lon: number,
  ground: (lat: number, lon: number, km: number) => number | null,
  options: { eyeM?: number; resolutionKm?: (km: number) => number; maxKm?: number } = {},
): Int8Array {
  const p = buildPanorama({
    lat,
    lon,
    ground,
    stepDeg: 1,
    maxKm: options.maxKm ?? 100,
    ...(options.eyeM !== undefined ? { eyeM: options.eyeM } : {}),
    ...(options.resolutionKm ? { resolutionKm: options.resolutionKm } : {}),
  });
  // Nothing found (all sea, say) counts as a level horizon.
  return packSkyline(Array.from(p.skyline, (a) => (a <= -89 ? 0 : a)));
}

/** How far the sun's centre stands above the skyline, degrees (negative: hidden). */
export function sunClearOf(skyline: Int8Array, sunAltDeg: number, sunAzDeg: number): number {
  return sunAltDeg - skylineAltAt(skyline, sunAzDeg);
}

/**
 * When the sun first clears the hills and when it goes behind them for the last time, for a
 * day starting at `dayStart`, to the nearest five minutes. Null for either if it doesn't.
 */
export function localSunTimes(
  skyline: Int8Array,
  lat: number,
  lon: number,
  dayStart: number,
): { first: number | null; last: number | null } {
  let first: number | null = null;
  let last: number | null = null;
  for (let t = dayStart; t < dayStart + 86_400_000; t += 300_000) {
    const s = skyAt(t, lat, lon);
    if (s.sunAltDeg < -1) continue;
    if (sunClearOf(skyline, s.sunAltDeg, s.sunAzDeg) > 0) {
      first ??= t;
      last = t;
    }
  }
  return { first, last };
}
