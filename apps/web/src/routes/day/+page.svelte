<script lang="ts">
  /**
   * A day out: sunrise, a walk, sunset and the stars, chained into plans that can be driven
   * and walked from home. Worked out here from the server's outlook, so the start point
   * never leaves the browser.
   */
  import { onMount } from 'svelte';
  import { formatDuration, zonedStart } from '#lib/day-page.ts';
  import DayTimeline from '#lib/components/DayTimeline.svelte';
  import VerdictMark from '#lib/components/VerdictMark.svelte';
  import { conditions } from '#lib/conditions.svelte.ts';
  import { directionsUrl, planDays, planIcs, type DayPlan, type PlanHill } from '#lib/day-plan.ts';
  import type { OutlookData } from '#lib/outlook-data.ts';
  import { settings } from '#lib/settings.svelte.ts';
  import { sunTimes, type Period } from '#lib/sun.ts';
  import { dayLabel, formatClock, formatTime, londonMidnight } from '#lib/time.ts';

  const KEY = 'atmos.day';
  const saved = (() => {
    try {
      return JSON.parse(localStorage.getItem(KEY) ?? '{}') as { hours?: number; stars?: boolean };
    } catch {
      return {};
    }
  })();

  let outlook = $state.raw<OutlookData | null>(null);
  let failed = $state(false);
  let now = $state(Date.now());
  let offset = $state(1);
  let hours = $state(saved.hours ?? 5);
  /** Follows the slider; the plans wait until it's let go. */
  let draft = $state(saved.hours ?? 5);
  let stars = $state(saved.stars ?? true);

  $effect(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify({ hours, stars }));
    } catch {
      /* storage off */
    }
  });

  const SLOT: Record<Period, string> = {
    morning: 'First light',
    day: 'Daytime',
    evening: 'Last light',
    night: 'After dark',
  };
  const start = $derived(settings.home ?? settings.start);
  const dayStart = $derived(londonMidnight(offset, now));
  const date = $derived(outlook?.days.find((d) => d.date === dateOf(dayStart))?.date ?? null);

  function dateOf(t: number) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(t + 12 * 3_600_000);
  }

  const hills = $derived.by(() => {
    const d = conditions.data;
    if (!d) return null;
    return new Map<number, PlanHill>(
      d.hills.map((h) => [
        h.number,
        { number: h.number, name: h.name, lat: h.lat, lon: h.lon, metres: h.metres, zone: d.zones[h.zone]?.id ?? '' },
      ]),
    );
  });
  const summit = $derived(
    new Set(
      Object.entries(conditions.data?.config.profiles ?? {})
        .filter(([, p]) => p.scope === 'summit')
        .map(([id]) => id),
    ),
  );

  const lochside = $derived(
    new Set(
      Object.entries(conditions.data?.config.profiles ?? {})
        .filter(([, p]) => p.water)
        .map(([id]) => id),
    ),
  );

  const plans = $derived.by((): DayPlan[] | null => {
    if (!outlook || !hills || !start || !date) return null;
    const wake = settings.earliestUp ? zonedStart(dayStart, settings.earliestUp) + settings.readyMinutes * 60_000 : -Infinity;
    return planDays({
      outlook,
      date,
      hills,
      summit,
      lochside,
      home: start,
      dayStart,
      sun: (p) => sunTimes(p.lat, p.lon, offset, now),
      maxDriveMinutes: hours * 60,
      notBefore: Math.max(now, wake, dayStart - 4 * 3_600_000),
      stars,
      pace: settings.pace,
    });
  });

  async function load() {
    now = Date.now();
    try {
      const res = await fetch('/api/outlook', { cache: 'no-cache' });
      if (!res.ok) throw new Error(String(res.status));
      outlook = (await res.json()) as OutlookData;
      failed = false;
    } catch {
      if (!outlook) failed = true;
    }
  }
  onMount(() => {
    const q = Number(new URLSearchParams(location.search).get('day'));
    if (Number.isInteger(q) && location.search.includes('day=') && q >= 0 && q <= 4) offset = q;
    void load();
    const t = setInterval(load, 10 * 60_000);
    return () => clearInterval(t);
  });

  function saveIcs(p: DayPlan) {
    const url = URL.createObjectURL(
      new Blob([planIcs(p, location.origin, date!)], { type: 'text/calendar;charset=utf-8' }),
    );
    const a = document.createElement('a');
    a.href = url;
    a.download = `atmos-${date}.ics`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
  /** "Sunrise at Ben Ledi, then Ben Vrackie". */
  const title = (p: DayPlan) =>
    p.stops
      .map((s) => s.hill.name)
      .filter((n, i, a) => n !== a[i - 1])
      .join(', then ');
</script>

<svelte:head><title>A day out · Atmos</title></svelte:head>

<section class="page">
  <h1>A day out</h1>
  <p class="lede">
    First light, a walk, last light and the stars, joined into days you could really do from {start ? start.label : 'home'}. The rarer a condition is this week, the more it counts.
  </p>

  <div class="controls">
    <div class="chips" role="group" aria-label="Day">
      {#each [0, 1, 2, 3, 4] as d (d)}
        <button class="chip" aria-pressed={offset === d} onclick={() => (offset = d)}>{dayLabel(d, now)}</button>
      {/each}
    </div>
    <label class="hours">
      <span>Up to <strong>{draft}</strong> hour{draft === 1 ? '' : 's'} of driving, there and back</span>
      <input type="range" min="1" max="12" step="1" bind:value={draft} onchange={() => (hours = draft)} />
    </label>
    <label class="check"><input type="checkbox" bind:checked={stars} /> Stay out for the stars</label>
  </div>

  {#if failed}
    <p class="note">This needs the Atmos server container, which scores the week. It isn’t answering.</p>
  {:else if !start}
    <p class="note"><a href="/settings#home">Set a home</a> and Atmos can plan a day from there. It stays in this browser.</p>
  {:else if !outlook || !hills}
    <p class="note">Loading the week…</p>
  {:else if !plans || plans.length === 0}
    <p class="note">
      Nothing worth the drive {dayLabel(offset, now).toLowerCase() === 'today' ? 'for the rest of today' : 'that day'} within {hours} hour{hours === 1 ? '' : 's'} of driving. Try another day{hours < 12 ? ' or a longer drive' : ''}.
    </p>
  {:else}
    {#each plans as p, n (n)}
      <article>
        <p class="rank small">{n === 0 ? 'Best plan' : 'Or somewhere else'}</p>
        <h2>{title(p)}</h2>
        <p class="sum">
          Leave at <strong>{formatClock(p.leaveAt, dayStart)}</strong>, home about <strong>{formatTime(p.homeAt)}</strong>. About {formatDuration(p.driveMinutes)} of driving, {p.driveMiles} miles.
        </p>
        <DayTimeline plan={p} />
        <ol>
          {#each p.stops as s, k (k)}
            <li>
              <span class="num" aria-hidden="true">{k + 1}</span>
              <div>
                <p class="when small">
                  {SLOT[s.slot]}, {formatTime(s.from)} to {formatTime(s.to)}
                </p>
                <h3><a href="/?hill={s.hill.number}&date={date}">{s.hill.name}</a> <span class="small muted">{Math.round(s.hill.metres)} m</span></h3>
                <ul class="conds">
                  {#each s.conditions.slice(0, 3) as c (c.id)}
                    <li><VerdictMark verdict={c.verdict} confidence={null} /> {c.label} <span class="muted small">{c.score}%</span></li>
                  {/each}
                </ul>
                <p class="small muted">
                  {#if s.driveMinutes}Drive {formatDuration(s.driveMinutes)}{:else}Already there{/if}{#if s.upMinutes}, park about {formatTime(s.parkAt)}, up in {formatDuration(s.upMinutes)}, back at the car {formatTime(s.backAt)}{:else}, no climb: it’s judged from {s.conditions.every((c) => lochside.has(c.id)) ? 'the lochside' : 'the valley'}{/if}.
                </p>
                {#if s.dark}<p class="small dark">Part of this walk is in the dark: take a head torch and know the way.</p>{/if}
              </div>
            </li>
          {/each}
        </ol>
        <p class="actions">
          <a class="btn" href={directionsUrl(p, start)} target="_blank" rel="noopener">Route in Google Maps</a>
          <button class="btn" onclick={() => saveIcs(p)}>Save to calendar</button>
        </p>
      </article>
    {/each}
    <p class="small muted">
      Drives are estimates from distance, walks from the climb, and stops may be the hill itself rather than the car park: check the route, the light and the mountain forecast before you go. Hills only appear for a walk when the walking forecast is a Go or Maybe there.
    </p>
  {/if}
</section>

<style>
  .page {
    max-width: 820px;
    margin: 0 auto;
    padding: 20px 16px 40px;
  }
  .lede {
    margin: 4px 0 16px;
    color: var(--ink-soft);
    max-width: 65ch;
  }
  .note {
    color: var(--ink-soft);
    margin: 18px 0;
  }
  .controls {
    display: flex;
    flex-wrap: wrap;
    gap: 12px 28px;
    align-items: center;
    margin-bottom: 18px;
  }
  .hours {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: min(100%, 290px);
  }
  .check {
    display: flex;
    gap: 8px;
    align-items: center;
  }
  article {
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: 12px;
    padding: 16px 18px;
    margin-bottom: 16px;
  }
  .rank {
    color: var(--ink-soft);
  }
  .sum {
    margin-top: 4px;
  }
  ol {
    list-style: none;
    margin: 12px 0 0;
    padding: 0;
    display: grid;
    gap: 14px;
  }
  ol > li {
    display: grid;
    grid-template-columns: 28px 1fr;
    gap: 10px;
  }
  .num {
    width: 26px;
    height: 26px;
    display: grid;
    place-items: center;
    border-radius: 6px;
    background: var(--ink);
    color: var(--surface);
    font-weight: 700;
    font-size: 0.875rem;
  }
  .when {
    color: var(--ink-soft);
  }
  .conds {
    list-style: none;
    padding: 0;
    margin: 4px 0;
    display: flex;
    flex-wrap: wrap;
    gap: 2px 16px;
  }
  .conds li {
    display: flex;
    gap: 6px;
    align-items: center;
  }
  .dark {
    border-left: 3px solid var(--gold);
    padding-left: 8px;
    margin-top: 4px;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 16px;
  }
  .btn {
    border: 1px solid var(--line);
    background: var(--paper);
    border-radius: 8px;
    padding: 7px 13px;
    text-decoration: none;
  }
</style>
