import { describe, expect, it } from 'vitest';
import type { Hill, ModelForecast, Zone } from '@atmos/engine';
import { loadRealConfig } from '../../../packages/engine/src/test-config';
import { T0, inversionMorning, makeForecast } from '../../../packages/engine/src/testing';
import type { SiteData } from './check';
import { Outlook } from './outlook';

const config = loadRealConfig();
const zones: Zone[] = [
  { id: 'z0', name: 'Callander', nation: 'scotland', forecastPoint: { lat: 56.24, lon: -4.21 } },
];
const hill = (number: number, metres: number): Hill => ({
  number,
  name: `Hill ${number}`,
  lat: 56.26,
  lon: -4.21,
  metres,
  lists: 1,
  zone: 0,
  nations: ['scotland'],
});
const data = {
  hills: new Map([hill(1, 879), hill(2, 600), hill(9, 400)].map((h) => [h.number, h])),
  // Hill 9 is only in the search data: not scored.
  listNumbers: new Set([1, 2]),
  placeNumbers: new Map(),
  zones,
  config,
  waters: null,
} as unknown as SiteData;

const inversion = (): ModelForecast => ({
  ...makeForecast({ ...inversionMorning, hoursBefore: 96, hoursAfter: 140 }),
  model: 'ukmo_seamless',
});

function setup(models: () => ModelForecast[] = () => [inversion()]) {
  let version = 'v1';
  let loads = 0;
  const clock = { t: T0 };
  const o = new Outlook({
    data: async () => {
      loads++;
      return data;
    },
    forecastsFor: () => ({ models: models(), horizon: {} }),
    version: () => version,
    now: () => clock.t,
  });
  return { o, clock, loads: () => loads, setVersion: (v: string) => (version = v) };
}

describe('the outlook', () => {
  it('scores the listed hills for five days, keeping only Go and Maybe', async () => {
    const s = setup();
    await s.o.refresh();
    const out = s.o.get()!;
    expect(out.places).toBe(2);
    expect(out.days).toHaveLength(5);
    expect(out.days[0]!.date).toBe('2026-12-01');
    const inv = out.days[0]!.conditions['inversion']!;
    const entries = Object.values(inv).flat();
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every(([n, v, score]) => [1, 2].includes(n) && v <= 1 && score <= 100)).toBe(
      true,
    );
    expect(out.labels['inversion']).toBeTruthy();
    expect(out.labels['aurora']).toBeUndefined();
    // Best first within each part of the day.
    for (const list of Object.values(inv)) {
      const gos = list.filter((e) => e[1] === 0);
      expect(gos.map((e) => e[2])).toEqual([...gos.map((e) => e[2])].sort((a, b) => b - a));
    }
    expect(s.o.gzipped()!.etag).toMatch(/^"ol-/);
  });

  it('only works it out again when the forecasts change, and not too often', async () => {
    const s = setup();
    await s.o.refresh();
    await s.o.refresh();
    expect(s.loads()).toBe(1);
    s.setVersion('v2');
    await s.o.refresh();
    expect(s.loads()).toBe(1);
    s.clock.t += 16 * 60_000;
    await s.o.refresh();
    expect(s.loads()).toBe(2);
  });

  it('judges only what is left of today, again each hour', async () => {
    const s = setup();
    s.clock.t = Date.UTC(2026, 11, 1, 12, 30);
    await s.o.refresh();
    const today = s.o.get()!.days[0]!;
    for (const [id, periods] of Object.entries(today.conditions)) {
      expect(periods['morning'], id).toBeUndefined();
      for (const e of Object.values(periods).flat()) {
        expect(e[4] * 1000).toBeGreaterThan(s.clock.t);
        if (e[3] !== null) expect(e[3] * 1000).toBeGreaterThanOrEqual(Date.UTC(2026, 11, 1, 12));
      }
    }
    // Tomorrow still has its morning.
    expect(s.o.get()!.days[1]!.conditions['inversion']!['morning']).toBeDefined();
    const before = s.o.get()!.days;
    s.clock.t += 3_600_000;
    await s.o.refresh();
    expect(s.loads()).toBe(2);
    // Same forecasts: only today is worked out again.
    expect(s.o.get()!.days[0]).not.toBe(before[0]);
    expect(s.o.get()!.days[1]).toBe(before[1]);
    s.setVersion('v2');
    s.clock.t += 3_600_000;
    await s.o.refresh();
    expect(s.o.get()!.days[1]).not.toBe(before[1]);
    expect(s.o.get()!.days).toHaveLength(5);
  });

  it('waits for the shared forecasts rather than fetching any', async () => {
    const s = setup(() => []);
    await s.o.refresh();
    expect(s.o.get()).toBeNull();
    expect(s.o.gzipped()).toBeNull();
  });
});
