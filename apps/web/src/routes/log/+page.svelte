<script lang="ts">
  /** "Did it happen?": log what you saw, and see how it compares with what Atmos said. */
  import { onMount } from 'svelte';
  import PlaceSearch from '#lib/components/PlaceSearch.svelte';
  import { conditions } from '#lib/conditions.svelte.ts';
  import { PERIOD_LABELS, type Period } from '#lib/sun.ts';

  type Seen = 'yes' | 'partly' | 'no';
  interface Sighting {
    id: string;
    hill: number;
    name: string;
    date: string;
    condition: string;
    period: Period;
    seen: Seen;
    note: string;
    said: 'go' | 'maybe' | 'no' | null;
    score: number | null;
  }

  const dateOf = (daysAgo: number) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(Date.now() - daysAgo * 86_400_000);
  const SEEN: Record<Seen, string> = { yes: 'It happened', partly: 'Partly', no: 'It didn’t' };
  const SAID = { go: 'Go', maybe: 'Maybe', no: 'No' };

  let list = $state.raw<Sighting[] | null>(null);
  let failed = $state(false);
  let hill = $state<{ number: number; name: string } | null>(null);
  let date = $state(dateOf(0));
  let condition = $state('');
  let period = $state<Period>('morning');
  let seen = $state<Seen | null>(null);
  let note = $state('');
  let busy = $state(false);
  let message = $state('');
  let wanted = $state<number | null>(null);

  const profiles = $derived(conditions.data?.config.profiles ?? {});
  const options = $derived(
    Object.entries(profiles)
      .filter(([id]) => id !== 'midges')
      .sort((a, b) => a[1].label.localeCompare(b[1].label)),
  );
  const periods = $derived((profiles[condition]?.periods ?? []) as Period[]);
  $effect(() => {
    if (periods.length && !periods.includes(period)) period = periods[0]!;
  });
  // A link from a hill names it by number: fill in its name once the hills are here.
  $effect(() => {
    const h = wanted !== null ? conditions.data?.hillsByNumber.get(wanted) : undefined;
    if (h && !hill) {
      hill = { number: h.number, name: h.name };
      wanted = null;
    }
  });

  const tally = $derived.by(() => {
    const t = { go: [0, 0, 0], maybe: [0, 0, 0], no: [0, 0, 0] };
    const col = { yes: 0, partly: 1, no: 2 };
    let n = 0;
    for (const s of list ?? []) {
      if (!s.said) continue;
      t[s.said][col[s.seen]]!++;
      n++;
    }
    return { t, n };
  });

  async function load() {
    try {
      const res = await fetch('/api/sightings', { cache: 'no-store' });
      if (!res.ok) throw new Error();
      list = ((await res.json()) as { sightings: Sighting[] }).sightings;
      failed = false;
    } catch {
      failed = true;
    }
  }
  onMount(() => {
    const q = new URLSearchParams(location.search);
    if (q.get('hill')) wanted = Number(q.get('hill'));
    const d = q.get('date');
    if (d && d <= dateOf(0) && d >= dateOf(30)) date = d;
    if (q.get('condition')) condition = q.get('condition')!;
    if (q.get('period')) period = q.get('period') as Period;
    void load();
  });

  async function save(e: SubmitEvent) {
    e.preventDefault();
    if (!hill || !condition || !seen) return;
    busy = true;
    message = '';
    try {
      const res = await fetch('/api/sightings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hill: hill.number, date, condition, period, seen, note }),
      });
      const body = (await res.json().catch(() => ({}))) as Sighting & { error?: string };
      if (!res.ok) throw new Error(body.error ?? `The server answered ${res.status}.`);
      message = body.said
        ? `Logged. Atmos had said ${SAID[body.said]}${body.score !== null ? ` (${body.score}%)` : ''} that morning.`
        : 'Logged. There’s no record of what Atmos said for that one.';
      seen = null;
      note = '';
      await load();
    } catch (err) {
      message = err instanceof Error ? err.message : 'That didn’t save.';
    } finally {
      busy = false;
    }
  }
  async function remove(s: Sighting) {
    try {
      await fetch(`/api/sightings/${s.id}`, { method: 'DELETE' });
    } finally {
      await load();
    }
  }
  const nice = (d: string) =>
    new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(
      Date.parse(`${d}T12:00:00Z`),
    );
</script>

<svelte:head><title>Did it happen? · Atmos</title></svelte:head>

<section class="page">
  <h1>Did it happen?</h1>
  <p class="lede">
    Were you there? Say what you saw, good or bad. Atmos checks it against what it said first thing that day: the only real test of whether its scores are right.
  </p>

  {#if failed}
    <p class="note">The log is kept by the Atmos server container, which isn’t answering.</p>
  {:else}
    <form onsubmit={save}>
      <div class="field">
        <span class="lab">Where</span>
        {#if hill}
          <p><strong>{hill.name}</strong> <button type="button" class="link small" onclick={() => (hill = null)}>Change</button></p>
        {:else}
          <PlaceSearch hillsOnly placeholder="Search hills and your places" onHill={(h) => (hill = { number: h.number, name: h.hill.name })} />
        {/if}
      </div>
      <div class="row">
        <label class="field"><span class="lab">Day</span><input type="date" bind:value={date} min={dateOf(30)} max={dateOf(0)} required /></label>
        <label class="field">
          <span class="lab">Condition</span>
          <select bind:value={condition} required>
            <option value="" disabled>Choose one</option>
            {#each options as [id, p] (id)}<option value={id}>{p.label}</option>{/each}
          </select>
        </label>
        {#if periods.length > 1}
          <label class="field">
            <span class="lab">Time of day</span>
            <select bind:value={period}>{#each periods as p (p)}<option value={p}>{PERIOD_LABELS[p]}</option>{/each}</select>
          </label>
        {/if}
      </div>
      <div class="chips" role="group" aria-label="Did it happen?">
        {#each Object.entries(SEEN) as [k, label] (k)}
          <button type="button" class="chip" aria-pressed={seen === k} onclick={() => (seen = k as Seen)}>{label}</button>
        {/each}
      </div>
      <label class="field"><span class="lab">Note (optional)</span><input type="text" maxlength="300" bind:value={note} placeholder="Cleared at nine, gone by ten" /></label>
      <p class="submit">
        <button class="btn" disabled={busy || !hill || !condition || !seen}>Log it</button>
        <span role="status" class="small">{message}</span>
      </p>
    </form>

    {#if tally.n}
      <h2>How Atmos did</h2>
      <table class="tally">
        <thead><tr><th scope="col">Atmos said</th><th scope="col">It happened</th><th scope="col">Partly</th><th scope="col">It didn’t</th></tr></thead>
        <tbody>
          {#each ['go', 'maybe', 'no'] as const as k (k)}
            <tr><th scope="row">{SAID[k]}</th>{#each tally.t[k] as n, i (i)}<td>{n || '·'}</td>{/each}</tr>
          {/each}
        </tbody>
      </table>
      {#if tally.n < 20}<p class="small muted">Too few to judge by yet: about 20 will start to mean something.</p>{/if}
    {/if}

    {#if list?.length}
      <h2>The log</h2>
      <ul class="log">
        {#each list as s (s.id)}
          <li>
            <div>
              <p><strong>{profiles[s.condition]?.label ?? s.condition}</strong>, <a href="/?hill={s.hill}">{s.name}</a></p>
              <p class="small muted">{nice(s.date)}, {PERIOD_LABELS[s.period].toLowerCase()}. {SEEN[s.seen]}. {s.said ? `Atmos said ${SAID[s.said]}${s.score !== null ? ` (${s.score}%)` : ''}.` : 'No record of what Atmos said.'}</p>
              {#if s.note}<p class="small">{s.note}</p>{/if}
            </div>
            <button class="link small" onclick={() => remove(s)} aria-label="Delete {profiles[s.condition]?.label ?? s.condition} at {s.name}">Delete</button>
          </li>
        {/each}
      </ul>
    {:else if list}
      <p class="note">Nothing logged yet.</p>
    {/if}
  {/if}
</section>

<style>
  .page {
    max-width: 700px;
    margin: 0 auto;
    padding: 20px 16px 40px;
  }
  .lede,
  .note {
    color: var(--ink-soft);
    margin: 4px 0 18px;
    max-width: 62ch;
  }
  form {
    display: grid;
    gap: 14px;
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: 12px;
    padding: 16px 18px;
    margin-bottom: 24px;
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    gap: 14px;
  }
  .field {
    display: grid;
    gap: 4px;
  }
  .lab {
    font-size: 0.875rem;
    font-weight: 600;
  }
  input,
  select {
    border: 1px solid var(--line);
    border-radius: 8px;
    padding: 7px 10px;
    background: var(--paper);
    max-width: 100%;
  }
  .submit {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    align-items: center;
  }
  .btn {
    border: 1px solid var(--ink);
    background: var(--ink);
    color: var(--surface);
    border-radius: 8px;
    padding: 8px 18px;
  }
  .btn:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .link {
    border: 0;
    background: none;
    text-decoration: underline;
    padding: 4px;
  }
  h2 {
    margin: 0 0 8px;
  }
  .tally {
    border-collapse: collapse;
    margin-bottom: 8px;
  }
  .tally th,
  .tally td {
    border-bottom: 1px solid var(--line);
    padding: 7px 16px 7px 0;
    text-align: left;
  }
  .log {
    list-style: none;
    padding: 0;
    margin: 0;
  }
  .log li {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    align-items: start;
    border-top: 1px solid var(--line);
    padding: 10px 0;
  }
  .tally + p,
  .tally {
    margin-bottom: 20px;
  }
</style>
