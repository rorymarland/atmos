/**
 * The outlook: every listed hill and custom place, every condition and part of the day, for
 * today and the next four days, from the shared forecasts. Worked out in the background
 * whenever the forecasts change (never on a request, never with an upstream call), and kept
 * compact: only the Go's and Maybes. Today is judged on what's left of it, so it's worked out
 * again each hour. The week-ahead page and Home Assistant's "where's good" feed both read it.
 */
import { gzipSync } from 'node:zlib';
import { rescoreTarget, type Hill, type ModelForecast } from '@atmos/engine';
import {
  createEvaluateMemo,
  evaluatePlaces,
  type EvaluatedPlace,
} from '../../web/src/lib/evaluate-places';
import { londonDate, type SiteData } from './check';

export const OUTLOOK_DAYS = 5;
/** Never left out: they're warnings, or need data this doesn't have (observed Kp). */
const SKIP = new Set(['aurora', 'midges']);
const HOUR = 3_600_000;
/** A walk that should have started this long ago is too late to suggest. */
const WALK_LATE_MS = HOUR;
/** Worked out again at most this often, even when the forecasts change sooner. */
const MIN_GAP_MS = 15 * 60_000;
/** Places scored between pauses. */
const CHUNK = 40;

/**
 * One hill's verdict: hill number, 0 Go or 1 Maybe, score 0 to 100, best hour and when that
 * part of the day is over there (Unix s). Readers leave out entries that are over.
 */
export type OutlookEntry = [
  hill: number,
  verdict: 0 | 1,
  score: number,
  bestAt: number | null,
  until: number,
];

export interface OutlookDay {
  date: string;
  day_offset: number;
  /** Condition, then part of the day, then entries, best first. */
  conditions: Record<string, Record<string, OutlookEntry[]>>;
}

export interface OutlookData {
  schema_version: 1;
  generated_at: string;
  /** The forecasts it was worked out from. */
  version: string;
  labels: Record<string, string>;
  /** How many places were scored. */
  places: number;
  days: OutlookDay[];
}

export interface OutlookOptions {
  data: () => Promise<SiteData>;
  forecastsFor: (zoneId: string) => {
    models: ModelForecast[];
    horizon: { am?: ModelForecast; pm?: ModelForecast };
    air?: ModelForecast;
  } | null;
  /** Changes whenever the shared forecasts or the custom places do. */
  version: () => string;
  now?: () => number;
  log?: (msg: string) => void;
}

const tick = () => new Promise((r) => setImmediate(r));

export class Outlook {
  #o: OutlookOptions;
  #data: OutlookData | null = null;
  #gz: { body: Buffer; etag: string } | null = null;
  #at = 0;
  /** What the days after today were worked out from: while it holds, only today is redone. */
  #basis: { forecasts: string; skylines: unknown } | null = null;
  #running: Promise<void> | null = null;

  constructor(o: OutlookOptions) {
    this.#o = o;
  }

  get(): OutlookData | null {
    return this.#data;
  }

  gzipped(): { body: Buffer; etag: string } | null {
    if (!this.#data) return null;
    if (!this.#gz) {
      const body = gzipSync(JSON.stringify(this.#data));
      this.#gz = { body, etag: `"ol-${this.#at.toString(36)}"` };
    }
    return this.#gz;
  }

  /** Works it out again if the forecasts have changed (or the day has). Safe to call often. */
  refresh(): Promise<void> {
    if (this.#running) return this.#running;
    const now = this.#o.now?.() ?? Date.now();
    // The hour is part of it: what's left of today shrinks as the day goes on.
    const version = `${this.#o.version()}|${Math.floor(now / HOUR)}`;
    if (this.#data?.version === version || now - this.#at < MIN_GAP_MS) return Promise.resolve();
    const forecasts = `${this.#o.version()}|${londonDate(0, now)}`;
    this.#running = this.#build(version, forecasts, now)
      .catch((e) => this.#o.log?.(`Outlook: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => (this.#running = null));
    return this.#running;
  }

  #evaluate(
    hills: Hill[],
    dayOffset: number,
    now: number,
    data: SiteData,
    shared: Map<string, ReturnType<OutlookOptions['forecastsFor']>>,
    memo: ReturnType<typeof createEvaluateMemo>,
  ): EvaluatedPlace[] {
    return evaluatePlaces({
      hills,
      data: { zones: data.zones, config: data.config, waters: data.waters },
      dayOffset,
      now,
      modelsFor: (id) => shared.get(id)?.models ?? [],
      horizonsFor: (id) => shared.get(id)?.horizon,
      airFor: (id) => shared.get(id)?.air,
      kp: [],
      memo,
      skylines: data.skylines,
    });
  }

  async #build(version: string, forecasts: string, now: number) {
    const data = await this.#o.data();
    const places = new Set([...data.listNumbers, ...data.placeNumbers.values()]);
    const hills = [...data.hills.values()].filter(
      (h) => places.has(h.number) && data.zones[h.zone],
    );
    const shared = new Map(data.zones.map((z) => [z.id, this.#o.forecastsFor(z.id)]));
    // Only with the shared copy: this never fetches anything itself.
    if (![...shared.values()].some((s) => s?.models.length)) return;
    const memo = createEvaluateMemo();
    const days: OutlookDay[] = [];
    const later =
      this.#basis?.forecasts === forecasts && this.#basis.skylines === data.skylines
        ? this.#data?.days.slice(1)
        : undefined;
    for (let d = 0; d < (later ? 1 : OUTLOOK_DAYS); d++) {
      const evaluated: EvaluatedPlace[] = [];
      // A few hundred places at a time, letting requests through in between.
      for (let i = 0; i < hills.length; i += CHUNK) {
        evaluated.push(...this.#evaluate(hills.slice(i, i + CHUNK), d, now, data, shared, memo));
        await tick();
      }
      const go: Record<string, Record<string, OutlookEntry[]>> = {};
      const maybe: Record<string, Record<string, OutlookEntry[]>> = {};
      for (const e of evaluated) {
        for (const c of e.conditions) {
          if (SKIP.has(c.profileId)) continue;
          if (c.window.end <= now) continue;
          if (c.profileId === 'walking' && c.window.start < now - WALK_LATE_MS) continue;
          // Part of the way through: judge only the hours still to come.
          const result =
            c.window.start < now
              ? rescoreTarget(
                  c.result,
                  { start: Math.floor(now / HOUR) * HOUR, end: c.window.end },
                  data.config,
                  { now },
                )
              : c.result;
          const v = result.verdict;
          if (v !== 'go' && v !== 'maybe') continue;
          const ref = result.byModel.find((m) => m.model === result.referenceModel);
          const at = ref?.keyHour?.time ?? null;
          const entry: OutlookEntry = [
            e.hill.number,
            v === 'go' ? 0 : 1,
            Math.round((result.score ?? 0) * 100),
            at === null ? null : Math.round(at / 1000),
            Math.floor(c.window.end / 1000),
          ];
          ((v === 'go' ? go : maybe)[c.profileId] ??= {})[c.period] ??= [];
          (v === 'go' ? go : maybe)[c.profileId]![c.period]!.push(entry);
        }
      }
      const conditions: OutlookDay['conditions'] = {};
      for (const p of new Set([...Object.keys(go), ...Object.keys(maybe)])) {
        for (const period of new Set([
          ...Object.keys(go[p] ?? {}),
          ...Object.keys(maybe[p] ?? {}),
        ])) {
          const byScore = (a: OutlookEntry, b: OutlookEntry) => b[2] - a[2];
          const g = (go[p]?.[period] ?? []).sort(byScore);
          const m = (maybe[p]?.[period] ?? []).sort(byScore);
          (conditions[p] ??= {})[period] = [...g, ...m];
        }
      }
      days.push({ date: londonDate(d, now), day_offset: d, conditions });
      // Let requests through between days.
      await tick();
    }
    if (later) days.push(...later);
    this.#basis = { forecasts, skylines: data.skylines };
    const labels = Object.fromEntries(
      Object.entries(data.config.profiles)
        .filter(([id]) => !SKIP.has(id))
        .map(([id, p]) => [id, p.label]),
    );
    this.#data = {
      schema_version: 1,
      generated_at: new Date(now).toISOString(),
      version,
      labels,
      places: hills.length,
      days,
    };
    this.#gz = null;
    this.#at = now;
    this.#o.log?.(
      `Outlook: ${hills.length} places, ${later ? 'today only' : `${OUTLOOK_DAYS} days`}, in ${Math.round(((this.#o.now?.() ?? Date.now()) - now) / 1000)} s`,
    );
  }
}
