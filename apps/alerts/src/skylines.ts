/**
 * Skylines: how high the hills stand all the way round each hill and each zone's forecast
 * point, worked out once from Mapterhorn terrain and kept for good (redone only when
 * SKYLINE_VERSION changes or a new place appears). The website and the alerts score with them,
 * so a summit or glen in the shadow of its neighbours isn't promised sun it won't get.
 *
 * It's a background job: a point at a time, in map order so neighbouring points share tiles,
 * a few tile requests at once, with a pause between points.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  computeSkyline,
  decodeSkyline,
  encodeSkyline,
  heightSampler,
  SKYLINE_VERSION,
  tilesAround,
  toHeightTile,
  type HeightTile,
} from '@atmos/engine';

export interface SkylinePoint {
  /** `h<number>` for a hill, `z<zone id>` for a zone's forecast point. */
  key: string;
  lat: number;
  lon: number;
  /** Eye height above sea level, metres; the ground plus 1.7 m when left out. */
  eyeM?: number;
}

/** Finer close in, coarser far out: about 43, 85 and 170 m a pixel in Scotland. */
const LEVELS = [
  { maxKm: 15, zoom: 10 },
  { maxKm: 50, zoom: 9 },
  { maxKm: 100, zoom: 8 },
];
/** Tiles kept in memory (half a megabyte each). */
const CACHE_TILES = 100;
const SAVE_EVERY = 50;

const spot = (p: SkylinePoint) => `${p.lat},${p.lon},${p.eyeM ?? ''}`;

export type TileLoader = (z: number, x: number, y: number) => Promise<HeightTile | null>;

interface Stored {
  version: number;
  skylines: Record<string, string>;
  /** Where each was worked out for, so a place that moves is done again. */
  at?: Record<string, string>;
}

export interface SkylineStatus {
  done: number;
  total: number;
  running: boolean;
  /** Points left out after a tile failed to load (tried again next pass). */
  failed: number;
  finishedAt: number | null;
}

/** Mapterhorn's tiles decoded with the WebP codec (wasm shipped next to the bundle). */
export function mapterhornLoader(fetchImpl: typeof fetch = fetch): TileLoader {
  let decoder: Promise<(b: ArrayBuffer) => Promise<{ data: Uint8ClampedArray }>> | null = null;
  const getDecoder = () =>
    (decoder ??= (async () => {
      const { default: decode, init } = await import('@jsquash/webp/decode.js');
      const here = dirname(new URL(import.meta.url).pathname);
      const wasm = readFileSync(join(here, 'webp_dec.wasm'));
      await init(await WebAssembly.compile(wasm));
      return decode as (b: ArrayBuffer) => Promise<{ data: Uint8ClampedArray }>;
    })());
  return async (z, x, y) => {
    const res = await fetchImpl(`https://tiles.mapterhorn.com/${z}/${x}/${y}.webp`, {
      headers: { 'user-agent': 'Atmos (private, non-commercial)' },
    });
    // No tile: open sea.
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Terrain tile ${z}/${x}/${y}: ${res.status}`);
    const image = await (await getDecoder())(await res.arrayBuffer());
    return toHeightTile({ z, x, y, rgba: image.data });
  };
}

export class SkylineBuilder {
  #file: string;
  #load: TileLoader;
  #log: (m: string) => void;
  #pause: number;
  #store: Stored = { version: SKYLINE_VERSION, skylines: {} };
  #cache = new Map<string, Promise<HeightTile | null>>();
  #running = false;
  #total = 0;
  #failed = 0;
  #finishedAt: number | null = null;
  #gz: { body: Buffer; etag: string } | null = null;

  constructor(opts: {
    dataDir: string;
    load?: TileLoader;
    log?: (m: string) => void;
    pauseMs?: number;
  }) {
    this.#file = join(opts.dataDir, 'skylines.json');
    this.#load = opts.load ?? mapterhornLoader();
    this.#log = opts.log ?? (() => undefined);
    this.#pause = opts.pauseMs ?? 200;
    try {
      const s = JSON.parse(readFileSync(this.#file, 'utf8')) as Stored;
      if (s.version === SKYLINE_VERSION && s.skylines) this.#store = s;
    } catch {
      /* none yet */
    }
  }

  status(): SkylineStatus {
    return {
      done: Object.keys(this.#store.skylines).length,
      total: this.#total,
      running: this.#running,
      failed: this.#failed,
      finishedAt: this.#finishedAt,
    };
  }

  #map: Map<string, Int8Array> | null = null;

  /** Every skyline, decoded; the same map until one is added. */
  map(): ReadonlyMap<string, Int8Array> | undefined {
    if (Object.keys(this.#store.skylines).length === 0) return undefined;
    this.#map ??= new Map(
      Object.entries(this.#store.skylines).map(([k, v]) => [k, decodeSkyline(v)]),
    );
    return this.#map;
  }

  /** Every skyline as gzipped JSON, with an ETag; null before the first. */
  gzipped(): { body: Buffer; etag: string } | null {
    const n = Object.keys(this.#store.skylines).length;
    if (n === 0) return null;
    if (!this.#gz) {
      const body = gzipSync(
        JSON.stringify({ version: SKYLINE_VERSION, skylines: this.#store.skylines }),
      );
      const hash = createHash('sha256').update(body).digest('hex').slice(0, 16);
      this.#gz = { body, etag: `"sk${SKYLINE_VERSION}-${hash}"` };
    }
    return this.#gz;
  }

  /** Works out the skylines not yet known. One pass at a time. */
  async run(points: SkylinePoint[]): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    this.#failed = 0;
    // Forget skylines for points that are gone (a deleted place, a hill dropped from the lists).
    const wanted = new Set(points.map((p) => p.key));
    for (const k of Object.keys(this.#store.skylines)) {
      if (!wanted.has(k)) this.#forget(k);
    }
    const at = (this.#store.at ??= {});
    for (const p of points) {
      if (!this.#store.skylines[p.key]) continue;
      // Ones from before positions were noted are taken as right.
      at[p.key] ??= spot(p);
      if (at[p.key] !== spot(p)) this.#forget(p.key);
    }
    this.#total = wanted.size;
    const todo = mapOrder(points.filter((p) => !this.#store.skylines[p.key]));
    if (todo.length) this.#log(`Skylines: working out ${todo.length} of ${points.length}`);
    let sinceSave = 0;
    try {
      for (const p of todo) {
        try {
          const skyline = await this.#compute(p);
          this.#store.skylines[p.key] = encodeSkyline(skyline);
          at[p.key] = spot(p);
          this.#gz = null;
          this.#map = null;
          if (++sinceSave >= SAVE_EVERY) {
            this.#save();
            sinceSave = 0;
          }
        } catch (e) {
          this.#failed++;
          if (this.#failed <= 3) this.#log(`Skylines: ${p.key} left for later (${String(e)})`);
        }
        await new Promise((r) => setTimeout(r, this.#pause));
      }
    } finally {
      this.#save();
      this.#cache.clear();
      this.#running = false;
      this.#finishedAt = Date.now();
      if (todo.length)
        this.#log(`Skylines: ${this.status().done} known, ${this.#failed} left for later`);
    }
  }

  #forget(key: string) {
    delete this.#store.skylines[key];
    delete this.#store.at?.[key];
    this.#gz = this.#map = null;
  }

  async #compute(p: SkylinePoint): Promise<Int8Array> {
    const levels: { maxKm: number; px: number; at: (lat: number, lon: number) => number | null }[] =
      [];
    for (const l of LEVELS) {
      const wanted = tilesAround(p.lat, p.lon, l.maxKm, l.zoom);
      const tiles: HeightTile[] = [];
      for (let i = 0; i < wanted.length; i += 4) {
        const got = await Promise.all(wanted.slice(i, i + 4).map((t) => this.#tile(t.z, t.x, t.y)));
        for (const t of got) if (t) tiles.push(t);
      }
      const px = (40_075 * Math.cos((p.lat * Math.PI) / 180)) / (512 * 2 ** l.zoom);
      levels.push({ maxKm: l.maxKm, px, at: heightSampler(tiles) });
    }
    const ground = (lat: number, lon: number, km: number) => {
      for (const l of levels) {
        if (km > l.maxKm) continue;
        const h = l.at(lat, lon);
        if (h !== null) return h;
      }
      return null;
    };
    const resolutionKm = (km: number) =>
      (levels.find((l) => km <= l.maxKm) ?? levels[levels.length - 1]!).px;
    return computeSkyline(p.lat, p.lon, ground, {
      maxKm: 100,
      resolutionKm,
      ...(p.eyeM !== undefined ? { eyeM: p.eyeM } : {}),
    });
  }

  #tile(z: number, x: number, y: number): Promise<HeightTile | null> {
    const key = `${z}/${x}/${y}`;
    const hit = this.#cache.get(key);
    if (hit) {
      // Most recently used goes to the back.
      this.#cache.delete(key);
      this.#cache.set(key, hit);
      return hit;
    }
    const p = this.#load(z, x, y);
    // A failed tile isn't kept, so it's asked for again later.
    p.catch(() => this.#cache.delete(key));
    this.#cache.set(key, p);
    while (this.#cache.size > CACHE_TILES) this.#cache.delete(this.#cache.keys().next().value!);
    return p;
  }

  #save() {
    try {
      mkdirSync(dirname(this.#file), { recursive: true });
      writeFileSync(`${this.#file}.tmp`, JSON.stringify(this.#store));
      renameSync(`${this.#file}.tmp`, this.#file);
    } catch (e) {
      this.#log(`Skylines: couldn't save (${String(e)})`);
    }
  }
}

/** Bands of latitude, back and forth along each, so the next point's tiles are mostly cached. */
export function mapOrder<T extends { lat: number; lon: number }>(points: T[]): T[] {
  const band = (p: T) => Math.floor(p.lat / 0.25);
  return [...points].sort((a, b) => {
    const d = band(b) - band(a);
    if (d) return d;
    return band(a) % 2 ? b.lon - a.lon : a.lon - b.lon;
  });
}

/** The points to work out: every listed hill and custom place, and every zone. */
export function skylinePoints(data: {
  hills: ReadonlyMap<number, { number: number; lat: number; lon: number; metres: number }>;
  zones: { id: string; forecastPoint: { lat: number; lon: number } }[];
  listNumbers: Set<number>;
  placeNumbers: Map<string, number>;
}): SkylinePoint[] {
  const out: SkylinePoint[] = [];
  const places = new Set(data.placeNumbers.values());
  for (const h of data.hills.values()) {
    if (data.listNumbers.has(h.number))
      out.push({ key: `h${h.number}`, lat: h.lat, lon: h.lon, eyeM: h.metres + 1.7 });
    // A custom place's height may be a guess: stand on the ground there instead.
    else if (places.has(h.number)) out.push({ key: `h${h.number}`, lat: h.lat, lon: h.lon });
  }
  for (const z of data.zones)
    out.push({ key: `z${z.id}`, lat: z.forecastPoint.lat, lon: z.forecastPoint.lon });
  return out;
}
