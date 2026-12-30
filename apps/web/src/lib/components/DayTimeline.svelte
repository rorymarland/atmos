<script lang="ts">
  /** A day out drawn along the day's own light: the sky at the main stop, drives and stops. */
  import { skyAt } from '@atmos/engine';
  import type { DayPlan } from '#lib/day-plan.ts';
  import { formatTime } from '#lib/time.ts';

  let { plan }: { plan: DayPlan } = $props();

  const HOUR = 3_600_000;
  const from = $derived(Math.floor((plan.leaveAt - HOUR / 4) / HOUR) * HOUR);
  const to = $derived(Math.ceil((plan.homeAt + HOUR / 4) / HOUR) * HOUR);
  const x = (t: number) => ((t - from) / (to - from)) * 100;

  /** Sky colour by the sun's height, degrees. */
  const SKY: [number, [number, number, number]][] = [
    [-18, [20, 27, 48]],
    [-12, [30, 42, 74]],
    [-6, [66, 84, 128]],
    [-3, [156, 128, 150]],
    [0, [232, 168, 118]],
    [5, [240, 208, 156]],
    [12, [186, 214, 230]],
    [60, [150, 198, 228]],
  ];
  function colour(alt: number): string {
    if (alt <= SKY[0]![0]) return `rgb(${SKY[0]![1].join(' ')})`;
    for (let i = 1; i < SKY.length; i++) {
      const [b, cb] = SKY[i]!;
      if (alt > b) continue;
      const [a, ca] = SKY[i - 1]!;
      const f = (alt - a) / (b - a);
      return `rgb(${ca.map((v, k) => Math.round(v + (cb[k]! - v) * f)).join(' ')})`;
    }
    return `rgb(${SKY[SKY.length - 1]![1].join(' ')})`;
  }
  const sky = $derived.by(() => {
    const p = plan.stops[0]!.hill;
    const stops: string[] = [];
    for (let i = 0; i <= 48; i++) {
      const t = from + ((to - from) * i) / 48;
      stops.push(`${colour(skyAt(t, p.lat, p.lon).sunAltDeg)} ${((i / 48) * 100).toFixed(1)}%`);
    }
    return `linear-gradient(90deg, ${stops.join(', ')})`;
  });
  /** Hour marks, thinned to about seven. */
  const ticks = $derived.by(() => {
    const n = (to - from) / HOUR;
    const step = n > 14 ? 3 : n > 7 ? 2 : 1;
    return Array.from({ length: Math.floor(n / step) + 1 }, (_, i) => from + i * step * HOUR);
  });
  const legs = $derived([
    ...plan.stops.map((s) => ({ a: s.parkAt - s.driveMinutes * 60_000, b: s.parkAt })),
    { a: plan.homeAt - plan.driveHomeMinutes * 60_000, b: plan.homeAt },
  ]);
</script>

<div class="wrap" aria-hidden="true">
  <div class="sky" style="background:{sky}">
    {#each legs as l (l.a)}
      {#if l.b > l.a}<span class="drive" style="left:{x(l.a)}%;width:{x(l.b) - x(l.a)}%"></span>{/if}
    {/each}
    {#each plan.stops as s, n (n)}
      <span class="walk" style="left:{x(s.parkAt)}%;width:{x(s.backAt) - x(s.parkAt)}%"></span>
      <span class="stop" style="left:{x(s.from)}%;width:{x(s.to) - x(s.from)}%">{n + 1}</span>
    {/each}
  </div>
  <div class="ticks">
    {#each ticks as t (t)}<span style="left:{x(t)}%">{formatTime(t)}</span>{/each}
  </div>
</div>

<style>
  .wrap {
    margin: 12px 0 4px;
  }
  .sky {
    position: relative;
    height: 58px;
    border-radius: 8px;
    overflow: hidden;
  }
  .drive {
    position: absolute;
    bottom: 13px;
    height: 0;
    border-top: 3px dotted #fff;
    filter: drop-shadow(0 0 1px rgb(0 0 0 / 0.7));
  }
  .walk {
    position: absolute;
    bottom: 10px;
    height: 9px;
    border-radius: 5px;
    background: #fff;
    box-shadow: 0 0 0 1px rgb(20 30 40 / 0.45);
  }
  .stop {
    position: absolute;
    top: 9px;
    height: 40px;
    min-width: 20px;
    display: grid;
    place-items: center;
    border-radius: 6px;
    background: #1b2731;
    color: #fff;
    font-weight: 700;
    box-shadow: 0 0 0 1.5px #fff;
  }
  .ticks {
    position: relative;
    height: 1.3rem;
    font-size: 0.75rem;
    color: var(--ink-soft);
  }
  .ticks span {
    position: absolute;
    transform: translateX(-50%);
  }
  .ticks span:first-child {
    transform: none;
  }
  .ticks span:last-child {
    transform: translateX(-100%);
  }
</style>
