/**
 * The outlook: every listed hill and custom place, every condition and part of the day, for
 * today and the next four days, from the shared forecasts. Worked out in the background
 * whenever the forecasts change (never on a request, never with an upstream call), and kept
 * compact: only the Go's and the best Maybes. The week-ahead page and Home Assistant's
 * "where's good" feed both read it.
 */
import { gzipSync } from 'node:zlib';
import type { Hill, ModelForecast } from '@atmos/engine';
import {
  createEvaluateMemo,
  evaluatePlaces,
  type EvaluatedPlace,
} from '../../web/src/lib/evaluate-places';
import { londonDate, type SiteData } from './check';

export const OUTLOOK_DAYS = 5;
/** Never left out: they're warnings, or need data this doesn't have (observed Kp). */
const SKIP = new Set(['aurora', 'midges']);
/** Maybes kept per condition, part of the day and day: the Go's are all kept. */
const MAYBES_KEPT = 200;
/** Worked out again at most this often, even when the forecasts change sooner. */
const MIN_GAP_MS = 15 * 60_000;
/** Places scored between pauses. */
const CHUNK = 250;

/** One hill's verdict: hill number, 0 Go or 1 Maybe, score 0 to 100, best hour (Unix s). */
export type OutlookEntry = [hill: number, verdict: 0 | 1, score: number, bestAt: number | null];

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
  /** Changes whenever the shared forecasts do. */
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
      this.#gz = { body, etag: `"ol-${this.#data.version}-${this.#at.toString(36)}"` };
    }
    return this.#gz;
  }

  /** Works it out again if the forecasts have changed (or the day has). Safe to call often. */
  refresh(): Promise<void> {
    if (this.#running) return this.#running;
    const now = this.#o.now?.() ?? Date.now();
    const version = `${this.#o.version()}|${londonDate(0, now)}`;
    if (this.#data?.version === version || now - this.#at < MIN_GAP_MS) return Promise.resolve();
    this.#running = this.#build(version, now)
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

  async #build(version: string, now: number) {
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
    for (let d = 0; d < OUTLOOK_DAYS; d++) {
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
          const v = c.result.verdict;
          if (v !== 'go' && v !== 'maybe') continue;
          const ref = c.result.byModel.find((m) => m.model === c.result.referenceModel);
          const at = ref?.keyHour?.time ?? null;
          const entry: OutlookEntry = [
            e.hill.number,
            v === 'go' ? 0 : 1,
            Math.round((c.result.score ?? 0) * 100),
            at === null ? null : Math.round(at / 1000),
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
          const m = (maybe[p]?.[period] ?? []).sort(byScore).slice(0, MAYBES_KEPT);
          (conditions[p] ??= {})[period] = [...g, ...m];
        }
      }
      days.push({ date: londonDate(d, now), day_offset: d, conditions });
      // Let requests through between days.
      await tick();
    }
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
      `Outlook: ${hills.length} places over ${OUTLOOK_DAYS} days in ${Math.round(((this.#o.now?.() ?? Date.now()) - now) / 1000)} s`,
    );
  }
}
