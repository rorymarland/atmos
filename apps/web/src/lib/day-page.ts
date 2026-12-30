/** Small helpers for the day-out page. */
export { formatDuration } from '@atmos/engine';

/** A local clock time ("04:30") on the day starting at `dayStart`. */
export function zonedStart(dayStart: number, hhmm: string): number {
  const [h = 0, m = 0] = hhmm.split(':').map(Number);
  return dayStart + (h * 60 + m) * 60_000;
}
