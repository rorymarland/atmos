import { describe, expect, it } from 'vitest';
import { directionsUrl, planDays, planIcs, type PlanHill, type PlanInput } from './day-plan';
import { specialness, type OutlookData, type OutlookEntry } from './outlook-data';

const DAY = Date.UTC(2027, 0, 2);
const h = (x: number) => DAY / 1000 + x * 3600;
const hill = (number: number, name: string, lat: number, lon: number, metres = 700): PlanHill => ({
  number,
  name,
  lat,
  lon,
  metres,
  zone: `z${number}`,
});
const hills = new Map(
  [
    hill(1, 'Ben Ledi', 56.257, -4.322, 879),
    hill(2, 'Ben Vrackie', 56.746, -3.721, 841),
    hill(3, 'Loch Tummel view', 56.71, -3.86, 200),
    hill(4, 'Ben Nevis', 56.797, -5.004, 1345),
    hill(5, 'Tinto', 55.592, -3.655, 711),
  ].map((x) => [x.number, x]),
);
const e = (n: number, v: 0 | 1, s: number, at: number, until: number): OutlookEntry => [
  n,
  v,
  s,
  h(at),
  h(until),
];
const conditions: OutlookData['days'][number]['conditions'] = {
  inversion: { morning: [e(1, 0, 90, 8, 10.8)] },
  walking: {
    morning: [e(1, 0, 80, 9, 11)],
    day: [e(2, 0, 85, 12, 15.8), e(5, 0, 70, 12, 15.8), e(1, 1, 50, 12, 15.8)],
  },
  sky: { evening: [e(3, 0, 88, 15, 16.6), e(5, 0, 60, 15, 16.6)] },
  astro: { night: [e(3, 0, 80, 19, 31)] },
  // Snow up Ben Nevis, but it isn't fit to walk.
  snow: { day: [e(4, 0, 99, 12, 15.8)] },
};
const outlook: OutlookData = {
  schema_version: 1,
  generated_at: '',
  version: 'v',
  places: 5,
  labels: {
    inversion: 'Cloud inversion',
    walking: 'Hill walking',
    sky: 'Golden-hour sky',
    astro: 'Stars',
    snow: 'Snow',
  },
  valleys: { z1: 150, z2: 200, z3: 150, z4: 50, z5: 250 },
  days: [{ date: '2027-01-02', day_offset: 0, conditions }],
};
const home = { lat: 55.95, lon: -3.19 };
const input = (over: Partial<PlanInput> = {}): PlanInput => ({
  outlook,
  date: '2027-01-02',
  hills,
  summit: new Set(['inversion', 'walking', 'snow']),
  lochside: new Set(['reflections']),
  home,
  dayStart: DAY,
  sun: () => ({ sunrise: DAY + 8.75 * 3_600_000, sunset: DAY + 15.85 * 3_600_000 }),
  maxDriveMinutes: 420,
  notBefore: DAY,
  stars: true,
  pace: 'steady',
  ...over,
});

/** Plans, insisting there are some, so a loop over them can't pass by being empty. */
const some = (over: Partial<PlanInput> = {}) => {
  const plans = planDays(input(over));
  expect(plans.length).toBeGreaterThan(0);
  return plans;
};

describe('a day out', () => {
  it('only makes plans that can be done, in order and home again', () => {
    const plans = some();
    expect(plans.length).toBeGreaterThan(0);
    for (const p of plans) {
      let free = p.leaveAt;
      for (const s of p.stops) {
        expect(s.parkAt).toBeGreaterThanOrEqual(free + s.driveMinutes * 60_000 - 1);
        expect(s.from).toBe(s.parkAt + s.upMinutes * 60_000);
        expect(s.backAt).toBe(s.to + s.downMinutes * 60_000);
        free = s.backAt;
      }
      expect(p.homeAt).toBe(free + p.driveHomeMinutes * 60_000);
      expect(p.driveMinutes).toBeLessThanOrEqual(420);
    }
    const best = plans[0]!;
    expect(best.stops.length).toBeGreaterThanOrEqual(2);
    expect(best.stops.map((s) => s.hill.name)).toContain('Loch Tummel view');
  });

  it('never sends anyone up a hill that isn’t fit to walk', () => {
    for (const p of some({ maxDriveMinutes: 900 }))
      expect(p.stops.some((s) => s.hill.name === 'Ben Nevis')).toBe(false);
  });

  it('doesn’t climb in the dark for something just as good from the bottom', () => {
    const o = structuredClone(outlook);
    o.days[0]!.conditions = {
      sky: { morning: [e(5, 0, 90, 8, 9.8)] },
      walking: { morning: [e(5, 0, 90, 9, 11)] },
    };
    const s = planDays(input({ outlook: o }))[0]!.stops[0]!;
    expect(s.conditions.map((c) => c.id)).toEqual(['sky']);
    expect(s.upMinutes).toBe(0);
    expect(s.dark).toBe(false);
  });

  it('keeps to the drive limit, the start time and the stars choice', () => {
    for (const p of some({ maxDriveMinutes: 150 })) {
      expect(p.driveMinutes).toBeLessThanOrEqual(150);
      expect(p.stops.every((s) => s.hill.name === 'Tinto')).toBe(true);
    }
    const late = DAY + 11 * 3_600_000;
    for (const p of some({ notBefore: late, stars: false })) {
      expect(p.leaveAt).toBeGreaterThanOrEqual(late);
      expect(p.stops.every((s) => s.slot !== 'night' && s.slot !== 'morning')).toBe(true);
    }
    expect(planDays(input({ date: '2027-01-09' }))).toEqual([]);
  });

  it('gets daytime walks down before sunset, and says when a walk is in the dark', () => {
    for (const p of some())
      for (const s of p.stops) {
        if (s.slot === 'day') expect(s.backAt).toBeLessThanOrEqual(DAY + 15.85 * 3_600_000);
        // Up for 08:30 on Ben Ledi in January is a walk in the dark.
        if (s.slot === 'morning' && s.hill.number === 1) expect(s.dark).toBe(true);
      }
  });

  it('offers alternatives somewhere else', () => {
    const plans = some();
    const seen = new Set<number>();
    for (const p of plans) {
      const here = new Set(p.stops.map((s) => s.hill.number));
      for (const n of here) expect(seen.has(n)).toBe(false);
      for (const n of here) seen.add(n);
    }
  });

  it('writes directions and a calendar file', () => {
    const p = planDays(input())[0]!;
    expect(directionsUrl(p, home)).toContain('origin=55.95000%2C-3.19000');
    const ics = planIcs(p, 'https://atmos.example', '2027-01-02');
    expect(ics.match(/BEGIN:VEVENT/g)).toHaveLength(p.stops.length + 1);
    expect(ics.split('\r\n').every((l) => new TextEncoder().encode(l).length <= 75)).toBe(true);
    expect(ics).toMatch(/DTSTART:20270102T\d{6}Z/);
  });
});

describe('how special a condition is', () => {
  it('counts for more the fewer hills have it', () => {
    const many = Array.from({ length: 1000 }, (_, n) => e(n, 0, 90, 12, 15));
    const s = specialness({
      labels: { wave: 'Wave', inv: 'Inversion', none: 'None' },
      places: 2000,
      days: [
        {
          date: 'd',
          day_offset: 0,
          conditions: { wave: { day: many }, inv: { morning: many.slice(0, 5) } },
        },
      ],
    });
    expect(s.inv).toBeGreaterThan(s.wave! * 4);
    expect(s.none).toBe(1);
  });
});
