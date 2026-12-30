/**
 * Home Assistant's "where's good" feed: GET /api/ha/best. The outlook's Go's (and best
 * Maybes) within a drive of home, by condition, with a sentence ready for a morning briefing.
 * Read from the outlook only: no scoring and no upstream calls on a request.
 */
import { estimateDrive } from '@atmos/engine';
import { specialness } from '../../web/src/lib/outlook-data';
import { londonDate } from './check';
import type { OutlookData } from './outlook';

export interface BestQuery {
  day: number;
  maxMiles: number;
  limit: number;
  conditions: string[] | null;
  includeMaybe: boolean;
}

/** Reads the query string, with defaults and limits. Null with a reason when it's wrong. */
export function parseBestQuery(q: URLSearchParams): BestQuery | { error: string } {
  const num = (k: string, d: number) =>
    q.get(k) === null || q.get(k) === '' ? d : Number(q.get(k));
  const day = num('day', 0);
  const maxMiles = num('max_miles', 100);
  const limit = num('limit', 3);
  if (!Number.isInteger(day) || day < 0 || day > 4) return { error: 'day must be 0 to 4' };
  if (!(maxMiles > 0 && maxMiles <= 1000)) return { error: 'max_miles must be 1 to 1000' };
  if (!Number.isInteger(limit) || limit < 1 || limit > 20)
    return { error: 'limit must be 1 to 20' };
  const c = q.get('conditions');
  return {
    day,
    maxMiles,
    limit,
    conditions: c
      ? c
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : null,
    includeMaybe: ['1', 'true', 'yes'].includes((q.get('maybe') ?? '').toLowerCase()),
  };
}

export interface BestPlace {
  hill: string;
  number: number;
  metres: number;
  verdict: 'go' | 'maybe';
  score: number;
  period: string;
  best_at: string | null;
  drive_miles: number;
  drive_minutes: number;
  url: string;
}

const PERIOD_WORD: Record<string, string> = {
  morning: 'morning',
  day: 'daytime',
  evening: 'evening',
  night: 'night',
};

function hhmm(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: 'Europe/London',
  }).format(Date.parse(iso));
}

function drive(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return h ? `${h} h ${String(m).padStart(2, '0')}` : `${m} min`;
}

function dayWords(day: number, date: string): string {
  if (day === 0) return 'Today';
  if (day === 1) return 'Tomorrow';
  return new Intl.DateTimeFormat('en-GB', { weekday: 'long', timeZone: 'UTC' }).format(
    Date.parse(`${date}T12:00:00Z`),
  );
}

export function bestNearHome(
  o: OutlookData,
  hills: ReadonlyMap<number, { name: string; metres: number; lat: number; lon: number }>,
  home: { lat: number; lon: number },
  q: BestQuery,
  siteUrl: string,
  now = Date.now(),
) {
  // By date, not position: just after midnight the outlook may still be yesterday's.
  const date = londonDate(q.day, now);
  const day = o.days.find((d) => d.date === date);
  if (!day) return null;
  const drives = new Map<number, { miles: number; minutes: number } | null>();
  const near = (n: number) => {
    if (!drives.has(n)) {
      const h = hills.get(n);
      const d = h ? estimateDrive(home, h) : null;
      drives.set(
        n,
        d && d.roadMiles <= q.maxMiles
          ? { miles: Math.round(d.roadMiles), minutes: d.minutes }
          : null,
      );
    }
    return drives.get(n)!;
  };
  const special = specialness(o);
  const worth = (c: { id: string; best: BestPlace[] }) =>
    (special[c.id] ?? 0) * (c.best[0]?.score ?? 0);
  const ids = q.conditions ?? Object.keys(o.labels);
  const conditions = ids
    .filter((id) => o.labels[id])
    .map((id) => {
      // A hill once per condition: its best part of the day.
      const best = new Map<number, BestPlace>();
      const seenGo = new Set<number>();
      const seenMaybe = new Set<number>();
      for (const [period, entries] of Object.entries(day.conditions[id] ?? {})) {
        for (const [n, v, score, at, until] of entries) {
          if (until * 1000 <= now) continue;
          const d = near(n);
          if (!d) continue;
          if (v === 0) seenGo.add(n);
          else seenMaybe.add(n);
          if (v === 1 && !q.includeMaybe) continue;
          const h = hills.get(n)!;
          const place: BestPlace = {
            hill: h.name,
            number: n,
            metres: h.metres,
            verdict: v === 0 ? 'go' : 'maybe',
            score,
            period,
            best_at: at === null ? null : new Date(at * 1000).toISOString(),
            drive_miles: d.miles,
            drive_minutes: d.minutes,
            url: `${siteUrl}/?hill=${n}&date=${day.date}`,
          };
          const was = best.get(n);
          const rank = (p: BestPlace) => (p.verdict === 'go' ? 1000 : 0) + p.score;
          if (!was || rank(place) > rank(was)) best.set(n, place);
        }
      }
      const go = seenGo.size;
      const maybe = [...seenMaybe].filter((n) => !seenGo.has(n)).length;
      const list = [...best.values()]
        .sort(
          (a, b) =>
            (a.verdict === b.verdict ? 0 : a.verdict === 'go' ? -1 : 1) ||
            b.score - a.score ||
            a.drive_minutes - b.drive_minutes,
        )
        .slice(0, q.limit);
      return { id, label: o.labels[id]!, go, maybe, best: list };
    })
    // Go's first, then the special ones: wave clouds over half the UK aren't news.
    .sort((a, b) => Number(b.go > 0) - Number(a.go > 0) || worth(b) - worth(a));

  const when = dayWords(q.day, day.date);
  const withGo = conditions.filter((c) => c.go > 0);
  const phrase = (c: (typeof conditions)[number]) => {
    const p = c.best.find((b) => b.verdict === 'go') ?? c.best[0]!;
    const at = p.best_at ? `, best about ${hhmm(p.best_at)}` : '';
    return `${c.label} at ${p.hill} (${PERIOD_WORD[p.period] ?? p.period}${at}, ${drive(p.drive_minutes)} drive)`;
  };
  let summary: string;
  if (withGo.length) {
    const shown = withGo.slice(0, 3);
    const more = withGo.length - shown.length;
    summary = `${when} within ${q.maxMiles} miles: ${shown.map(phrase).join('; ')}.${more ? ` Go for ${more} more condition${more === 1 ? '' : 's'} too.` : ''}`;
  } else {
    const m = conditions.filter((c) => c.best.length);
    const maybes = conditions.filter((c) => c.maybe > 0).length;
    summary = m.length
      ? `No Go's within ${q.maxMiles} miles ${when.toLowerCase()}. Best Maybe: ${phrase(m[0]!)}.`
      : maybes
        ? `No Go's within ${q.maxMiles} miles ${when.toLowerCase()}, but Maybes for ${maybes} condition${maybes === 1 ? '' : 's'}.`
        : `Nothing looking good within ${q.maxMiles} miles ${when.toLowerCase()}.`;
  }
  return {
    schema_version: 1,
    generated_at: o.generated_at,
    date: day.date,
    day_offset: q.day,
    max_miles: q.maxMiles,
    summary,
    go_total: withGo.reduce((a, c) => a + c.go, 0),
    conditions,
  };
}
