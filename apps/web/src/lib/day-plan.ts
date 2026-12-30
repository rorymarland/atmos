/**
 * A day out: from the outlook, up to four stops (first light, daytime, last light, stars)
 * that can really be driven and walked between, from home and back. Pure, so it's tested
 * without a browser. Drives and walks are the same estimates used everywhere else.
 */
import {
  descentMinutes,
  distanceMiles,
  estimateDrive,
  estimateSummitWalk,
  type LatLon,
  type Pace,
} from '@atmos/engine';
import { specialness, type OutlookData } from './outlook-data';
import type { Period } from './sun';

const MIN = 60_000;
const HOUR = 60 * MIN;
export const SLOTS: Period[] = ['morning', 'day', 'evening', 'night'];
/** In place this long either side of the best moment. */
const LINGER = 30 * MIN;
/** Candidates kept per part of the day, and per area so partners nearby stay in. */
const KEEP = 60;
const KEEP_PER_ZONE = 4;
const BEAM_PER_STOP = 5;
/** What an hour's driving, waiting, or walking in the dark costs, in points. */
const DRIVE_COST = 9;
const WAIT_COST = 3;
const DARK_COST = 6;
/** Nobody wants the last stop at 3 in the morning. */
const LATEST_STARS_H = 25;

export interface PlanHill extends LatLon {
  number: number;
  name: string;
  metres: number;
  zone: string;
}

export interface PlanInput {
  outlook: OutlookData;
  date: string;
  hills: ReadonlyMap<number, PlanHill>;
  /** Conditions judged at the summit: they need the walk up. */
  summit: ReadonlySet<string>;
  /** Conditions judged at the hill's loch. */
  lochside: ReadonlySet<string>;
  home: LatLon;
  /** Midnight at the start of the day, and the sun for a place on it (epoch ms). */
  dayStart: number;
  sun: (p: LatLon) => { sunrise: number | null; sunset: number | null };
  /** All the driving, there and back, minutes. */
  maxDriveMinutes: number;
  /** Don't leave home before this. */
  notBefore: number;
  stars: boolean;
  pace: Pace;
}

export interface PlanCondition {
  id: string;
  label: string;
  verdict: 'go' | 'maybe';
  score: number;
}

export interface PlanStop {
  slot: Period;
  hill: PlanHill;
  conditions: PlanCondition[];
  /** Drive from the stop before (or home). */
  driveMinutes: number;
  driveMiles: number;
  /** At the car, in place from and to, and back at the car. */
  parkAt: number;
  from: number;
  to: number;
  backAt: number;
  upMinutes: number;
  downMinutes: number;
  /** Part of the walk is before sunrise or after sunset. */
  dark: boolean;
  value: number;
}

export interface DayPlan {
  stops: PlanStop[];
  leaveAt: number;
  homeAt: number;
  driveHomeMinutes: number;
  driveMinutes: number;
  driveMiles: number;
  score: number;
}

interface Candidate {
  slot: Period;
  hill: PlanHill;
  conditions: PlanCondition[];
  value: number;
  /** The best moment. */
  at: number;
  until: number;
  up: number;
  down: number;
  sunrise: number;
  sunset: number;
}

const round = (h: PlanHill) => ({ lat: h.lat, lon: h.lon });

function candidates(i: PlanInput): Map<Period, Candidate[]> {
  const day = i.outlook.days.find((d) => d.date === i.date);
  const out = new Map<Period, Candidate[]>(SLOTS.map((s) => [s, []]));
  if (!day) return out;
  const special = specialness(i.outlook);
  // Hills fit to walk, by part of the day: nobody's sent up one in bad weather.
  const walkable = new Set<string>();
  for (const [period, list] of Object.entries(day.conditions['walking'] ?? {}))
    for (const e of list) walkable.add(`${period}|${e[0]}`);

  for (const slot of SLOTS) {
    if (slot === 'night' && !i.stars) continue;
    const at = new Map<
      number,
      {
        conditions: { c: PlanCondition; value: number }[];
        best: number;
        until: number;
        summit: boolean;
        top: number;
      }
    >();
    for (const [id, periods] of Object.entries(day.conditions)) {
      const summit = i.summit.has(id);
      for (const [n, v, score, bestAt, until] of periods[slot] ?? []) {
        if (until * 1000 <= i.notBefore) continue;
        if (summit && !walkable.has(`${slot}|${n}`)) continue;
        // At first and last light a walk isn't the point: it only says the hill's fit to climb.
        if (id === 'walking' && slot !== 'day') continue;
        const weight = id === 'walking' ? 0.55 : (special[id] ?? 0.1);
        const value = score * weight * (v === 0 ? 1 : 0.4);
        const c: PlanCondition = {
          id,
          label: i.outlook.labels[id] ?? id,
          verdict: v === 0 ? 'go' : 'maybe',
          score,
        };
        const was = at.get(n) ?? {
          conditions: [],
          best: 0,
          until: Infinity,
          summit: false,
          top: 0,
        };
        was.conditions.push({ c, value });
        // The most telling condition sets the time.
        if (value > was.top) {
          was.top = value;
          // The main condition says whether it's worth the climb.
          was.summit = summit;
          was.best = (bestAt ?? until - 3600) * 1000 + LINGER;
        }
        was.until = Math.min(was.until, until * 1000);
        at.set(n, was);
      }
    }
    const list: Candidate[] = [];
    for (const [n, c] of at) {
      const hill = i.hills.get(n);
      if (!hill) continue;
      const drive = estimateDrive(i.home, hill);
      if (drive.minutes * 2 > i.maxDriveMinutes) continue;
      // What can be seen from where you'd be: lochs aren't at the top, nor inversions at the foot.
      const here = c.conditions.filter((x) =>
        c.summit ? !i.lochside.has(x.c.id) : !i.summit.has(x.c.id),
      );
      const vals = here.map((x) => x.value);
      const top = Math.max(...vals);
      const value = top + 0.3 * (vals.reduce((a, b) => a + b, 0) - top);
      const sun = i.sun(round(hill));
      const walk = estimateSummitWalk(
        hill.metres,
        i.outlook.valleys?.[hill.zone] ?? hill.metres * 0.25,
        i.pace,
      );
      const best = Math.min(c.best, c.until);
      if (slot === 'night' && best > i.dayStart + LATEST_STARS_H * HOUR) continue;
      list.push({
        slot,
        hill,
        conditions: here.sort((a, b) => b.value - a.value).map((x) => x.c),
        value,
        at: best,
        until: c.until,
        up: c.summit ? walk.minutes : 0,
        down: c.summit ? descentMinutes(walk.distanceKm, i.pace) : 0,
        sunrise: sun.sunrise ?? i.dayStart + 8 * HOUR,
        sunset: sun.sunset ?? i.dayStart + 16 * HOUR,
      });
    }
    // Worth of a stop on its own, driving included, keeping a few from every area.
    const worth = (c: Candidate) =>
      c.value - (estimateDrive(i.home, c.hill).minutes / 60) * DRIVE_COST;
    list.sort((a, b) => worth(b) - worth(a));
    const perZone = new Map<string, number>();
    out.set(
      slot,
      list
        .filter((c) => {
          const k = perZone.get(c.hill.zone) ?? 0;
          perZone.set(c.hill.zone, k + 1);
          return k < KEEP_PER_ZONE;
        })
        .slice(0, KEEP),
    );
  }
  return out;
}

interface State {
  stops: PlanStop[];
  last: LatLon;
  freeAt: number;
  drive: number;
  miles: number;
  score: number;
}

/** Adds a stop, or null when it can't be reached in time or is too much driving. */
function extend(s: State, c: Candidate, i: PlanInput): State | null {
  const same = s.stops.length > 0 && s.stops[s.stops.length - 1]!.hill.number === c.hill.number;
  const leg = same ? { minutes: 0, roadMiles: 0 } : estimateDrive(s.last, c.hill);
  const homeLeg = estimateDrive(c.hill, i.home);
  if (s.drive + leg.minutes + homeLeg.minutes > i.maxDriveMinutes) return null;
  const earliest = s.freeAt + (leg.minutes + c.up) * MIN;
  let at = c.at;
  let offBest = 0;
  if (c.slot === 'day') {
    // Daytime stops can move, but only within daylight, and down again before sunset.
    at = Math.max(c.at, earliest + LINGER, c.sunrise + LINGER);
    const latest = Math.min(c.until, c.sunset - c.down * MIN - LINGER);
    if (at > latest) at = latest;
    if (at - LINGER < earliest || at < c.sunrise) return null;
    offBest = Math.abs(at - c.at) / HOUR;
  } else if (earliest > at - LINGER / 2) return null;
  const from = Math.max(earliest, at - LINGER);
  const to = at + LINGER;
  const parkAt = from - c.up * MIN;
  const backAt = to + c.down * MIN;
  const dark = c.up + c.down > 0 && (parkAt < c.sunrise - 30 * MIN || backAt > c.sunset + 30 * MIN);
  // Waiting for the first stop is time in bed, not waiting.
  const wait = s.stops.length ? Math.max(0, parkAt - s.freeAt - leg.minutes * MIN) / HOUR : 0;
  // The same hill again is a fine plan, but somewhere new is worth more.
  const again = s.stops.some((x) => x.hill.number === c.hill.number) ? 0.8 : 1;
  const value = c.value * again * Math.max(0.5, 1 - 0.08 * offBest);
  const stop: PlanStop = {
    slot: c.slot,
    hill: c.hill,
    conditions: c.conditions,
    driveMinutes: leg.minutes,
    driveMiles: leg.roadMiles,
    parkAt,
    from,
    to,
    backAt,
    upMinutes: c.up,
    downMinutes: c.down,
    dark,
    value,
  };
  return {
    stops: [...s.stops, stop],
    last: c.hill,
    freeAt: backAt,
    drive: s.drive + leg.minutes,
    miles: s.miles + leg.roadMiles,
    score:
      s.score + value - (leg.minutes / 60) * DRIVE_COST - wait * WAIT_COST - (dark ? DARK_COST : 0),
  };
}

function best(i: PlanInput, slots: Map<Period, Candidate[]>): DayPlan | null {
  const start: State = {
    stops: [],
    last: i.home,
    freeAt: i.notBefore,
    drive: 0,
    miles: 0,
    score: 0,
  };
  let states: State[] = [start];
  for (const slot of SLOTS) {
    const next: State[] = [];
    for (const c of slots.get(slot) ?? []) {
      const here: State[] = [];
      for (const s of states) {
        const e = extend(s, c, i);
        if (e) here.push(e);
      }
      here.sort((a, b) => b.score - a.score);
      next.push(...here.slice(0, BEAM_PER_STOP));
    }
    states = [...states, ...next];
  }
  let top: DayPlan | null = null;
  for (const s of states) {
    if (!s.stops.length) continue;
    const back = estimateDrive(s.last, i.home);
    const score = s.score - (back.minutes / 60) * DRIVE_COST;
    if (score <= 0 || (top && score <= top.score)) continue;
    const first = s.stops[0]!;
    top = {
      stops: s.stops,
      leaveAt: first.parkAt - first.driveMinutes * MIN,
      homeAt: s.freeAt + back.minutes * MIN,
      driveHomeMinutes: back.minutes,
      driveMinutes: s.drive + back.minutes,
      driveMiles: Math.round(s.miles + back.roadMiles),
      score,
    };
  }
  return top;
}

/** The best day out, then others in different places: up to `count`, best first. */
export function planDays(i: PlanInput, count = 3): DayPlan[] {
  let slots = candidates(i);
  const plans: DayPlan[] = [];
  while (plans.length < count) {
    const p = best(i, slots);
    if (!p) break;
    plans.push(p);
    // The next one goes somewhere else: nothing within 12 miles of any of this one's stops.
    slots = new Map(
      [...slots].map(([k, l]) => [
        k,
        l.filter((c) => p.stops.every((s) => distanceMiles(c.hill, s.hill) > 12)),
      ]),
    );
  }
  return plans;
}

/** Google Maps directions for the whole loop. */
export function directionsUrl(plan: DayPlan, home: LatLon): string {
  const at = (p: LatLon) => `${p.lat.toFixed(5)},${p.lon.toFixed(5)}`;
  const points = plan.stops.map((s) => at(s.hill)).filter((p, n, a) => p !== a[n - 1]);
  const q = new URLSearchParams({
    api: '1',
    origin: at(home),
    destination: at(home),
    waypoints: points.join('|'),
    travelmode: 'driving',
  });
  return `https://www.google.com/maps/dir/?${q}`;
}

/** The plan as a calendar file: one entry a stop, and one for setting off. */
export function planIcs(plan: DayPlan, siteUrl: string, date: string, now = Date.now()): string {
  const t = (ms: number) => new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, '');
  const esc = (s: string) => s.replace(/[\\;,]/g, (c) => `\\${c}`).replace(/\n/g, '\\n');
  // Lines are folded at 75 octets, as the format asks.
  const fold = (line: string) => {
    const out: string[] = [];
    let cur = '';
    let size = 0;
    for (const ch of line) {
      const n = new TextEncoder().encode(ch).length;
      if (size + n > 74) {
        out.push(cur);
        cur = ' ';
        size = 1;
      }
      cur += ch;
      size += n;
    }
    return [...out, cur].join('\r\n');
  };
  const event = (
    id: string,
    from: number,
    to: number,
    title: string,
    about: string,
    where?: PlanHill,
  ) => [
    'BEGIN:VEVENT',
    `UID:atmos-${date}-${id}@atmos`,
    `DTSTAMP:${t(now)}`,
    `DTSTART:${t(from)}`,
    `DTEND:${t(to)}`,
    `SUMMARY:${esc(title)}`,
    `DESCRIPTION:${esc(about)}`,
    ...(where ? [`GEO:${where.lat};${where.lon}`, `LOCATION:${esc(where.name)}`] : []),
    'END:VEVENT',
  ];
  const first = plan.stops[0]!;
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Atmos//Day out//EN',
    ...event(
      'leave',
      plan.leaveAt,
      first.parkAt,
      `Leave for ${first.hill.name}`,
      'Drive time is an estimate.',
    ),
    ...plan.stops.flatMap((s, n) =>
      event(
        `${n}-${s.hill.number}`,
        s.parkAt,
        s.backAt,
        `${s.conditions[0]!.label}: ${s.hill.name}`,
        `${s.conditions.map((c) => `${c.label} (${c.verdict === 'go' ? 'Go' : 'Maybe'}, ${c.score})`).join('\n')}\n${siteUrl}/?hill=${s.hill.number}&date=${date}`,
        s.hill,
      ),
    ),
    'END:VCALENDAR',
  ];
  return lines.map(fold).join('\r\n') + '\r\n';
}
