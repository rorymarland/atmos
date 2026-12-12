<script lang="ts">
  import { onMount } from 'svelte';
  import { version } from '$app/env';
  import type { GeoJSONSource, ImageSource, Map as MapLibreMap } from 'maplibre-gl';
  import 'maplibre-gl/dist/maplibre-gl.css';
  import { settings } from '#lib/settings.svelte.ts';
  import { basemapStyle, liftDark } from '#lib/basemap.ts';
  import { formatTime } from '#lib/time.ts';
  import {
    allDayValues,
    colourTable,
    corners,
    drawDensity,
    fineValues,
    hourValues,
    scaleTop,
    ukHour,
    valueAt,
    type Grid,
    type PlaneMapData,
    type Values,
  } from '#lib/plane-map.ts';

  /** The detailed map needs about a day of snapshots before it's worth showing. */
  const FINE_MIN_SAMPLES = 120;
  const UK_BOUNDS: [[number, number], [number, number]] = [
    [-8.2, 49.9],
    [1.8, 60.9],
  ];

  let container: HTMLDivElement;
  let card = $state<HTMLElement>();
  let map: MapLibreMap | null = null;
  let mapReady = $state(false);
  let data = $state.raw<PlaneMapData | null>(null);
  let failed = $state(false);
  let mode = $state<'day' | 'hour'>('day');
  /** The UTC hour shown in "By hour". */
  let hour = $state(new Date().getUTCHours());
  let playing = $state(false);
  let showPlanes = $state(true);
  let tip = $state<{ x: number; y: number; text: string } | null>(null);
  const canvas = typeof document === 'undefined' ? null : document.createElement('canvas');

  const fineReady = $derived((data?.fine.samples ?? 0) >= FINE_MIN_SAMPLES);
  /** UTC hours in UK order (00:00 UK first). */
  const hours = $derived(
    Array.from({ length: 24 }, (_, h) => h).sort((a, b) => ukHour(a) - ukHour(b)),
  );
  const totals = $derived(
    data
      ? data.hourly.perHour.map((row, h) =>
          data!.hourly.samples[h] ? row.reduce((a, b) => a + b, 0) : null,
        )
      : [],
  );
  const busiest = $derived.by(() => {
    let best = -1;
    let quiet = -1;
    totals.forEach((t, h) => {
      if (t === null) return;
      if (best < 0 || t > totals[best]!) best = h;
      if (quiet < 0 || t < totals[quiet]!) quiet = h;
    });
    return best < 0 ? null : { best, quiet };
  });
  const maxTotal = $derived(Math.max(1, ...totals.map((t) => t ?? 0)));
  const snapshots = $derived(data ? data.hourly.samples.reduce((a, b) => a + b, 0) : 0);

  /** What's on the map: which grid and values, smoothed or not. */
  const layer = $derived.by((): { grid: Grid; values: Values; smooth: boolean; key: string } | null => {
    if (!data) return null;
    if (mode === 'day' && fineReady) {
      return { grid: data.fine, values: fineValues(data.fine), smooth: false, key: 'fine' };
    }
    if (mode === 'day') return { grid: data.hourly, values: allDayValues(data.hourly), smooth: true, key: 'day' };
    return { grid: data.hourly, values: hourValues(data.hourly, hour), smooth: true, key: `h${hour}` };
  });
  /** One colour scale for all the hours, so the play-through shows the day's rise and fall. */
  const hourTop = $derived(data ? scaleTop(...data.hourly.perHour.map((r) => Float32Array.from(r))) : 1);
  const top = $derived(layer ? (layer.key.startsWith('h') ? hourTop : scaleTop(layer.values)) : 1);

  /** The picture's width in pixels: about as wide as the box shows on screen, in steps. */
  let drawWidth = $state(900);
  function fitWidth() {
    if (!map || !data) return;
    const a = map.project([data.box.lonMin, data.box.latMin]);
    const b = map.project([data.box.lonMax, data.box.latMin]);
    const px = Math.abs(b.x - a.x) * Math.min(2, window.devicePixelRatio || 1);
    drawWidth = Math.max(128, Math.min(1408, Math.round(px / 128) * 128));
  }

  const pictures = new Map<string, string>();
  function picture(): string | null {
    if (!data || !layer || !canvas) return null;
    // The smooth hourly grid looks the same at any size; only the fine one needs matching.
    const width = layer.smooth ? 640 : drawWidth;
    const key = `${layer.key}:${settings.theme}:${data.last.at}:${width}`;
    let url = pictures.get(key);
    if (!url) {
      url = drawDensity(canvas, data.box, layer.grid, layer.values, top, colourTable(settings.theme), layer.smooth, width);
      pictures.set(key, url);
    }
    return url;
  }

  // Redraw the picture when the view changes.
  $effect(() => {
    void layer;
    void top;
    void drawWidth;
    void settings.theme;
    if (!mapReady || !map || !data) return;
    const url = picture();
    if (!url) return;
    const src = map.getSource('density') as ImageSource | undefined;
    if (src) src.updateImage({ url, coordinates: corners(data.box) });
    else {
      map.addSource('density', { type: 'image', url, coordinates: corners(data.box) });
      const firstSymbol = map.getStyle().layers.find((l) => l.type === 'symbol')?.id;
      map.addLayer({ id: 'density', type: 'raster', source: 'density', paint: { 'raster-fade-duration': 0, 'raster-resampling': 'linear' } }, firstSymbol);
    }
  });

  // The last snapshot's aircraft.
  $effect(() => {
    if (!mapReady || !map || !data) return;
    const fc = {
      type: 'FeatureCollection' as const,
      features: showPlanes
        ? data.last.planes.map(([lat, lon, track, altM]) => ({
            type: 'Feature' as const,
            geometry: { type: 'Point' as const, coordinates: [lon, lat] },
            properties: { track: track ?? 0, heading: track !== null, altM },
          }))
        : [],
    };
    (map.getSource('planes') as GeoJSONSource | undefined)?.setData(fc);
  });

  // Play through the hours, one a second.
  $effect(() => {
    if (!playing) return;
    const t = setInterval(() => {
      const i = hours.indexOf(hour);
      hour = hours[(i + 1) % 24]!;
    }, 900);
    return () => clearInterval(t);
  });

  async function load() {
    try {
      const res = await fetch('/api/traffic/map', { cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      data = (await res.json()) as PlaneMapData;
      fitWidth();
      failed = false;
      pictures.clear();
    } catch {
      if (!data) failed = true;
    }
  }

  /** A small aircraft pointing north, for the last snapshot. */
  function planeIcon(theme: 'light' | 'dark'): ImageData {
    const s = 48;
    const c = document.createElement('canvas');
    c.width = c.height = s;
    const g = c.getContext('2d')!;
    g.translate(s / 2, s / 2);
    g.fillStyle = theme === 'dark' ? '#f2f5f7' : '#1b2731';
    g.strokeStyle = theme === 'dark' ? '#141d24' : '#ffffff';
    g.lineWidth = 3;
    g.lineJoin = 'round';
    g.beginPath();
    // Nose, wings, tail.
    g.moveTo(0, -18);
    g.lineTo(3, -6);
    g.lineTo(17, 3);
    g.lineTo(17, 7);
    g.lineTo(3, 2);
    g.lineTo(2, 12);
    g.lineTo(7, 16);
    g.lineTo(7, 19);
    g.lineTo(0, 17);
    g.lineTo(-7, 19);
    g.lineTo(-7, 16);
    g.lineTo(-2, 12);
    g.lineTo(-3, 2);
    g.lineTo(-17, 7);
    g.lineTo(-17, 3);
    g.lineTo(-3, -6);
    g.closePath();
    g.stroke();
    g.fill();
    return g.getImageData(0, 0, s, s);
  }

  function addOwnLayers(m: MapLibreMap) {
    if (settings.theme === 'dark') liftDark(m);
    if (m.hasImage('plane')) m.removeImage('plane');
    m.addImage('plane', planeIcon(settings.theme), { pixelRatio: 2 });
    m.addSource('planes', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    m.addLayer({
      id: 'planes',
      type: 'symbol',
      source: 'planes',
      layout: {
        'icon-image': 'plane',
        'icon-size': ['interpolate', ['linear'], ['zoom'], 4, 0.55, 8, 0.9],
        'icon-rotate': ['get', 'track'],
        'icon-rotation-alignment': 'map',
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
      },
    });
  }

  function km(g: Grid, lat: number) {
    const ns = Math.round(g.cellDeg * 111);
    const ew = Math.round(g.cellDeg * 111 * Math.cos((lat * Math.PI) / 180));
    return `${ns} by ${ew} km`;
  }

  function describe(lat: number, lon: number): string | null {
    if (!data || !layer) return null;
    const b = data.box;
    if (lat < b.latMin || lat > b.latMax || lon < b.lonMin || lon > b.lonMax) return null;
    const v = valueAt(layer.grid, layer.values, lat, lon, layer.smooth);
    const area = `this ${km(layer.grid, lat)} square`;
    if (v <= 0) return `No aircraft seen in ${area} ${mode === 'hour' ? `at ${String(ukHour(hour)).padStart(2, '0')}:00` : 'yet'}`;
    if (v < 0.01) return `Hardly ever an aircraft in ${area}: fewer than 1 snapshot in 100`;
    const n = v >= 10 ? v.toFixed(0) : v >= 1 ? v.toFixed(1) : v.toFixed(2);
    if (mode === 'hour') return `About ${n} aircraft in ${area} at ${String(ukHour(hour)).padStart(2, '0')}:00, on average`;
    return `About ${n} aircraft in ${area} at any moment, on average through the day`;
  }

  // Swap the basemap with the theme, then put our layers back.
  let styleTheme: 'light' | 'dark' | null = null;
  $effect(() => {
    const theme = settings.theme;
    if (!mapReady || !map || theme === styleTheme) return;
    styleTheme = theme;
    mapReady = false;
    const m = map;
    m.setStyle(basemapStyle(theme));
    m.once('style.load', () => {
      addOwnLayers(m);
      mapReady = true;
    });
  });

  onMount(() => {
    let destroyed = false;
    void load();
    const refresh = setInterval(load, 12 * 60_000);
    (async () => {
      const [maplibre, worker] = await Promise.all([
        import('maplibre-gl'),
        import('maplibre-gl/dist/maplibre-gl-worker.mjs?url'),
      ]);
      if (destroyed) return;
      maplibre.setWorkerUrl(`${worker.default}?v=${encodeURIComponent(version)}`);
      const m = new maplibre.Map({
        container,
        style: basemapStyle(settings.theme),
        center: [-3.4, 55.2],
        zoom: 4.6,
        attributionControl: { compact: true },
      });
      map = m;
      m.on('error', (e) => console.warn('Map:', e.error?.message ?? String(e)));
      m.addControl(new maplibre.NavigationControl({ showCompass: false }), 'top-left');
      m.on('load', () => {
        // Keep the UK clear of the card: beside it on a wide screen, above it on a phone.
        const narrow = window.matchMedia('(max-width: 640px)').matches;
        const w = card?.offsetWidth ?? 0;
        const cam = m.cameraForBounds(UK_BOUNDS, {
          padding: narrow ? 16 : { top: 24, bottom: 24, left: 24, right: w + 36 },
        });
        if (cam) m.jumpTo({ center: cam.center, zoom: cam.zoom });
        styleTheme = settings.theme;
        addOwnLayers(m);
        fitWidth();
        mapReady = true;
      });
      m.on('zoomend', fitWidth);
      const point = (e: import('maplibre-gl').MapMouseEvent) => {
        const plane = m.getLayer('planes') ? m.queryRenderedFeatures(e.point, { layers: ['planes'] })[0] : undefined;
        let text: string | null;
        if (plane) {
          const altM = Number(plane.properties.altM);
          const ft = Math.round(altM / 0.3048 / 100) * 100;
          text = `An aircraft at ${altM.toLocaleString('en-GB')} m (${ft.toLocaleString('en-GB')} ft)${plane.properties.heading ? `, heading ${Math.round(Number(plane.properties.track))}°` : ''}`;
        } else {
          text = describe(e.lngLat.lat, e.lngLat.lng);
        }
        tip = text ? { x: e.point.x, y: e.point.y, text } : null;
      };
      m.on('mousemove', point);
      // Phones have no hover: a tap says what's there.
      m.on('click', point);
      m.on('mouseout', () => (tip = null));
    })();
    return () => {
      destroyed = true;
      clearInterval(refresh);
      map?.remove();
      map = null;
    };
  });

  const pad = (h: number) => `${String(h).padStart(2, '0')}:00`;
  const dateOf = (t: number | null) =>
    t ? new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'Europe/London' }) : '';
</script>

<svelte:head><title>Planes over the UK · Atmos</title></svelte:head>

<div class="planes">
  <div class="map" bind:this={container}></div>
  {#if tip}
    <div class="tip" style="left:{tip.x}px;top:{tip.y}px" role="status">{tip.text}</div>
  {/if}

  <aside class="card" bind:this={card}>
    <h1>Planes over the UK</h1>
    <p class="lede">
      Where aircraft fly high enough to leave trails (above 25,000 ft), from a snapshot of the sky every 12 minutes.
    </p>

    {#if failed}
      <p class="note">The plane map needs the alerts container, which collects the traffic. It isn’t answering.</p>
    {:else if !data}
      <p class="note">Loading the traffic…</p>
    {:else}
      <div class="seg" role="radiogroup" aria-label="What to show">
        <button role="radio" aria-checked={mode === 'day'} class:on={mode === 'day'} onclick={() => { mode = 'day'; playing = false; }}>All day</button>
        <button role="radio" aria-checked={mode === 'hour'} class:on={mode === 'hour'} onclick={() => (mode = 'hour')}>By hour</button>
      </div>

      {#if mode === 'day' && !fineReady}
        <p class="note small">
          The detailed map, with the airways themselves, began on {dateOf(data.fine.since) || 'its first snapshot'} and
          sharpens over the next day or so. Until then this is the broad picture.
        </p>
      {/if}

      <div class="hours" class:dim={mode === 'day'}>
        <div class="bars" role="group" aria-label="Aircraft over the UK by hour, UK time">
          {#each hours as h (h)}
            {@const t = totals[h] ?? null}
            <button
              class="bar"
              class:on={mode === 'hour' && h === hour}
              style="--h:{t === null ? 2 : Math.max(3, (t / maxTotal) * 100)}%"
              aria-label="{pad(ukHour(h))}: {t === null ? 'no snapshots yet' : `about ${Math.round(t)} aircraft`}"
              title="{pad(ukHour(h))}: {t === null ? 'no snapshots yet' : `about ${Math.round(t)} aircraft over the UK`}"
              onclick={() => {
                mode = 'hour';
                hour = h;
                playing = false;
              }}
            ><span></span></button>
          {/each}
        </div>
        <div class="axis" aria-hidden="true">
          {#each hours as h (h)}<span>{ukHour(h) % 6 === 0 ? pad(ukHour(h)) : ''}</span>{/each}
        </div>
      </div>

      {#if mode === 'hour'}
        <div class="play">
          <button class="btn" onclick={() => (playing = !playing)} aria-pressed={playing}>
            {playing ? 'Pause' : 'Play the day'}
          </button>
          <strong>{pad(ukHour(hour))}</strong>
          <span class="muted small">about {Math.round(totals[hour] ?? 0)} aircraft over the UK</span>
        </div>
      {/if}

      <div class="key">
        <span class="small muted">Fewer</span>
        <span class="ramp" class:dark={settings.theme === 'dark'}></span>
        <span class="small muted">More aircraft</span>
      </div>

      <label class="check">
        <input type="checkbox" bind:checked={showPlanes} />
        <span>Aircraft in the last snapshot <span class="muted">({data.last.planes.length}{#if data.last.at}, {formatTime(data.last.at)}{/if})</span></span>
      </label>

      <p class="small muted facts">
        {snapshots.toLocaleString('en-GB')} snapshots since {dateOf(data.hourly.since)}.
        {#if busiest}
          Busiest at {pad(ukHour(busiest.best))} (about {Math.round(totals[busiest.best]!)} aircraft), quietest at
          {pad(ukHour(busiest.quiet))} (about {Math.round(totals[busiest.quiet]!)}).
        {/if}
        Traffic isn’t trails: they only form and linger when the air up there is cold and damp enough.
      </p>
      <p class="small"><a href="/">Back to the map</a> · Data: <a href="https://opensky-network.org" target="_blank" rel="noopener">OpenSky Network</a></p>
    {/if}
  </aside>
</div>

<style>
  .planes {
    position: relative;
    height: 100%;
    min-height: 0;
  }
  .map {
    position: absolute;
    inset: 0;
  }
  .card {
    position: absolute;
    top: 12px;
    right: 12px;
    width: 340px;
    max-height: calc(100% - 24px);
    overflow: auto;
    padding: 16px 18px;
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: 12px;
    box-shadow: 0 6px 24px rgb(20 30 40 / 0.14);
  }
  h1 {
    margin: 0 0 4px;
    font-size: 1.35rem;
  }
  .lede {
    margin: 0 0 14px;
    color: var(--ink-soft);
    line-height: 1.45;
  }
  .note {
    margin: 10px 0;
    color: var(--ink-soft);
    line-height: 1.45;
  }
  .seg {
    display: inline-flex;
    border: 1px solid var(--line);
    border-radius: 8px;
    overflow: hidden;
    margin-bottom: 6px;
  }
  .seg button {
    font: inherit;
    padding: 6px 14px;
    border: 0;
    background: transparent;
    color: var(--ink);
    cursor: pointer;
  }
  .seg button.on {
    background: var(--ink);
    color: var(--surface);
  }
  .hours {
    margin: 12px 0 4px;
    transition: opacity 0.2s;
  }
  .hours.dim {
    opacity: 0.75;
  }
  .bars {
    display: grid;
    grid-template-columns: repeat(24, 1fr);
    align-items: end;
    gap: 2px;
    height: 64px;
  }
  .bar {
    height: 100%;
    padding: 0;
    border: 0;
    background: transparent;
    display: flex;
    align-items: flex-end;
    cursor: pointer;
  }
  .bar span {
    display: block;
    width: 100%;
    height: var(--h);
    background: #84b9f3;
    border-radius: 3px 3px 0 0;
  }
  .bar:hover span {
    background: #338ced;
  }
  .bar.on span {
    background: #1757ac;
  }
  :global([data-theme='dark']) .bar.on span {
    background: #e3f0fe;
  }
  .axis {
    display: grid;
    grid-template-columns: repeat(24, 1fr);
    font-size: 0.7rem;
    color: var(--ink-soft);
    margin-top: 3px;
  }
  .axis span {
    white-space: nowrap;
    overflow: visible;
  }
  .play {
    display: flex;
    align-items: baseline;
    gap: 10px;
    margin: 10px 0 2px;
  }
  .btn {
    white-space: nowrap;
    font: inherit;
    padding: 5px 12px;
    border-radius: 8px;
    border: 1px solid var(--line);
    background: var(--paper);
    color: var(--ink);
    cursor: pointer;
  }
  .key {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 14px 0 10px;
  }
  .ramp {
    flex: 1;
    height: 10px;
    border-radius: 5px;
    background: linear-gradient(90deg, rgb(204 227 253 / 0.3), #9dc8f7, #338ced, #1757ac, #0e3d7e);
  }
  .ramp.dark {
    background: linear-gradient(90deg, rgb(15 74 150 / 0.3), #257de0, #84b9f3, #e3f0fe);
  }
  .check {
    display: flex;
    gap: 8px;
    align-items: center;
    flex-wrap: wrap;
  }
  .facts {
    margin: 12px 0 8px;
    line-height: 1.45;
  }
  .tip {
    position: absolute;
    transform: translate(12px, 12px);
    max-width: 260px;
    padding: 6px 9px;
    font-size: 0.85rem;
    background: var(--surface);
    color: var(--ink);
    border: 1px solid var(--line);
    border-radius: 6px;
    pointer-events: none;
    box-shadow: 0 2px 8px rgb(20 30 40 / 0.15);
  }
  /* Phones: the map above, the card below it rather than over it. */
  @media (max-width: 640px) {
    .planes {
      display: flex;
      flex-direction: column;
    }
    .map {
      position: relative;
      flex: 1 1 auto;
      min-height: 45%;
    }
    .card {
      position: static;
      flex: 0 1 auto;
      width: auto;
      max-height: 55%;
      border-radius: 0;
      border-width: 1px 0 0;
      box-shadow: none;
    }
  }
</style>
