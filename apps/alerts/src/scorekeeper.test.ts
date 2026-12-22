import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Hill, ModelForecast, Zone } from '@atmos/engine';
import { loadRealConfig } from '../../../packages/engine/src/test-config';
import { T0, inversionMorning, makeForecast } from '../../../packages/engine/src/testing';
import type { SiteData } from './check';
import { Scorekeeper } from './scorekeeper';

const config = loadRealConfig();
const zones: Zone[] = [
  { id: 'z0', name: 'Callander', nation: 'scotland', forecastPoint: { lat: 56.24, lon: -4.21 } },
  { id: 'z1', name: 'Aviemore', nation: 'scotland', forecastPoint: { lat: 57.19, lon: -3.83 } },
];
const hill = (number: number, zone: number, metres: number): Hill => ({
  number,
  name: `Hill ${number}`,
  lat: zones[zone]!.forecastPoint.lat + 0.02,
  lon: zones[zone]!.forecastPoint.lon,
  metres,
  lists: 1,
  zone,
  nations: ['scotland'],
});
const data = {
  hills: new Map([hill(1, 0, 879), hill(2, 0, 300), hill(3, 1, 1100)].map((h) => [h.number, h])),
  zones,
  config,
  waters: null,
} as unknown as SiteData;

/** An inversion morning that lasts: the forecast, and (in the archive) what happened. */
const inversion = (): ModelForecast =>
  makeForecast({ ...inversionMorning, hoursBefore: 96, hoursAfter: 120 });
/** A grey, windy day instead. */
const grey = (): ModelForecast =>
  makeForecast({
    hoursBefore: 96,
    hoursAfter: 120,
    surface: { cloudCover: 100, cloudCoverLow: 100, windSpeed10m: 50, precipitation: 2 },
    levels: [
      { heightM: 100, t: 6, rh: 99, wind: 50 },
      { heightM: 1500, t: -2, rh: 99, wind: 80 },
    ],
  });

function setup(
  happened: () => ModelForecast,
  forecast: () => ModelForecast[] = () => [inversion()],
) {
  const clock = { t: T0 + 30 * 60_000 }; // 06:30 London on 1 December
  let spent = 0;
  let archiveCalls = 0;
  const keeper = new Scorekeeper({
    dataDir: mkdtempSync(join(tmpdir(), 'score-')),
    data: async () => data,
    forecastsFor: () => ({ models: forecast(), horizon: {} }),
    budget: { spentToday: () => spent, spend: (w) => (spent += w), dailyLimit: 10_000 },
    archive: async (sites) => {
      archiveCalls++;
      return sites.map((s) => ({
        zoneId: s.id,
        forecasts: [happened()],
        fetchedAt: clock.t,
        fromCache: false,
      }));
    },
    now: () => clock.t,
  });
  return { keeper, clock, spent: () => spent, archiveCalls: () => archiveCalls };
}

describe('keeping score', () => {
  it('logs the morning’s verdicts once, then checks them two days later', async () => {
    const s = setup(inversion);
    await s.keeper.tick();
    await s.keeper.tick();
    expect(s.keeper.state.lastLogged).toBe('2026-12-01');
    const today = s.keeper.state.pending['2026-12-01']!;
    expect(today['0']!.length).toBeGreaterThan(10);
    // Not yet: the day isn't over.
    expect(s.archiveCalls()).toBe(0);

    s.clock.t += 2 * 86_400_000;
    await s.keeper.tick();
    expect(s.archiveCalls()).toBeGreaterThan(0);
    expect(s.spent()).toBeGreaterThan(0);
    expect(s.keeper.state.pending['2026-12-01']).toBeUndefined();
    const sum = s.keeper.summary();
    expect(sum.checkedDays).toBe(1);
    // Forecast and archive agree, so every Go was right and every real Go was caught.
    const inv = sum.conditions['inversion']!['0']!;
    expect(inv.goSaid).toBeGreaterThan(0);
    expect(inv.goRight).toBe(inv.goSaid);
    expect(inv.goCaught).toBe(inv.goHappened);
  });

  it('counts a Go that didn’t happen as wrong', async () => {
    const s = setup(grey);
    await s.keeper.tick();
    s.clock.t += 2 * 86_400_000;
    await s.keeper.tick();
    const inv = s.keeper.summary().conditions['inversion']!['0']!;
    expect(inv.goSaid).toBeGreaterThan(0);
    expect(inv.goRight).toBe(0);
  });

  it('waits for room in the daily allowance', async () => {
    const s = setup(inversion);
    await s.keeper.tick();
    s.keeper['opts'].budget.spend(9_000);
    s.clock.t += 2 * 86_400_000;
    await s.keeper.tick();
    expect(s.archiveCalls()).toBe(0);
    expect(s.keeper.state.pending['2026-12-01']).toBeDefined();
  });

  it('keeps the Met Office model’s own verdicts alongside, to compare', async () => {
    // The Met Office sees the inversion; ECMWF sees a grey day. Atmos's blend can't say Go
    // on one model's word, but the Met Office alone does, and it turns out right.
    const met = () => ({ ...inversion(), model: 'ukmo_seamless' });
    const ecmwf = () => ({ ...grey(), model: 'ecmwf_ifs025' });
    const s = setup(inversion, () => [met(), ecmwf()]);
    await s.keeper.tick();
    const rows = s.keeper.state.pending['2026-12-01']!['0']!;
    expect(rows.every((r) => r[4] !== undefined)).toBe(true);
    s.clock.t += 2 * 86_400_000;
    await s.keeper.tick();
    const sum = s.keeper.summary();
    const blend = sum.conditions['inversion']!['0']!;
    const alone = sum.conditionsMet['inversion']!['0']!;
    expect(alone.goSaid).toBeGreaterThan(blend.goSaid);
    expect(alone.goRight).toBe(alone.goSaid);
    expect(alone.goCaught).toBe(alone.goHappened);
    expect(sum.overallMet['0']!.goSaid).toBeGreaterThan(0);
  });
});
