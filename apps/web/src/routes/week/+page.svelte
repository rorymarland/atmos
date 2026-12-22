<script lang="ts">
  /**
   * The week ahead: for each condition and each of the next five days, how many hills look
   * good within a drive of home, and the best of them. Read from the server's outlook, which
   * scores every listed hill whenever the forecasts change; nothing is worked out here.
   */
  import { onMount } from 'svelte';
  import { estimateDrive, type Hill } from '@atmos/engine';
  import { settings } from '#lib/settings.svelte.ts';
  import { places } from '#lib/places.svelte.ts';
  import { loadStaticData } from '#lib/static-data.ts';
  import { PERIOD_LABELS, type Period } from '#lib/sun.ts';
  import { formatTime } from '#lib/time.ts';

  type Entry = [
    hill: number,
    verdict: 0 | 1,
    score: number,
    bestAt: number | null,
    until: number,
  ];
  interface Outlook {
    generated_at: string;
    labels: Record<string, string>;
    places: number;
    days: { date: string; day_offset: number; conditions: Record<string, Record<string, Entry[]>> }[];
  }

  let outlook = $state.raw<Outlook | null>(null);
  let failed = $state(false);
  let now = $state(Date.now());
  let hills = $state.raw<Map<number, Pick<Hill, 'name' | 'lat' | 'lon' | 'metres'>>>(new Map());
  const saved = (k: string) => (typeof localStorage === 'undefined' ? null : localStorage.getItem(k));
  let maxMiles = $state(Number(saved('atmos.week.miles')) || 100);
  let showMaybe = $state(saved('atmos.week.maybe') === '1');

  $effect(() => {
    try {
      localStorage.setItem('atmos.week.miles', String(maxMiles));
      localStorage.setItem('atmos.week.maybe', showMaybe ? '1' : '0');
    } catch {
      /* private browsing */
    }
  });

  const home = $derived(settings.home);

  /** Estimated road miles from home, per hill (all within reach without a home). */
  const reach = $derived.by(() => {
    // Read here, so a new home, distance or set of hills starts a fresh cache.
    void hills;
    void home;
    void maxMiles;
    const m = new Map<number, { miles: number; minutes: number } | null>();
    return (n: number) => {
      if (!m.has(n)) {
        const h = hills.get(n);
        if (!h) m.set(n, null);
        else if (!home) m.set(n, { miles: 0, minutes: 0 });
        else {
          const d = estimateDrive(home, h);
          m.set(n, d.roadMiles <= maxMiles ? { miles: Math.round(d.roadMiles), minutes: d.minutes } : null);
        }
      }
      return m.get(n)!;
    };
  });

  interface Cell {
    go: number;
    maybe: number;
    best: { number: number; name: string; verdict: 0 | 1; period: string; at: number | null; minutes: number } | null;
  }

  const grid = $derived.by(() => {
    if (!outlook) return null;
    const ids = Object.keys(outlook.labels).sort((a, b) => outlook!.labels[a]!.localeCompare(outlook!.labels[b]!));
    const rows = ids.map((id) => {
      const cells: Cell[] = outlook!.days.map((day) => {
        const go = new Set<number>();
        const maybe = new Set<number>();
        let best: Cell['best'] = null;
        let bestRank = -1;
        for (const [period, entries] of Object.entries(day.conditions[id] ?? {})) {
          for (const [n, v, score, at, until] of entries) {
            // That part of today is over.
            if (until * 1000 <= now) continue;
            const r = reach(n);
            if (!r) continue;
            (v === 0 ? go : maybe).add(n);
            if (v === 1 && !showMaybe) continue;
            // Go before Maybe, then score, then the shorter drive.
            const rank = (v === 0 ? 10_000 : 0) + score * 10 - r.minutes / 100;
            if (rank > bestRank) {
              bestRank = rank;
              best = { number: n, name: hills.get(n)!.name, verdict: v, period, at, minutes: r.minutes };
            }
          }
        }
        for (const n of go) maybe.delete(n);
        return { go: go.size, maybe: maybe.size, best };
      });
      return { id, label: outlook!.labels[id]!, cells };
    });
    const top = Math.max(1, ...rows.flatMap((r) => r.cells.map((c) => c.go)));
    // Days with the most going on, for the headline.
    const totals = outlook.days.map((_, d) => rows.reduce((a, r) => a + (r.cells[d]!.go > 0 ? 1 : 0), 0));
    return { rows, top, totals };
  });

  const bestDay = $derived.by(() => {
    if (!grid || !outlook) return null;
    let d = 0;
    grid.totals.forEach((t, i) => {
      if (t > grid.totals[d]!) d = i;
    });
    return grid.totals[d]! > 0 ? d : null;
  });

  function dayName(d: number, date: string) {
    if (d === 0) return 'Today';
    if (d === 1) return 'Tomorrow';
    return new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', timeZone: 'UTC' }).format(
      Date.parse(`${date}T12:00:00Z`),
    );
  }
  const drive = (m: number) => (m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}` : `${m} min`);
  /** Cell shade: one blue, light to dark, by how many Go's (square root, so a few still show). */
  const shade = (go: number, top: number) => (go ? Math.min(1, Math.sqrt(go / top)) : 0);

  async function load() {
    now = Date.now();
    try {
      const res = await fetch('/api/outlook', { cache: 'no-cache' });
      if (!res.ok) throw new Error(String(res.status));
      outlook = (await res.json()) as Outlook;
      failed = false;
    } catch {
      if (!outlook) failed = true;
    }
  }

  onMount(() => {
    void load();
    void loadStaticData().then((d) => {
      const m = new Map<number, Pick<Hill, 'name' | 'lat' | 'lon' | 'metres'>>(d.hills.map((h) => [h.number, h]));
      for (const p of places.list) m.set(p.number, p);
      hills = m;
    });
    if (places.source === null) void places.load().then(() => {
      const m = new Map(hills);
      for (const p of places.list) m.set(p.number, p);
      hills = m;
    });
    const t = setInterval(load, 10 * 60_000);
    return () => clearInterval(t);
  });
</script>

<svelte:head><title>The week ahead · Atmos</title></svelte:head>

<section class="week">
  <h1>The week ahead</h1>
  <p class="lede">
    How many hills look good for each condition over the next five days, and the best of them. Pick a square to open that hill on that day.
  </p>

  {#if failed}
    <p class="note">The week ahead needs the Atmos server container, which works it out. It isn’t answering.</p>
  {:else if !outlook || !grid}
    <p class="note">Loading the week…</p>
  {:else}
    <div class="controls">
      {#if home}
        <label class="miles">
          <span>Within <strong>{maxMiles}</strong> miles of {home.label}</span>
          <input type="range" min="10" max="300" step="10" bind:value={maxMiles} />
        </label>
      {:else}
        <p class="small muted">Showing the whole UK. <a href="/settings#home">Set a home</a> to see what’s within a drive.</p>
      {/if}
      <label class="check"><input type="checkbox" bind:checked={showMaybe} /> Show Maybes where there’s no Go</label>
    </div>

    {#if bestDay !== null}
      <p class="headline">
        <strong>{dayName(bestDay, outlook.days[bestDay]!.date)}</strong> has the most going on: {grid.totals[bestDay]} condition{grid.totals[bestDay] === 1 ? '' : 's'} with a Go{home ? ' in range' : ''}.
      </p>
    {:else}
      <p class="headline">No Go’s {home ? 'in range ' : ''}all week. {home ? 'Try a longer drive, or ' : ''}{showMaybe ? '' : 'show the Maybes.'}</p>
    {/if}

    <div class="scroll">
      <table>
        <thead>
          <tr>
            <th scope="col">Condition</th>
            {#each outlook.days as day (day.date)}
              <th scope="col">{dayName(day.day_offset, day.date)}</th>
            {/each}
          </tr>
        </thead>
        <tbody>
          {#each grid.rows as row (row.id)}
            <tr class:quiet={row.cells.every((c) => !c.go && (!showMaybe || !c.maybe))}>
              <th scope="row">{row.label}</th>
              {#each row.cells as cell, d (d)}
                {@const s = shade(cell.go, grid.top)}
                <td style="--s:{s}" class:dark={s > 0.55} class:maybe={!cell.go && cell.maybe && showMaybe}>
                  {#if cell.best}
                    <a
                      href="/?hill={cell.best.number}&date={outlook.days[d]!.date}"
                      title="{cell.go} Go{cell.go === 1 ? '' : "'s"}, {cell.maybe} more Maybe{cell.maybe === 1 ? '' : "s"}. Best: {cell.best.name}, {PERIOD_LABELS[cell.best.period as Period] ?? cell.best.period}{cell.best.at ? ` about ${formatTime(cell.best.at * 1000)}` : ''}{home ? `, ${drive(cell.best.minutes)} drive` : ''}"
                    >
                      <span class="n">{cell.go || ''}{#if !cell.go && cell.maybe}<span class="m">{cell.maybe}?</span>{/if}</span>
                      <span class="best">{cell.best.name}</span>
                      <span class="when">{PERIOD_LABELS[cell.best.period as Period] ?? cell.best.period}{cell.best.at ? ` ${formatTime(cell.best.at * 1000)}` : ''}</span>
                    </a>
                  {:else}
                    <span class="none" aria-label="Nothing">·</span>
                  {/if}
                </td>
              {/each}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
    <p class="small muted foot">
      Big number: hills with a Go{home ? ' in range' : ''}; with a question mark, Maybes. Worked out at {formatTime(Date.parse(outlook.generated_at))} from {outlook.places.toLocaleString('en-GB')} hills and places. Aurora and midges aren’t here: see the map.
    </p>
  {/if}
</section>

<style>
  .week {
    max-width: 1100px;
    margin: 0 auto;
    padding: 20px 16px 40px;
  }
  h1 {
    margin: 0 0 4px;
  }
  .lede {
    margin: 0 0 16px;
    color: var(--ink-soft);
    max-width: 65ch;
  }
  .note {
    color: var(--ink-soft);
  }
  .controls {
    display: flex;
    flex-wrap: wrap;
    gap: 10px 28px;
    align-items: center;
    margin-bottom: 12px;
  }
  .miles {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: min(100%, 320px);
  }
  .check {
    display: flex;
    gap: 8px;
    align-items: center;
  }
  .headline {
    margin: 4px 0 14px;
  }
  .scroll {
    overflow-x: auto;
    border: 1px solid var(--line);
    border-radius: 10px;
  }
  table {
    border-collapse: separate;
    border-spacing: 0;
    width: 100%;
    min-width: 720px;
    table-layout: fixed;
  }
  thead th:first-child {
    width: 190px;
  }
  th,
  td {
    border-bottom: 1px solid var(--line);
    text-align: left;
    vertical-align: top;
  }
  thead th {
    font-size: 0.85rem;
    color: var(--ink-soft);
    font-weight: 600;
    padding: 10px;
    background: var(--surface);
  }
  tbody th {
    position: sticky;
    left: 0;
    background: var(--surface);
    font-weight: 600;
    padding: 10px;
    width: 190px;
    z-index: 1;
  }
  tr:last-child th,
  tr:last-child td {
    border-bottom: 0;
  }
  tr.quiet th {
    color: var(--ink-soft);
    font-weight: 400;
  }
  td {
    padding: 0;
    background: color-mix(in srgb, #1757ac calc(var(--s) * 85%), var(--surface));
    border-left: 2px solid var(--surface);
  }
  :global([data-theme='dark']) td {
    background: color-mix(in srgb, #2370cd calc(var(--s) * 90%), var(--surface));
  }
  td.dark,
  td.dark a {
    color: #fff;
  }
  td.maybe {
    background-image: repeating-linear-gradient(135deg, transparent 0 6px, color-mix(in srgb, #338ced 18%, transparent) 6px 8px);
  }
  td a {
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding: 8px 10px;
    color: var(--ink);
    text-decoration: none;
    min-height: 64px;
  }
  td a:hover,
  td a:focus-visible {
    outline: 2px solid #338ced;
    outline-offset: -2px;
  }
  .n {
    font-size: 1.35rem;
    font-weight: 700;
    line-height: 1.1;
    font-variant-numeric: tabular-nums;
  }
  .m {
    font-size: 1rem;
    font-weight: 600;
    opacity: 0.8;
  }
  .best {
    font-size: 0.85rem;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .when {
    font-size: 0.75rem;
    opacity: 0.8;
  }
  .none {
    display: block;
    padding: 8px 10px;
    color: var(--ink-soft);
    opacity: 0.5;
  }
  .foot {
    margin-top: 10px;
  }
  @media (max-width: 640px) {
    table {
      min-width: 600px;
    }
    thead th:first-child,
    tbody th {
      width: 118px;
      font-size: 0.85rem;
    }
  }
</style>
