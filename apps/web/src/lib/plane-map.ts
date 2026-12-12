/**
 * The plane map: where aircraft at cruise height have been over the UK, drawn from the alerts
 * container's OpenSky samples as a picture laid on the map. No DOM here except the canvas the
 * caller hands over.
 */

export interface Grid {
  latMin: number;
  lonMin: number;
  cellDeg: number;
  rows: number;
  cols: number;
}

export interface PlaneMapData {
  box: { latMin: number; latMax: number; lonMin: number; lonMax: number };
  hourly: Grid & { perHour: number[][]; samples: number[]; since: number | null };
  fine: Grid & { samples: number; since: number | null; cells: [number, number][] };
  last: { at: number | null; planes: [number, number, number | null, number][] };
}

/** Aircraft per snapshot in each cell, row-major from the south-west. */
export type Values = Float32Array;

export function fineValues(d: PlaneMapData['fine']): Values {
  const v = new Float32Array(d.rows * d.cols);
  for (const [i, x] of d.cells) v[i] = x / 1000;
  return v;
}

/** Every hour together: the average snapshot. */
export function allDayValues(d: PlaneMapData['hourly']): Values {
  const v = new Float32Array(d.rows * d.cols);
  let hours = 0;
  d.perHour.forEach((row, h) => {
    if (!d.samples[h]) return;
    hours++;
    row.forEach((x, i) => (v[i] = v[i]! + x));
  });
  if (hours) for (let i = 0; i < v.length; i++) v[i] = v[i]! / hours;
  return v;
}

export function hourValues(d: PlaneMapData['hourly'], utcHour: number): Values {
  return Float32Array.from(d.perHour[utcHour] ?? []);
}

/** The value at a place, between cell centres. */
export function valueAt(g: Grid, v: Values, lat: number, lon: number, smooth: boolean): number {
  const fy = (lat - g.latMin) / g.cellDeg;
  const fx = (lon - g.lonMin) / g.cellDeg;
  if (!smooth) {
    const r = Math.floor(fy);
    const c = Math.floor(fx);
    return r < 0 || r >= g.rows || c < 0 || c >= g.cols ? 0 : v[r * g.cols + c]!;
  }
  const y = fy - 0.5;
  const x = fx - 0.5;
  const r0 = Math.max(0, Math.min(g.rows - 1, Math.floor(y)));
  const c0 = Math.max(0, Math.min(g.cols - 1, Math.floor(x)));
  const r1 = Math.min(g.rows - 1, r0 + 1);
  const c1 = Math.min(g.cols - 1, c0 + 1);
  const ty = Math.max(0, Math.min(1, y - r0));
  const tx = Math.max(0, Math.min(1, x - c0));
  const a = v[r0 * g.cols + c0]! * (1 - tx) + v[r0 * g.cols + c1]! * tx;
  const b = v[r1 * g.cols + c0]! * (1 - tx) + v[r1 * g.cols + c1]! * tx;
  return a * (1 - ty) + b * ty;
}

/** A high value to scale colours to: the 99th percentile of the busy cells, so one hub doesn't wash out the rest. */
export function scaleTop(...sets: Values[]): number {
  const all: number[] = [];
  for (const v of sets) for (const x of v) if (x > 0) all.push(x);
  if (!all.length) return 1;
  all.sort((a, b) => a - b);
  return all[Math.floor(0.99 * (all.length - 1))]! || 1;
}

/** One blue, light to dark (dark to light on the dark map), and see-through near nothing. */
const LIGHT_RAMP = ['#cce3fd', '#9dc8f7', '#6aabf1', '#338ced', '#2370cd', '#1757ac', '#0e3d7e'];
const DARK_RAMP = ['#0f4a96', '#1b64be', '#257de0', '#519ced', '#84b9f3', '#b6d5f8', '#e3f0fe'];

function hex(h: string): [number, number, number] {
  return [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
}

/** 256 colours, each with its alpha. */
export function colourTable(theme: 'light' | 'dark'): Uint8ClampedArray {
  const ramp = (theme === 'dark' ? DARK_RAMP : LIGHT_RAMP).map(hex);
  const out = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    const p = t * (ramp.length - 1);
    const k = Math.min(ramp.length - 2, Math.floor(p));
    const f = p - k;
    for (let ch = 0; ch < 3; ch++)
      out[i * 4 + ch] = ramp[k]![ch]! * (1 - f) + ramp[k + 1]![ch]! * f;
    out[i * 4 + 3] = i === 0 ? 0 : Math.round(255 * Math.min(0.85, 0.12 + t * 0.9));
  }
  return out;
}

/** Where a level sits on the colour scale, 0 to 1: square root, so quiet airways still show. */
export function levelOf(value: number, top: number): number {
  if (value <= 0) return 0;
  return Math.min(1, Math.sqrt(value / top));
}

const merc = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));

/**
 * Draws the values over the box in Web Mercator, so MapLibre can lay the picture on the map
 * by its corners. Returns a data URL.
 */
export function drawDensity(
  canvas: HTMLCanvasElement,
  box: PlaneMapData['box'],
  grid: Grid,
  values: Values,
  top: number,
  table: Uint8ClampedArray,
  smooth: boolean,
  width = 900,
): string {
  const y0 = merc(box.latMin);
  const y1 = merc(box.latMax);
  const dLon = ((box.lonMax - box.lonMin) * Math.PI) / 180;
  const height = Math.round((width * (y1 - y0)) / dLon);
  canvas.width = width;
  canvas.height = height;
  // Narrower than the grid: average blocks of cells first, so thin airways fade rather than vanish.
  const k = smooth ? 1 : Math.max(1, Math.ceil(grid.cols / width));
  const { g, v } = k > 1 ? blockAverage(grid, values, k) : { g: grid, v: values };
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(width, height);
  const px = img.data;
  for (let y = 0; y < height; y++) {
    const my = y1 - ((y + 0.5) / height) * (y1 - y0);
    const lat = ((2 * Math.atan(Math.exp(my)) - Math.PI / 2) * 180) / Math.PI;
    for (let x = 0; x < width; x++) {
      const lon = box.lonMin + ((x + 0.5) / width) * (box.lonMax - box.lonMin);
      const i = Math.round(levelOf(valueAt(g, v, lat, lon, smooth), top) * 255) * 4;
      const o = (y * width + x) * 4;
      px[o] = table[i]!;
      px[o + 1] = table[i + 1]!;
      px[o + 2] = table[i + 2]!;
      px[o + 3] = table[i + 3]!;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL('image/png');
}

/** The grid averaged over k by k blocks. */
export function blockAverage(g: Grid, v: Values, k: number): { g: Grid; v: Values } {
  const rows = Math.ceil(g.rows / k);
  const cols = Math.ceil(g.cols / k);
  const out = new Float32Array(rows * cols);
  for (let r = 0; r < g.rows; r++) {
    for (let c = 0; c < g.cols; c++) {
      const i = Math.floor(r / k) * cols + Math.floor(c / k);
      out[i] = out[i]! + v[r * g.cols + c]! / (k * k);
    }
  }
  return { g: { ...g, rows, cols, cellDeg: g.cellDeg * k }, v: out };
}

/** The picture's corners, for MapLibre's image source: top left, then clockwise. */
export function corners(
  box: PlaneMapData['box'],
): [[number, number], [number, number], [number, number], [number, number]] {
  return [
    [box.lonMin, box.latMax],
    [box.lonMax, box.latMax],
    [box.lonMax, box.latMin],
    [box.lonMin, box.latMin],
  ];
}

/** The UK hour (00 to 23) a UTC hour falls in today. */
export function ukHour(utcHour: number, now = Date.now()): number {
  const d = new Date(now);
  d.setUTCHours(utcHour, 30, 0, 0);
  return Number(
    new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      hourCycle: 'h23',
      timeZone: 'Europe/London',
    }).format(d),
  );
}
