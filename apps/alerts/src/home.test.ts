import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  HomeForecast,
  entryAt,
  frostPointC,
  homeConfig,
  homeUrl,
  parseHome,
  type HomeConfig,
} from './home';

const HOUR = 3_600_000;
const config: HomeConfig = {
  lat: 55.9123,
  lon: -3.2345,
  elevationM: 87,
  token: 'secret-token-123',
};
const AUTH = 'Bearer secret-token-123';

/** An Open-Meteo reply: hourly from `start` (ms), `n` hours, with simple values. */
function reply(start: number, n: number, over: Partial<Record<string, (number | null)[]>> = {}) {
  const time = Array.from({ length: n }, (_, i) => (start + i * HOUR) / 1000);
  const fill = (v: number | null) => time.map(() => v);
  return {
    hourly: {
      time,
      temperature_2m: fill(1.5),
      relative_humidity_2m: fill(92),
      dew_point_2m: fill(0.3),
      cloud_cover: fill(12),
      wind_speed_10m: fill(1.2),
      wind_gusts_10m: fill(2.6),
      precipitation: fill(0),
      weather_code: fill(1),
      ...over,
    },
  };
}

function setup(opts: { fail?: boolean | (() => boolean); body?: unknown; spent?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'atmos-home-'));
  let now = Date.UTC(2026, 11, 17, 4, 20);
  const calls: string[] = [];
  const logs: string[] = [];
  let spent = opts.spent ?? 0;
  const fetchImpl = (async (url: string) => {
    calls.push(url);
    const fail = typeof opts.fail === 'function' ? opts.fail() : opts.fail;
    if (fail) throw new Error(`fetch failed: ${url}`);
    const hour = Math.floor(now / HOUR) * HOUR;
    return new Response(JSON.stringify(opts.body ?? reply(hour - 14 * HOUR, 67)), { status: 200 });
  }) as typeof fetch;
  const make = () =>
    new HomeForecast({
      config,
      dataDir: dir,
      fetch: fetchImpl,
      now: () => now,
      log: (m) => logs.push(m),
      budget: { spentToday: () => spent, spend: (w) => (spent += w), limit: 10_000 },
    });
  return {
    make,
    calls,
    logs,
    spent: () => spent,
    advance: (ms: number) => (now += ms),
    now: () => now,
  };
}

describe('home forecast settings', () => {
  const full = {
    HA_HOME_LAT: '55.9',
    HA_HOME_LON: '-3.2',
    HA_HOME_ELEVATION_M: '80',
    HA_API_TOKEN: 'x',
  };
  it('needs all four', () => {
    expect(homeConfig(full)).toEqual({ lat: 55.9, lon: -3.2, elevationM: 80, token: 'x' });
    for (const k of Object.keys(full)) expect(homeConfig({ ...full, [k]: '' })).toBeNull();
    for (const k of Object.keys(full)) {
      const env: Record<string, string> = { ...full };
      delete env[k];
      expect(homeConfig(env)).toBeNull();
    }
    expect(homeConfig({ ...full, HA_HOME_LAT: 'north' })).toBeNull();
    expect(homeConfig({ ...full, HA_HOME_LAT: '95' })).toBeNull();
  });

  it('asks Open-Meteo for UTC times and SI units, one model', () => {
    const q = new URL(homeUrl(config)).searchParams;
    expect(q.get('timeformat')).toBe('unixtime');
    expect(q.get('wind_speed_unit')).toBe('ms');
    expect(q.get('temperature_unit')).toBe('celsius');
    expect(q.get('precipitation_unit')).toBe('mm');
    expect(q.get('models')).toBe('ukmo_seamless');
    expect(q.get('elevation')).toBe('87');
    expect(q.get('hourly')!.split(',')).toHaveLength(8);
  });
});

describe('frost point', () => {
  // Reference values from Murphy and Koop (2005), solved exactly; Magnus is within 0.15 °C.
  it.each([
    [0, 100, 0],
    [2, 80, -0.95],
    [1, 70, -3.41],
    [-3, 85, -4.57],
    [-5, 90, -5.66],
    [-10, 100, -8.9],
  ])('%d °C at %d%% is %d °C', (t, rh, expected) => {
    expect(Math.abs(frostPointC(t, rh)! - expected)).toBeLessThan(0.15);
  });

  it('is only given when the dew point is below freezing', () => {
    const s = parseHome(
      reply(0, 2, {
        dew_point_2m: [0.3, -1.1],
        relative_humidity_2m: [92, 80],
        temperature_2m: [1.5, 2],
      }),
    );
    expect(entryAt(s, 0).frost_point_c).toBeNull();
    expect(Math.abs(entryAt(s, 1).frost_point_c! + 0.95)).toBeLessThan(0.15);
    expect(frostPointC(2, 0)).toBeNull();
  });
});

describe('the endpoint', () => {
  it('needs the token', () => {
    const h = setup().make();
    for (const header of [
      undefined,
      '',
      'Bearer',
      'Bearer wrong',
      'secret-token-123',
      'Basic secret-token-123',
    ]) {
      const r = h.reply(header);
      expect(r.status).toBe(401);
      expect(r.headers?.['www-authenticate']).toBe('Bearer');
    }
  });

  it('says 503 before the first refresh, and never fetches for a request', async () => {
    const t = setup();
    const h = t.make();
    expect(h.reply(AUTH).status).toBe(503);
    expect(t.calls).toHaveLength(0);
    await h.refresh();
    for (let i = 0; i < 20; i++) expect(h.reply(AUTH).status).toBe(200);
    expect(t.calls).toHaveLength(1);
    expect(t.spent()).toBe(1);
  });

  it('refreshes at most once an hour', async () => {
    const t = setup();
    const h = t.make();
    await Promise.all([h.refresh(), h.refresh()]);
    t.advance(59 * 60_000);
    await h.refresh();
    expect(t.calls).toHaveLength(1);
    t.advance(60_000);
    await h.refresh();
    expect(t.calls).toHaveLength(2);
    // 24 hours of five-minute ticks: 24 calls.
    for (let i = 0; i < 288; i++) {
      t.advance(5 * 60_000);
      await h.refresh();
    }
    expect(t.calls).toHaveLength(26);
  });

  it('covers the last 12 hours and the next 48, in UTC, with the current hour', async () => {
    const t = setup();
    const h = t.make();
    await h.refresh();
    const body = h.reply(AUTH).body as {
      schema_version: number;
      source: string;
      fetched_at: string;
      stale: boolean;
      current: { time: string };
      hourly: Record<string, unknown>[];
    };
    expect(body.schema_version).toBe(1);
    expect(body.source).toBe('open-meteo/ukmo_seamless');
    expect(body.fetched_at).toBe('2026-12-17T04:20:00.000Z');
    expect(body.stale).toBe(false);
    expect(body.hourly).toHaveLength(61);
    expect(body.hourly[0]!.time).toBe('2026-12-16T16:00:00.000Z');
    expect(body.hourly.at(-1)!.time).toBe('2026-12-19T04:00:00.000Z');
    expect(body.current.time).toBe('2026-12-17T04:00:00.000Z');
    expect(body.current).toEqual({
      time: '2026-12-17T04:00:00.000Z',
      temperature_c: 1.5,
      dew_point_c: 0.3,
      frost_point_c: null,
      humidity_pct: 92,
      surface_temperature_c: null,
      cloud_cover_pct: 12,
      wind_speed_ms: 1.2,
      wind_gust_ms: 2.6,
      precipitation_mm: 0,
      weather_code: 1,
    });
    // Neither the place nor the token appears anywhere in the reply.
    const text = JSON.stringify(body);
    expect(text).not.toMatch(/55\.91|3\.23|secret/);
  });

  it('gives null for what the provider leaves out', async () => {
    const start = Math.floor(Date.UTC(2026, 11, 17, 4, 20) / HOUR) * HOUR - 14 * HOUR;
    const t = setup({
      body: reply(start, 67, { weather_code: undefined, wind_gusts_10m: Array(67).fill(null) }),
    });
    const h = t.make();
    await h.refresh();
    const cur = (h.reply(AUTH).body as { current: Record<string, unknown> }).current;
    expect(cur.weather_code).toBeNull();
    expect(cur.wind_gust_ms).toBeNull();
    expect(cur.surface_temperature_c).toBeNull();
  });

  it('keeps serving the last good copy, marked stale, when a refresh fails', async () => {
    let failing = false;
    const t = setup({ fail: () => failing });
    const h = t.make();
    await h.refresh();
    failing = true;
    t.advance(HOUR);
    await h.refresh();
    const r = h.reply(AUTH);
    expect(r.status).toBe(200);
    expect((r.body as { stale: boolean }).stale).toBe(true);
    // The error is logged without the request address (which holds the place).
    expect(t.logs.join('\n')).not.toMatch(/55\.9|latitude|open-meteo\.com/);
    failing = false;
    t.advance(HOUR);
    await h.refresh();
    expect((h.reply(AUTH).body as { stale: boolean }).stale).toBe(false);
  });

  it('is stale when over two hours old, and 503 if the first refresh fails', async () => {
    const t = setup();
    const h = t.make();
    await h.refresh();
    t.advance(2 * HOUR - 1000);
    expect((h.reply(AUTH).body as { stale: boolean }).stale).toBe(false);
    t.advance(2000);
    expect((h.reply(AUTH).body as { stale: boolean }).stale).toBe(true);

    const f = setup({ fail: true });
    const g = f.make();
    await g.refresh();
    expect(g.reply(AUTH).status).toBe(503);
  });

  it('keeps its copy over a restart, without refreshing early', async () => {
    const t = setup();
    await t.make().refresh();
    t.advance(30 * 60_000);
    const again = t.make();
    expect(again.reply(AUTH).status).toBe(200);
    await again.refresh();
    expect(t.calls).toHaveLength(1);
  });

  it('stays inside the shared daily allowance', async () => {
    const t = setup({ spent: 10_000 });
    const h = t.make();
    await h.refresh();
    expect(t.calls).toHaveLength(0);
  });

  it('keeps hours in order through the clocks going forward and back', async () => {
    // British Summer Time starts at 01:00 UTC on 28 March 2027 and ends at 01:00 UTC on
    // 31 October 2027: in UTC the hours simply carry on.
    for (const change of [Date.UTC(2027, 2, 28, 1), Date.UTC(2027, 9, 31, 1)]) {
      const t = setup({ body: reply(change - 20 * HOUR, 80) });
      t.advance(change + 30 * 60_000 - t.now());
      const h = t.make();
      await h.refresh();
      const body = h.reply(AUTH).body as { current: { time: string }; hourly: { time: string }[] };
      expect(body.current.time).toBe(new Date(change).toISOString());
      const times = body.hourly.map((e) => Date.parse(e.time));
      expect(times).toHaveLength(61);
      times.forEach((x, i) => i && expect(x - times[i - 1]!).toBe(HOUR));
      expect(body.hourly.every((e) => e.time.endsWith(':00:00.000Z'))).toBe(true);
    }
  });
});
