import { describe, expect, it } from 'vitest';
import { evaluateTarget } from './evaluate.js';
import {
  computeSkyline,
  decodeSkyline,
  encodeSkyline,
  localSunTimes,
  packSkyline,
  skylineAltAt,
  sunClearOf,
} from './skyline.js';
import { loadRealConfig } from './test-config.js';
import { HOUR, T0, makeForecast } from './testing.js';

const config = loadRealConfig();
const at = { lat: 56.8, lon: -5.0 };
const flat = packSkyline(new Array(360).fill(0));
/** A glen running east to west: hills 15° up to the south, 10° to the north. */
const glen = packSkyline(
  Array.from({ length: 360 }, (_, az) => (az > 90 && az < 270 ? 15 : az > 270 || az < 90 ? 10 : 2)),
);

describe('skylines', () => {
  it('packs to fifths of a degree and back, and survives text', () => {
    const s = packSkyline([1.1, -0.5, 30]);
    expect(skylineAltAt(s, 0)).toBeCloseTo(1.2, 5);
    expect(skylineAltAt(s, 1)).toBeCloseTo(-0.4, 5);
    expect(skylineAltAt(s, 2)).toBeCloseTo(25.4, 5); // the top of the range
    expect(skylineAltAt(s, 0.5)).toBeCloseTo(0.4, 5);
    expect(Array.from(decodeSkyline(encodeSkyline(glen)))).toEqual(Array.from(glen));
  });

  it('works out a skyline from terrain', () => {
    // A ridge 600 m high, 3 km south: about 11° up.
    const ground = (lat: number) =>
      (at.lat - lat) * 111.2 > 3 && (at.lat - lat) * 111.2 < 3.5 ? 600 : 10;
    const s = computeSkyline(at.lat, at.lon, ground, { maxKm: 20 });
    expect(skylineAltAt(s, 180)).toBeGreaterThan(9);
    expect(skylineAltAt(s, 180)).toBeLessThan(12);
    expect(Math.abs(skylineAltAt(s, 0))).toBeLessThan(0.5);
  });

  it('knows the winter sun never clears the south side of a deep glen', () => {
    const dayStart = Date.UTC(2026, 11, 21, 0);
    const open = localSunTimes(flat, at.lat, at.lon, dayStart);
    expect(open.first).not.toBeNull();
    expect(localSunTimes(glen, at.lat, at.lon, dayStart)).toEqual({ first: null, last: null });
    // In June it does, but later and earlier than on open ground.
    const june = Date.UTC(2026, 5, 21, 0);
    const o = localSunTimes(flat, at.lat, at.lon, june);
    const g = localSunTimes(glen, at.lat, at.lon, june);
    expect(g.first!).toBeGreaterThan(o.first!);
    expect(g.last!).toBeLessThan(o.last!);
    expect(sunClearOf(glen, 20, 180)).toBeCloseTo(5, 1);
  });

  it('gates dramatic light when the sun is behind the hills', () => {
    const f = makeForecast({
      surface: {
        cloudCover: 55,
        cloudCoverLow: 30,
        precipitation: 0,
        showers: 0.5,
        visibility: 30_000,
      },
      surfaceBefore: { showers: 1 },
      levels: [
        { heightM: 100, t: 6, rh: 70, wind: 20 },
        { heightM: 1500, t: -2, rh: 50, wind: 40 },
      ],
    });
    const w = { start: T0 + 3 * HOUR, end: T0 + 6 * HOUR }; // mid-morning in December
    const target = { id: 'g', name: 'Glen', altitudeM: 50, ...at };
    const opts = { now: T0 - 12 * HOUR };
    const open = evaluateTarget([f], w, { ...target, skyline: flat }, 'dramatic', config, opts);
    const inGlen = evaluateTarget([f], w, { ...target, skyline: glen }, 'dramatic', config, opts);
    const without = evaluateTarget([f], w, target, 'dramatic', config, opts);
    expect(open.verdict).not.toBe('no');
    expect(inGlen.verdict).toBe('no');
    expect(without.verdict).toBe(open.verdict);
  });
});
