/** The server's outlook (/api/outlook), as shared by the server and the pages that read it. */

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
  /** The model's ground height in each zone, metres: where walks are taken to start. */
  valleys?: Record<string, number>;
  days: OutlookDay[];
}

/**
 * How special each condition is this week, 0.1 to 1: the fewer hills with a Go, the more it
 * counts. Wave clouds over half the UK shouldn't outrank an inversion on three hills.
 */
export function specialness(o: Pick<OutlookData, 'labels' | 'places' | 'days'>) {
  const all = Math.max(1, o.places * o.days.length);
  return Object.fromEntries(
    Object.keys(o.labels).map((id) => {
      let n = 0;
      for (const day of o.days) {
        const hills = new Set<number>();
        for (const list of Object.values(day.conditions[id] ?? {}))
          for (const e of list) if (e[1] === 0) hills.add(e[0]);
        n += hills.size;
      }
      const w = -Math.log10(Math.max(0.003, n / all)) / 2.5;
      return [id, Math.max(0.1, Math.min(1, w))];
    }),
  ) as Record<string, number>;
}
