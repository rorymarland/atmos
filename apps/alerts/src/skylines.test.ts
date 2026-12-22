import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { skylineAltAt, TILE_PX, type HeightTile } from '@atmos/engine';
import { mapOrder, SkylineBuilder, type TileLoader } from './skylines';

/** Level ground at 10 m everywhere, counting the tiles asked for. */
function flat(fail = false) {
  const asked: string[] = [];
  const load: TileLoader = async (z, x, y) => {
    asked.push(`${z}/${x}/${y}`);
    if (fail) throw new Error('offline');
    return { z, x, y, dm: new Int16Array(TILE_PX * TILE_PX).fill(100) } as HeightTile;
  };
  return { load, asked };
}

const dir = () => mkdtempSync(join(tmpdir(), 'atmos-sky-'));
const pts = [
  { key: 'h1', lat: 56.8, lon: -5.0, eyeM: 400 },
  { key: 'zA', lat: 56.81, lon: -5.02 },
];

describe('skylines', () => {
  it('works out, keeps and serves skylines, sharing tiles between neighbours', async () => {
    const d = dir();
    const { load, asked } = flat();
    const b = new SkylineBuilder({ dataDir: d, load, pauseMs: 0 });
    await b.run(pts);
    expect(b.status()).toMatchObject({ done: 2, total: 2, failed: 0, running: false });
    // From 390 m up, level ground 100 km away is below level; from the ground it's level.
    expect(skylineAltAt(b.map()!.get('h1')!, 90)).toBeLessThan(-0.2);
    expect(Math.abs(skylineAltAt(b.map()!.get('zA')!, 90))).toBeLessThan(0.3);
    expect(new Set(asked).size).toBe(asked.length);
    const body = JSON.parse(gunzipSync(b.gzipped()!.body).toString());
    expect(Object.keys(body.skylines).sort()).toEqual(['h1', 'zA']);

    // Kept: a second builder needs no tiles, and drops points that have gone.
    const again = flat();
    const b2 = new SkylineBuilder({ dataDir: d, load: again.load, pauseMs: 0 });
    await b2.run([pts[0]!]);
    expect(again.asked).toEqual([]);
    expect(b2.status().done).toBe(1);
    expect(b2.map()!.has('zA')).toBe(false);
  });

  it('works a place out again when it moves, and says the data changed', async () => {
    const b = new SkylineBuilder({ dataDir: dir(), load: flat().load, pauseMs: 0 });
    await b.run(pts);
    const { etag } = b.gzipped()!;
    await b.run(pts);
    expect(b.gzipped()!.etag).toBe(etag);
    await b.run([{ ...pts[0]!, eyeM: 900 }, pts[1]!]);
    expect(b.status().done).toBe(2);
    expect(b.gzipped()!.etag).not.toBe(etag);
  });

  it('leaves points for later when tiles fail', async () => {
    const d = dir();
    const b = new SkylineBuilder({ dataDir: d, load: flat(true).load, pauseMs: 0 });
    await b.run(pts);
    expect(b.status()).toMatchObject({ done: 0, failed: 2 });
    expect(b.gzipped()).toBeNull();
    const ok = new SkylineBuilder({ dataDir: d, load: flat().load, pauseMs: 0 });
    await ok.run(pts);
    expect(ok.status().done).toBe(2);
  });

  it('orders points in bands, back and forth', () => {
    const order = mapOrder([
      { lat: 50.1, lon: 1 },
      { lat: 50.1, lon: -1 },
      { lat: 50.3, lon: -1 },
      { lat: 50.3, lon: 1 },
    ]);
    expect(order.map((p) => `${p.lat},${p.lon}`)).toEqual([
      '50.3,1',
      '50.3,-1',
      '50.1,-1',
      '50.1,1',
    ]);
  });
});
