/**
 * "Did it happen?": what people saw on the hill, beside what Atmos had said that morning.
 *
 * Each day's first outlook is kept (`said/<date>.json.gz`, about two months of them), and a
 * sighting is matched to it here rather than taking the browser's word for what was said.
 * Everyone using this Atmos shares the log; nobody's named in it.
 */
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { z } from 'zod';
import type { OutlookData, OutlookDay } from '../../web/src/lib/outlook-data';
import { londonDate } from './check';

export const KEEP_SAID_DAYS = 60;
/** How far back something can be logged. */
export const LOG_BACK_DAYS = 30;
/** An outlook made later than this (London) has already lost parts of its day. */
const FULL_DAY_BEFORE_HOUR = 4;

export type Said = 'go' | 'maybe' | 'no';
export type Seen = 'yes' | 'partly' | 'no';

interface SaidDay {
  /** London hour it was worked out. */
  hour: number;
  labels: string[];
  conditions: OutlookDay['conditions'];
}

const hourOf = (t: number) =>
  Number(
    new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      hourCycle: 'h23',
      timeZone: 'Europe/London',
    }).format(t),
  );

/** What Atmos said at the start of each day. */
export class SaidLog {
  #dir: string;
  constructor(dataDir: string) {
    this.#dir = join(dataDir, 'said');
  }

  #file(date: string) {
    return join(this.#dir, `${date}.json.gz`);
  }

  /** Keeps today's verdicts from the first outlook of the day; later ones change nothing. */
  keep(o: OutlookData) {
    const today = o.days[0];
    if (!today || existsSync(this.#file(today.date))) return;
    mkdirSync(this.#dir, { recursive: true });
    const body: SaidDay = {
      hour: hourOf(Date.parse(o.generated_at)),
      labels: Object.keys(o.labels),
      conditions: today.conditions,
    };
    const tmp = `${this.#file(today.date)}.tmp`;
    writeFileSync(tmp, gzipSync(JSON.stringify(body)));
    renameSync(tmp, this.#file(today.date));
    const kept = readdirSync(this.#dir)
      .filter((f) => f.endsWith('.json.gz'))
      .sort();
    for (const f of kept.slice(0, Math.max(0, kept.length - KEEP_SAID_DAYS)))
      unlinkSync(join(this.#dir, f));
  }

  /** What was said, or null when there's no knowing (no record, or made too late in the day). */
  lookup(
    date: string,
    hill: number,
    condition: string,
    period: string,
  ): { said: Said; score: number | null } | null {
    let day: SaidDay;
    try {
      day = JSON.parse(gunzipSync(readFileSync(this.#file(date))).toString()) as SaidDay;
    } catch {
      return null;
    }
    if (!day.labels.includes(condition)) return null;
    const e = day.conditions[condition]?.[period]?.find((x) => x[0] === hill);
    if (e) return { said: e[1] === 0 ? 'go' : 'maybe', score: e[2] };
    return day.hour < FULL_DAY_BEFORE_HOUR ? { said: 'no', score: null } : null;
  }
}

export const sightingInput = z.strictObject({
  hill: z.number().int().positive(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  condition: z.string().min(1).max(40),
  period: z.enum(['morning', 'day', 'evening', 'night']),
  seen: z.enum(['yes', 'partly', 'no']),
  note: z.string().trim().max(300).default(''),
});
export type SightingInput = z.infer<typeof sightingInput>;

export interface Sighting extends SightingInput {
  id: string;
  name: string;
  /** What Atmos said first thing that day; null if it isn't known. */
  said: Said | null;
  score: number | null;
  loggedAt: number;
}

export class SightingStore {
  #list: Sighting[] = [];
  constructor(readonly path: string) {
    if (existsSync(path)) {
      this.#list =
        (JSON.parse(readFileSync(path, 'utf8')) as { sightings?: Sighting[] }).sightings ?? [];
    }
  }

  /** Newest day first. */
  list(): Sighting[] {
    return [...this.#list].sort((a, b) => b.date.localeCompare(a.date) || b.loggedAt - a.loggedAt);
  }

  /** Why a date can't be logged, or null if it can. */
  static dateProblem(date: string, now = Date.now()): string | null {
    if (date > londonDate(0, now)) return 'That day hasn’t happened yet.';
    if (date < londonDate(-LOG_BACK_DAYS, now))
      return `Only the last ${LOG_BACK_DAYS} days can be logged.`;
    return null;
  }

  /** Adds one; logging the same thing again replaces it. */
  add(
    input: SightingInput,
    name: string,
    said: ReturnType<SaidLog['lookup']>,
    now = Date.now(),
  ): Sighting {
    const s: Sighting = {
      ...input,
      id: randomUUID(),
      name,
      said: said?.said ?? null,
      score: said?.score ?? null,
      loggedAt: now,
    };
    this.#list = this.#list.filter(
      (x) =>
        !(
          x.hill === s.hill &&
          x.date === s.date &&
          x.condition === s.condition &&
          x.period === s.period
        ),
    );
    this.#list.push(s);
    this.#save();
    return s;
  }

  remove(id: string): boolean {
    const n = this.#list.length;
    this.#list = this.#list.filter((s) => s.id !== id);
    if (this.#list.length === n) return false;
    this.#save();
    return true;
  }

  #save() {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, sightings: this.#list }, null, 2));
    renameSync(tmp, this.path);
  }
}
