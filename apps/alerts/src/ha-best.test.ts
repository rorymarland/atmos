import { describe, expect, it } from 'vitest';
import { bestNearHome, parseBestQuery, type BestQuery } from './ha-best';
import type { OutlookData } from './outlook';

// Edinburgh-ish home; hills about 45, 70 and 170 road miles away.
const home = { lat: 55.95, lon: -3.19 };
const hills = new Map([
  [1, { name: 'Ben Ledi', metres: 879, lat: 56.257, lon: -4.322 }],
  [2, { name: 'Ben Lawers', metres: 1214, lat: 56.545, lon: -4.221 }],
  [3, { name: 'Ben Nevis', metres: 1345, lat: 56.797, lon: -5.004 }],
]);
const at = (h: number) => Date.UTC(2026, 11, 23, h) / 1000;
const NOW = Date.UTC(2026, 11, 22, 17);
const outlook: OutlookData = {
  schema_version: 1,
  generated_at: '2026-12-22T17:00:00.000Z',
  version: 'v',
  labels: { inversion: 'Cloud inversion', astro: 'Milky Way and stars', snow: 'Snow on the tops' },
  places: 3,
  days: [
    { date: '2026-12-22', day_offset: 0, conditions: {} },
    {
      date: '2026-12-23',
      day_offset: 1,
      conditions: {
        inversion: {
          morning: [
            [3, 0, 95, at(8), at(9)],
            [1, 0, 81, at(8), at(9)],
            [2, 1, 60, at(9), at(10)],
          ],
          day: [[1, 0, 70, at(12), at(13)]],
        },
        astro: { night: [[2, 1, 55, at(22), at(23)]] },
      },
    },
  ],
};
const q = (over: Partial<BestQuery> = {}): BestQuery => ({
  day: 1,
  maxMiles: 100,
  limit: 3,
  conditions: null,
  includeMaybe: false,
  ...over,
});

describe("Home Assistant's best places", () => {
  it('lists the Go’s within the drive, once per hill, best first', () => {
    const r = bestNearHome(outlook, hills, home, q(), 'https://atmos.example', NOW)!;
    expect(r.date).toBe('2026-12-23');
    const inv = r.conditions.find((c) => c.id === 'inversion')!;
    // Ben Nevis is too far; Ben Ledi's morning beats its daytime.
    expect(inv.go).toBe(1);
    expect(inv.maybe).toBe(1);
    expect(inv.best).toHaveLength(1);
    expect(inv.best[0]).toMatchObject({
      hill: 'Ben Ledi',
      verdict: 'go',
      period: 'morning',
      best_at: '2026-12-23T08:00:00.000Z',
      url: 'https://atmos.example/?hill=1&date=2026-12-23',
    });
    expect(inv.best[0]!.drive_miles).toBeLessThanOrEqual(100);
    expect(r.go_total).toBe(1);
    expect(r.summary).toMatch(
      /^Tomorrow within 100 miles: Cloud inversion at Ben Ledi \(morning, best about 08:00, 1 h \d\d drive\)\.$/,
    );
  });

  it('includes Maybes when asked, and says so when there are no Go’s', () => {
    const r = bestNearHome(
      outlook,
      hills,
      home,
      q({ includeMaybe: true, conditions: ['astro'] }),
      '',
      NOW,
    )!;
    expect(r.conditions).toHaveLength(1);
    expect(r.conditions[0]!.best[0]).toMatchObject({ hill: 'Ben Lawers', verdict: 'maybe' });
    expect(r.summary).toMatch(
      /^No Go's within 100 miles tomorrow\. Best Maybe: Milky Way and stars at Ben Lawers/,
    );
    const quiet = bestNearHome(outlook, hills, home, q({ day: 0 }), '', NOW)!;
    expect(quiet.summary).toBe('Nothing looking good within 100 miles today.');
    // The far hill comes in with a longer drive.
    const far = bestNearHome(outlook, hills, home, q({ maxMiles: 300 }), '', NOW)!;
    expect(far.conditions.find((c) => c.id === 'inversion')!.best[0]!.hill).toBe('Ben Nevis');
  });

  it('leaves out parts of the day that are over, and goes by the date', () => {
    // 10:30 on the 23rd, with the outlook made on the 22nd: "today" is its second day.
    const later = Date.UTC(2026, 11, 23, 10, 30);
    const r = bestNearHome(outlook, hills, home, q({ day: 0 }), '', later)!;
    expect(r.date).toBe('2026-12-23');
    const inv = r.conditions.find((c) => c.id === 'inversion')!;
    expect(inv.best[0]).toMatchObject({ hill: 'Ben Ledi', period: 'day' });
    expect(inv.maybe).toBe(0);
    const night = bestNearHome(
      outlook,
      hills,
      home,
      q({ day: 0 }),
      '',
      Date.UTC(2026, 11, 23, 17),
    )!;
    expect(night.go_total).toBe(0);
    expect(night.summary).toBe("No Go's within 100 miles today, but Maybes for 1 condition.");
  });

  it('checks the query', () => {
    expect(parseBestQuery(new URLSearchParams(''))).toEqual(q({ day: 0 }));
    expect(parseBestQuery(new URLSearchParams('day=5'))).toHaveProperty('error');
    expect(parseBestQuery(new URLSearchParams('max_miles=0'))).toHaveProperty('error');
    expect(parseBestQuery(new URLSearchParams('limit=50'))).toHaveProperty('error');
    expect(
      parseBestQuery(
        new URLSearchParams('day=2&max_miles=60&limit=5&conditions=inversion,snow&maybe=1'),
      ),
    ).toEqual({
      day: 2,
      maxMiles: 60,
      limit: 5,
      conditions: ['inversion', 'snow'],
      includeMaybe: true,
    });
  });
});
