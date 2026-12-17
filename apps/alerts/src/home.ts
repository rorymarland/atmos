/**
 * A forecast for one private place (home), for Home Assistant: GET /api/ha/home.
 *
 * The place comes from .env (HA_HOME_LAT, HA_HOME_LON, HA_HOME_ELEVATION_M) and is never
 * returned, logged or saved; requests need HA_API_TOKEN as a bearer token. Without all four
 * settings the endpoint doesn't exist (404) and nothing is fetched.
 *
 * Requests are served from the cache only. The cache is refreshed in the background at most
 * once an hour (one Open-Meteo call, counted in the shared daily budget), kept on disk so a
 * restart serves at once, and on a failed refresh the last good copy is served as stale.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const HOUR = 3_600_000;
export const HOME_MODEL = 'ukmo_seamless';
export const HOME_SOURCE = `open-meteo/${HOME_MODEL}`;
/** Refreshed no more often than this. */
export const HOME_REFRESH_MS = HOUR;
/** Older than this, or after a failed refresh, the data is marked stale. */
export const HOME_STALE_MS = 2 * HOUR;
/** What a response covers, around the current hour. */
export const PAST_HOURS = 12;
export const NEXT_HOURS = 48;
/** What's fetched: a little more either side, so an hour-old copy still covers the window. */
const FETCH_PAST_HOURS = PAST_HOURS + 2;
const FETCH_NEXT_HOURS = NEXT_HOURS + 4;

/** Open-Meteo hourly variables, in the units asked for in homeUrl. */
const VARIABLES = {
  temperature: 'temperature_2m',
  humidity: 'relative_humidity_2m',
  dewPoint: 'dew_point_2m',
  cloud: 'cloud_cover',
  wind: 'wind_speed_10m',
  gust: 'wind_gusts_10m',
  precipitation: 'precipitation',
  weatherCode: 'weather_code',
} as const;
type Variable = keyof typeof VARIABLES;

export interface HomeConfig {
  lat: number;
  lon: number;
  elevationM: number;
  token: string;
}

/** The settings, or null (endpoint off) if any is missing or not a number. */
export function homeConfig(env: NodeJS.ProcessEnv): HomeConfig | null {
  const num = (v: string | undefined) => (v === undefined || v.trim() === '' ? NaN : Number(v));
  const lat = num(env.HA_HOME_LAT);
  const lon = num(env.HA_HOME_LON);
  const elevationM = num(env.HA_HOME_ELEVATION_M);
  const token = env.HA_API_TOKEN?.trim() ?? '';
  if (!token || !Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(elevationM))
    return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon, elevationM, token };
}

/** The one Open-Meteo request: one point, eight variables, about 2.7 days (1 call). */
export function homeUrl(c: HomeConfig): string {
  const q = new URLSearchParams({
    latitude: String(c.lat),
    longitude: String(c.lon),
    // The real height, so the temperature is corrected from the model's ground.
    elevation: String(c.elevationM),
    models: HOME_MODEL,
    hourly: Object.values(VARIABLES).join(','),
    past_hours: String(FETCH_PAST_HOURS),
    forecast_hours: String(FETCH_NEXT_HOURS),
    temperature_unit: 'celsius',
    wind_speed_unit: 'ms',
    precipitation_unit: 'mm',
    timeformat: 'unixtime',
    timezone: 'GMT',
  });
  return `https://api.open-meteo.com/v1/forecast?${q}`;
}

export interface HomeSeries {
  /** Hour starts, ms since 1970 (UTC). */
  times: number[];
  values: Record<Variable, (number | null)[]>;
}

export function parseHome(body: unknown): HomeSeries {
  const hourly = (body as { hourly?: Record<string, unknown> }).hourly;
  const time = hourly?.time;
  if (!Array.isArray(time) || time.length === 0) throw new Error('No hourly data in the reply');
  const times = time.map((t) => {
    if (typeof t !== 'number') throw new Error('Times are not Unix seconds');
    return t * 1000;
  });
  const values = {} as HomeSeries['values'];
  for (const [k, name] of Object.entries(VARIABLES) as [Variable, string][]) {
    const raw = hourly![name];
    values[k] = times.map((_, i) => {
      const v = Array.isArray(raw) ? raw[i] : null;
      return typeof v === 'number' && Number.isFinite(v) ? v : null;
    });
  }
  return { times, values };
}

/** Saturation vapour pressure over water and over ice, hPa (Magnus, WMO 2008 coefficients). */
const esWater = (t: number) => 6.112 * Math.exp((17.62 * t) / (243.12 + t));
const ICE_A = 22.46;
const ICE_B = 272.62;

/**
 * The frost point, °C: the temperature at which this air would be saturated over ice.
 * Relative humidity is taken as over water, as forecast models give it.
 */
export function frostPointC(temperatureC: number, humidityPct: number): number | null {
  if (!(humidityPct > 0) || humidityPct > 100.5) return null;
  const e = (humidityPct / 100) * esWater(temperatureC);
  const l = Math.log(e / 6.112);
  return (ICE_B * l) / (ICE_A - l);
}

export interface HourEntry {
  time: string;
  temperature_c: number | null;
  dew_point_c: number | null;
  frost_point_c: number | null;
  humidity_pct: number | null;
  /** The Met Office model on Open-Meteo has no surface or skin temperature: always null. */
  surface_temperature_c: null;
  cloud_cover_pct: number | null;
  wind_speed_ms: number | null;
  wind_gust_ms: number | null;
  precipitation_mm: number | null;
  weather_code: number | null;
}

const r1 = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);
const r0 = (v: number | null) => (v === null ? null : Math.round(v));

export function entryAt(s: HomeSeries, i: number): HourEntry {
  const v = (k: Variable) => s.values[k][i] ?? null;
  const t = v('temperature');
  const rh = v('humidity');
  const dew = v('dewPoint');
  const frost = dew !== null && dew < 0 && t !== null && rh !== null ? frostPointC(t, rh) : null;
  return {
    time: new Date(s.times[i]!).toISOString(),
    temperature_c: r1(t),
    dew_point_c: r1(dew),
    frost_point_c: r1(frost),
    humidity_pct: r0(rh),
    surface_temperature_c: null,
    cloud_cover_pct: r0(v('cloud')),
    wind_speed_ms: r1(v('wind')),
    wind_gust_ms: r1(v('gust')),
    precipitation_mm: r1(v('precipitation')),
    weather_code: r0(v('weatherCode')),
  };
}

interface Stored {
  fetchedAt: number;
  series: HomeSeries;
}

export interface HomeOptions {
  config: HomeConfig;
  dataDir: string;
  /** The shared Open-Meteo budget: what's been spent today, and recording a spend. */
  budget?: { spentToday(): number; spend(weight: number): void; limit: number };
  fetch?: typeof fetch;
  now?: () => number;
  log?: (msg: string) => void;
}

export type HomeReply = { status: number; body: unknown; headers?: Record<string, string> };

export class HomeForecast {
  #o: HomeOptions;
  #file: string;
  #data: Stored | null = null;
  #lastAttemptAt = 0;
  #lastError: string | null = null;
  #lastErrorAt = 0;
  #running: Promise<void> | null = null;
  #tokenHash: Buffer;

  constructor(o: HomeOptions) {
    this.#o = o;
    this.#file = join(o.dataDir, 'home.json');
    this.#tokenHash = createHash('sha256').update(o.config.token).digest();
    try {
      const s = JSON.parse(readFileSync(this.#file, 'utf8')) as Stored;
      if (s?.fetchedAt && Array.isArray(s.series?.times)) {
        this.#data = s;
        // A restart doesn't buy an early refresh: the copy on disk counts as the last attempt.
        this.#lastAttemptAt = s.fetchedAt;
      }
    } catch {
      /* none yet */
    }
  }

  #now() {
    return this.#o.now?.() ?? Date.now();
  }

  /** For the check page: no place, no token. */
  status() {
    return {
      fetchedAt: this.#data ? new Date(this.#data.fetchedAt).toISOString() : null,
      lastAttemptAt: this.#lastAttemptAt ? new Date(this.#lastAttemptAt).toISOString() : null,
      lastError: this.#lastError,
      source: HOME_SOURCE,
    };
  }

  /** Fetches if the last attempt was an hour ago or more. Safe to call often. */
  refresh(): Promise<void> {
    if (this.#running) return this.#running;
    if (this.#now() - this.#lastAttemptAt < HOME_REFRESH_MS) return Promise.resolve();
    this.#running = this.#refresh().finally(() => (this.#running = null));
    return this.#running;
  }

  async #refresh() {
    const now = this.#now();
    const b = this.#o.budget;
    if (b && b.spentToday() + 1 > b.limit) {
      this.#lastAttemptAt = now;
      this.#fail(now, 'Skipped: today’s Open-Meteo allowance is used up');
      return;
    }
    this.#lastAttemptAt = now;
    try {
      const res = await (this.#o.fetch ?? fetch)(homeUrl(this.#o.config), {
        headers: { 'user-agent': 'Atmos (private, non-commercial)' },
        signal: AbortSignal.timeout(30_000),
      });
      // A call that reached Open-Meteo counts against the allowance, answered or not.
      b?.spend(1);
      if (!res.ok) throw new Error(`Open-Meteo answered ${res.status}`);
      const series = parseHome(await res.json());
      this.#data = { fetchedAt: now, series };
      this.#lastError = null;
      this.#save();
    } catch (e) {
      // Errors can carry the request address, which holds the place: keep only the gist.
      const msg = e instanceof Error && !/https?:/.test(e.message) ? e.message : 'request failed';
      this.#fail(now, msg);
    }
  }

  #fail(now: number, msg: string) {
    this.#lastError = msg;
    this.#lastErrorAt = now;
    this.#o.log?.(`Home forecast: ${msg}`);
  }

  #save() {
    try {
      mkdirSync(this.#o.dataDir, { recursive: true });
      writeFileSync(`${this.#file}.tmp`, JSON.stringify(this.#data));
      renameSync(`${this.#file}.tmp`, this.#file);
    } catch (e) {
      this.#o.log?.(`Home forecast: couldn't save (${String(e)})`);
    }
  }

  /** Whether the Authorization header carries the token (compared in constant time). */
  authorised(header: string | undefined): boolean {
    const m = /^Bearer\s+(.+)$/i.exec(header?.trim() ?? '');
    if (!m) return false;
    const given = createHash('sha256').update(m[1]!.trim()).digest();
    return timingSafeEqual(given, this.#tokenHash);
  }

  /** The reply to GET /api/ha/home. Never fetches. */
  reply(authorization: string | undefined): HomeReply {
    if (!this.authorised(authorization)) {
      return {
        status: 401,
        body: { error: 'Unauthorised' },
        headers: { 'www-authenticate': 'Bearer' },
      };
    }
    const d = this.#data;
    if (!d)
      return { status: 503, body: { error: 'No forecast yet: the first refresh hasn’t finished' } };
    const now = this.#now();
    const hour = Math.floor(now / HOUR) * HOUR;
    const from = hour - PAST_HOURS * HOUR;
    const to = hour + NEXT_HOURS * HOUR;
    const hourly: HourEntry[] = [];
    let current: HourEntry | null = null;
    d.series.times.forEach((t, i) => {
      if (t < from || t > to) return;
      const e = entryAt(d.series, i);
      hourly.push(e);
      if (t === hour) current = e;
    });
    const failedSince = this.#lastError !== null && this.#lastErrorAt > d.fetchedAt;
    return {
      status: 200,
      body: {
        schema_version: 1,
        source: HOME_SOURCE,
        fetched_at: new Date(d.fetchedAt).toISOString(),
        stale: failedSince || now - d.fetchedAt > HOME_STALE_MS,
        current,
        hourly,
      },
    };
  }
}
