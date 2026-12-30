/**
 * Keeping score: how often Atmos is right. Each morning it notes the verdict it gives today
 * and for the next four days, for one hill in every forecast zone (the highest), every
 * condition and every part of the day. Two days after a date (so evening and night windows
 * are over), it fetches that date's archived Met Office 2 km run for each zone, scores the
 * same hills with the same code, and counts how the two compare. The tally per condition and
 * days ahead is on the check page.
 *
 * "What happened" here is the model's own best estimate made at the time, not a weather
 * station, so it's good for cloud, wind and temperature questions and blind to things only a
 * camera sees (colour, reflections, rainbows). Aurora needs observed geomagnetic data and
 * midges are only ever a warning, so neither is counted.
 *
 * Alongside Atmos's own verdict (every model, with the agreement rule) it notes what the Met
 * Office model alone would have said, so the two can be compared: does blending the models
 * help or just make Atmos timid? Today's Met Office verdict is close to marking its own
 * homework (the archive is the same model); the days ahead are the fair test.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  archiveHorizonRequest,
  archiveRequest,
  estimateCallWeight,
  fetchZoneForecasts,
  type ForecastSite,
} from '@atmos/data-client';
import type { Hill, ModelForecast, Verdict, Zone } from '@atmos/engine';
import {
  evaluatePlaces,
  horizonSites,
  type EvaluatedPlace,
} from '../../web/src/lib/evaluate-places';
import { londonMidnight } from '../../web/src/lib/time';
import type { SiteData } from './check';

/** Days ahead that are logged: today and the next four. */
const LEADS = [0, 1, 2, 3, 4];
/** Not counted: aurora (needs observed Kp) and midges (only a warning). */
const SKIP = new Set(['aurora', 'midges']);
/** How long each date's tally is kept, and how far back the summary looks. */
const KEEP_DAYS = 90;
const SUMMARY_DAYS = 30;
/** A date is checked once this many days have passed (evening and night windows done). */
const CHECK_AFTER_DAYS = 2;
/** Give up on a date that still can't be checked after this many days. */
const GIVE_UP_DAYS = 8;
const DAY = 86_400_000;
const CODES: Verdict[] = ['go', 'maybe', 'no'];
const key = (r: Row) => `${r[0]}|${r[1]}|${r[2]}`;

/**
 * One logged verdict: zone index, condition, part of the day, verdict (0 go, 1 maybe, 2 no),
 * and the Met Office model's verdict alone (missing in rows logged before it was kept).
 */
type Row = [zone: number, profile: string, period: string, verdict: number, metVerdict?: number];
const MET_MODEL = 'ukmo_seamless';

/** A tally: counts[forecast][happened], each 0 go, 1 maybe, 2 no. */
type Tally = number[][];
const emptyTally = (): Tally => [
  [0, 0, 0],
  [0, 0, 0],
  [0, 0, 0],
];

interface State {
  /** The London date the last log was made. */
  lastLogged: string | null;
  /** Verdicts waiting to be checked: target date, then days ahead, then rows. */
  pending: Record<string, Record<string, Row[]>>;
  /** Checked dates: condition, then days ahead, then the tally. */
  results: Record<string, Record<string, Record<string, Tally>>>;
  /** The same for the Met Office model's verdicts alone. */
  resultsMet: Record<string, Record<string, Record<string, Tally>>>;
  /** Recent problems, newest first. */
  errors: { at: number; text: string }[];
}

export interface ScoreSummary {
  /** Dates checked in the last SUMMARY_DAYS, and dates logged but not yet checkable. */
  checkedDays: number;
  waitingDays: number;
  lastChecked: string | null;
  /** Per condition, then days ahead. */
  conditions: Record<string, Record<string, Measures>>;
  /** All conditions together, per days ahead. */
  overall: Record<string, Measures>;
  /** The same for the Met Office model alone (only dates logged with it). */
  conditionsMet: Record<string, Record<string, Measures>>;
  overallMet: Record<string, Measures>;
  /** Atmos's own on just the dates and days ahead the Met Office alone was logged for. */
  overallPaired: Record<string, Measures>;
  errors: { at: number; text: string }[];
}

export interface Measures {
  /** Times Atmos said Go. */
  goSaid: number;
  /** Of those, how many turned out Go, and Go or Maybe. */
  goRight: number;
  goFair: number;
  /** Times it turned out Go, and how many of those Atmos had called Go. */
  goHappened: number;
  goCaught: number;
}

export interface ScorekeeperOptions {
  dataDir: string;
  /** The site's hills, zones and profiles (null until loaded). */
  data: () => Promise<SiteData | null>;
  /** The shared forecasts for a zone, as the website gets them. */
  forecastsFor: (zoneId: string) => {
    models: ModelForecast[];
    horizon: { am?: ModelForecast; pm?: ModelForecast };
    air?: ModelForecast;
  } | null;
  /** The shared daily allowance. */
  budget: { spentToday(): number; spend(weight: number): void; dailyLimit: number };
  fetch?: typeof fetch;
  /** Fetches archived forecasts (fetchZoneForecasts by default; replaced in tests). */
  archive?: typeof fetchZoneForecasts;
  now?: () => number;
}

/** YYYY-MM-DD for a London date. */
function londonDay(offset: number, now: number): string {
  return new Date(londonMidnight(offset, now) + 12 * 3_600_000).toISOString().slice(0, 10);
}
/** A London date, from its YYYY-MM-DD, as a moment just after its midnight. */
function startOf(date: string): number {
  const noon = Date.parse(`${date}T12:00:00Z`);
  return londonMidnight(0, noon) + 60_000;
}
const shift = (date: string, days: number) =>
  new Date(Date.parse(`${date}T12:00:00Z`) + days * DAY).toISOString().slice(0, 10);

export class Scorekeeper {
  state: State;
  #file: string;
  #busy = false;

  constructor(private opts: ScorekeeperOptions) {
    mkdirSync(opts.dataDir, { recursive: true });
    this.#file = join(opts.dataDir, 'scorekeeper.json');
    this.state = this.#load();
  }

  #now() {
    return this.opts.now?.() ?? Date.now();
  }

  /** Once an hour: log this morning's verdicts once, and check any date that's ready. */
  async tick() {
    if (this.#busy) return;
    this.#busy = true;
    try {
      const data = await this.opts.data();
      if (!data) return;
      await this.#logIfDue(data);
      await this.#checkDue(data);
    } catch (e) {
      this.#error(e instanceof Error ? e.message : String(e));
    } finally {
      this.#busy = false;
      this.#save();
    }
  }

  /** The highest hill in each zone (not custom places). */
  #representatives(data: SiteData): Hill[] {
    const best = new Map<number, Hill>();
    for (const h of data.hills.values()) {
      if (h.number >= 1_000_000) continue;
      const b = best.get(h.zone);
      if (!b || h.metres > b.metres) best.set(h.zone, h);
    }
    return [...best.values()].sort((a, b) => a.zone - b.zone);
  }

  #rows(evaluated: EvaluatedPlace[]): Row[] {
    const rows: Row[] = [];
    for (const e of evaluated) {
      for (const c of e.conditions) {
        if (SKIP.has(c.profileId)) continue;
        const v = CODES.indexOf(c.result.verdict);
        if (v < 0) continue;
        rows.push([e.hill.zone, c.profileId, c.period, v]);
      }
    }
    return rows;
  }

  async #logIfDue(data: SiteData) {
    const now = this.#now();
    const today = londonDay(0, now);
    // After 06:00 London, once a day: the morning's runs are in by then.
    const hour = Number(
      new Date(now).toLocaleString('en-GB', {
        timeZone: 'Europe/London',
        hour: '2-digit',
        hour12: false,
      }),
    );
    if (this.state.lastLogged === today || hour < 6) return;
    const hills = this.#representatives(data);
    const zones = data.zones;
    const shared = new Map(zones.map((z) => [z.id, this.opts.forecastsFor(z.id)]));
    // Wait until the shared copy holds every zone.
    if ([...shared.values()].some((s) => !s || s.models.length === 0)) return;
    for (const lead of LEADS) {
      const evaluate = (only?: string) =>
        evaluatePlaces({
          hills,
          data: { zones, config: data.config, waters: data.waters },
          dayOffset: lead,
          now,
          modelsFor: (id) =>
            (shared.get(id)?.models ?? []).filter((m) => !only || m.model === only),
          horizonsFor: (id) => shared.get(id)?.horizon,
          airFor: (id) => shared.get(id)?.air,
          kp: [],
          skylines: data.skylines,
        });
      const rows = this.#rows(evaluate());
      const met = new Map(this.#rows(evaluate(MET_MODEL)).map((r) => [key(r), r[3]]));
      for (const r of rows) {
        const m = met.get(key(r));
        if (m !== undefined) r[4] = m;
      }
      const target = londonDay(lead, now);
      (this.state.pending[target] ??= {})[String(lead)] = rows;
    }
    this.state.lastLogged = today;
  }

  async #checkDue(data: SiteData) {
    const now = this.#now();
    const ready = londonDay(-CHECK_AFTER_DAYS, now);
    const tooOld = londonDay(-GIVE_UP_DAYS, now);
    for (const date of Object.keys(this.state.pending).sort()) {
      if (date > ready) break;
      if (date < tooOld) {
        delete this.state.pending[date];
        this.#error(`Gave up checking ${date}: the archive wasn't available in time`);
        continue;
      }
      const done = await this.#check(date, data);
      if (!done) break;
    }
    // Keep a rolling window of results.
    const oldest = londonDay(-KEEP_DAYS, now);
    for (const d of Object.keys(this.state.results)) if (d < oldest) delete this.state.results[d];
    for (const d of Object.keys(this.state.resultsMet))
      if (d < oldest) delete this.state.resultsMet[d];
  }

  /** Checks one date against the archive. False when there isn't room in the budget today. */
  async #check(date: string, data: SiteData): Promise<boolean> {
    const pending = this.state.pending[date]!;
    const zoneIdx = new Set<number>();
    for (const rows of Object.values(pending)) for (const r of rows) zoneIdx.add(r[0]);
    const zones = [...zoneIdx].map((i) => data.zones[i]).filter((z): z is Zone => !!z);
    // Three days before (fresh snow, frost) to the day after (night windows).
    const start = shift(date, -3);
    const end = shift(date, 1);
    const req = archiveRequest(start, end);
    const hReq = archiveHorizonRequest(start, end);
    const at = startOf(date);
    const hSites: ForecastSite[] = zones.flatMap((z) => horizonSites(z, at + 12 * 3_600_000));
    const weight =
      zones.length * estimateCallWeight({ ...req, points: [{ lat: 0, lon: 0 }] }) +
      hSites.length * estimateCallWeight({ ...hReq, points: [{ lat: 0, lon: 0 }] });
    const b = this.opts.budget;
    // Checking can wait a day; forecasts can't. Only well inside the allowance.
    if (b.spentToday() + weight > b.dailyLimit * 0.75) return false;
    const fetchOpts = this.opts.fetch ? { fetch: this.opts.fetch } : {};
    const archive = this.opts.archive ?? fetchZoneForecasts;
    const [truth, horizonTruth] = await Promise.all([
      archive(zones, { request: req, ...fetchOpts }),
      archive(hSites, { request: hReq, ...fetchOpts }).catch(() => []),
    ]);
    b.spend(weight);
    const models = new Map(truth.map((r) => [r.zoneId, r.forecasts]));
    const horizons = new Map<string, { am?: ModelForecast; pm?: ModelForecast }>();
    for (const r of horizonTruth) {
      const [zoneId, side] = r.zoneId.split('|') as [string, 'am' | 'pm'];
      horizons.set(zoneId, { ...horizons.get(zoneId), [side]: r.forecasts[0] });
    }
    const hills = this.#representatives(data).filter((h) => zoneIdx.has(h.zone));
    const evaluated = evaluatePlaces({
      hills,
      data: { zones: data.zones, config: data.config, waters: data.waters },
      dayOffset: 0,
      now: at,
      modelsFor: (id) => models.get(id) ?? [],
      horizonsFor: (id) => horizons.get(id),
      kp: [],
      skylines: data.skylines,
    });
    const happened = new Map<string, number>();
    for (const r of this.#rows(evaluated)) happened.set(key(r), r[3]);

    const result: Record<string, Record<string, Tally>> = {};
    const resultMet: Record<string, Record<string, Tally>> = {};
    for (const [lead, rows] of Object.entries(pending)) {
      for (const r of rows) {
        const actual = happened.get(key(r));
        if (actual === undefined) continue;
        const p = r[1];
        ((result[p] ??= {})[lead] ??= emptyTally())[r[3]]![actual]!++;
        if (r[4] !== undefined) ((resultMet[p] ??= {})[lead] ??= emptyTally())[r[4]]![actual]!++;
      }
    }
    this.state.results[date] = result;
    if (Object.keys(resultMet).length) this.state.resultsMet[date] = resultMet;
    delete this.state.pending[date];
    return true;
  }

  summary(): ScoreSummary {
    const since = londonDay(-SUMMARY_DAYS, this.#now());
    const dates = Object.keys(this.state.results)
      .filter((d) => d >= since)
      .sort();
    const blank = (): Measures => ({
      goSaid: 0,
      goRight: 0,
      goFair: 0,
      goHappened: 0,
      goCaught: 0,
    });
    const add = (m: Measures, t: Tally) => {
      m.goSaid += t[0]![0]! + t[0]![1]! + t[0]![2]!;
      m.goRight += t[0]![0]!;
      m.goFair += t[0]![0]! + t[0]![1]!;
      m.goHappened += t[0]![0]! + t[1]![0]! + t[2]![0]!;
      m.goCaught += t[0]![0]!;
    };
    const tallyAll = (results: State['results']) => {
      const conditions: Record<string, Record<string, Measures>> = {};
      const overall: Record<string, Measures> = {};
      for (const d of dates) {
        for (const [p, leads] of Object.entries(results[d] ?? {})) {
          for (const [lead, t] of Object.entries(leads)) {
            add(((conditions[p] ??= {})[lead] ??= blank()), t);
            add((overall[lead] ??= blank()), t);
          }
        }
      }
      return { conditions, overall };
    };
    const { conditions, overall } = tallyAll(this.state.results);
    const met = tallyAll(this.state.resultsMet);
    const paired: State['results'] = {};
    for (const [d, ps] of Object.entries(this.state.resultsMet)) {
      for (const [p, leads] of Object.entries(ps)) {
        for (const lead of Object.keys(leads)) {
          const t = this.state.results[d]?.[p]?.[lead];
          if (t) ((paired[d] ??= {})[p] ??= {})[lead] = t;
        }
      }
    }
    return {
      checkedDays: dates.length,
      waitingDays: Object.keys(this.state.pending).length,
      lastChecked: dates[dates.length - 1] ?? null,
      conditions,
      overall,
      conditionsMet: met.conditions,
      overallMet: met.overall,
      overallPaired: tallyAll(paired).overall,
      errors: this.state.errors.slice(0, 5),
    };
  }

  #error(text: string) {
    this.state.errors.unshift({ at: this.#now(), text });
    this.state.errors.length = Math.min(this.state.errors.length, 20);
  }

  #load(): State {
    try {
      const s = JSON.parse(readFileSync(this.#file, 'utf8')) as Partial<State>;
      return {
        lastLogged: s.lastLogged ?? null,
        pending: s.pending ?? {},
        results: s.results ?? {},
        resultsMet: s.resultsMet ?? {},
        errors: s.errors ?? [],
      };
    } catch {
      return { lastLogged: null, pending: {}, results: {}, resultsMet: {}, errors: [] };
    }
  }

  #save() {
    try {
      writeFileSync(`${this.#file}.tmp`, JSON.stringify(this.state));
      renameSync(`${this.#file}.tmp`, this.#file);
    } catch (e) {
      console.warn('Scorekeeper: could not save', e);
    }
  }
}

export { CODES as VERDICT_CODES };
