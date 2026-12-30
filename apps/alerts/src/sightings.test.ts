import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { OutlookData } from '../../web/src/lib/outlook-data';
import { SaidLog, SightingStore, sightingInput } from './sightings';

const outlook = (hour: number, score = 88): OutlookData => ({
  schema_version: 1,
  generated_at: `2026-12-30T0${hour}:05:00.000Z`,
  version: 'v',
  labels: { inversion: 'Cloud inversion', mist: 'Mist' },
  places: 2,
  days: [
    {
      date: '2026-12-30',
      day_offset: 0,
      conditions: {
        inversion: {
          morning: [
            [1, 0, score, 1, 2],
            [2, 1, 50, 1, 2],
          ],
        },
      },
    },
  ],
});
const dir = () => mkdtempSync(join(tmpdir(), 'atmos-said-'));

describe('did it happen', () => {
  it('remembers the first thing said each day', () => {
    const d = dir();
    const log = new SaidLog(d);
    expect(log.lookup('2026-12-30', 1, 'inversion', 'morning')).toBeNull();
    log.keep(outlook(0));
    log.keep(outlook(9, 10));
    const again = new SaidLog(d);
    expect(again.lookup('2026-12-30', 1, 'inversion', 'morning')).toEqual({
      said: 'go',
      score: 88,
    });
    expect(again.lookup('2026-12-30', 2, 'inversion', 'morning')).toEqual({
      said: 'maybe',
      score: 50,
    });
    expect(again.lookup('2026-12-30', 1, 'mist', 'morning')).toEqual({ said: 'no', score: null });
    // Not something the outlook covers.
    expect(again.lookup('2026-12-30', 1, 'aurora', 'night')).toBeNull();
  });

  it('doesn’t call it a No when the day was already under way', () => {
    const log = new SaidLog(dir());
    log.keep(outlook(9));
    expect(log.lookup('2026-12-30', 1, 'mist', 'morning')).toBeNull();
    expect(log.lookup('2026-12-30', 1, 'inversion', 'morning')?.said).toBe('go');
  });

  it('keeps sightings, one for each thing, and only for days that can be logged', () => {
    const path = join(dir(), 'sightings.json');
    const s = new SightingStore(path);
    const input = sightingInput.parse({
      hill: 1,
      date: '2026-12-30',
      condition: 'inversion',
      period: 'morning',
      seen: 'yes',
    });
    s.add(input, 'Ben Ledi', { said: 'go', score: 88 }, 1);
    s.add({ ...input, seen: 'partly', note: 'Broke up by ten' }, 'Ben Ledi', null, 2);
    const kept = new SightingStore(path).list();
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ seen: 'partly', said: null, name: 'Ben Ledi' });
    expect(s.remove(kept[0]!.id)).toBe(true);
    expect(s.remove(kept[0]!.id)).toBe(false);
    const now = Date.UTC(2026, 11, 30, 12);
    expect(SightingStore.dateProblem('2026-12-30', now)).toBeNull();
    expect(SightingStore.dateProblem('2026-12-31', now)).toMatch(/hasn’t happened/);
    expect(SightingStore.dateProblem('2026-11-01', now)).toMatch(/last 30 days/);
    expect(() => sightingInput.parse({ ...input, who: 'me' })).toThrow();
  });
});
