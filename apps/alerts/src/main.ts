/**
 * The Atmos alerts service: a small API for the website's alerts page, and a scheduler that
 * checks the forecast and emails people. Runs beside the website container; nginx there
 * passes /api/ through to it, so browsers only ever talk to Atmos itself.
 *
 * Settings come from the environment (see .env.example):
 *   SMTP2GO_API_KEY, ALERTS_FROM          email through SMTP2GO's HTTP API (simplest), or
 *   SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, ALERTS_FROM   any SMTP service
 *   ATMOS_URL        the address people use, for links in emails
 *   ATMOS_DATA_URL   where the website container serves its data (default http://atmos/data)
 *   ALERTS_DATA_DIR  where alerts.json, places.json, the shared forecasts and the air
 *                    traffic samples live (default /data)
 *   ATMOS_TRAFFIC    "off" stops sampling air traffic from OpenSky (on by default)
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import nodemailer from 'nodemailer';
import { z } from 'zod';
import { alertInput } from './model';
import { Runner } from './runner';
import { Store } from './store';
import { PlaceStore, placeInput } from './places';
import { DAILY_LIMIT, FEED_IDS, Feeder, type FeedId } from './forecasts';
import { ENSEMBLE_FAMILIES, EnsembleCache, type EnsembleFamily } from './ensembles';
import { Scorekeeper } from './scorekeeper';
import { HomeForecast, homeConfig } from './home';
import { Outlook } from './outlook';
import { SaidLog, SightingStore, sightingInput } from './sightings';
import { bestNearHome, parseBestQuery } from './ha-best';
import { SkylineBuilder, skylinePoints } from './skylines';
import { loadSiteData, type SiteData } from './check';
import { SAMPLE_EVERY_MS, TrafficSampler } from './traffic';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Zone } from '@atmos/engine';

const env = process.env;
const PORT = Number(env.PORT ?? 8080);
const SITE_URL = (env.ATMOS_URL ?? 'http://localhost:8085').replace(/\/+$/, '');
const DATA_URL = (env.ATMOS_DATA_URL ?? 'http://atmos/data').replace(/\/+$/, '');
const STORE = join(env.ALERTS_DATA_DIR ?? '/data', 'alerts.json');

const apiKey = env.SMTP2GO_API_KEY?.trim();
const apiUrl = (env.SMTP2GO_API_URL ?? 'https://api.smtp2go.com/v3').replace(/\/+$/, '');
const smtpReady = Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS && env.ALERTS_FROM);
const emailReady = Boolean(env.ALERTS_FROM && (apiKey || smtpReady));
const emailVia = apiKey ? 'the SMTP2GO API' : smtpReady ? `SMTP (${env.SMTP_HOST})` : 'nothing';
const smtpPort = Number(env.SMTP_PORT ?? 587);
const transport =
  smtpReady && !apiKey
    ? nodemailer.createTransport({
        host: env.SMTP_HOST,
        port: smtpPort,
        secure: smtpPort === 465,
        auth: { user: env.SMTP_USER!, pass: env.SMTP_PASS! },
      })
    : null;

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);
const store = new Store(STORE);
const placeStore = new PlaceStore(join(env.ALERTS_DATA_DIR ?? '/data', 'places.json'));
const feeder: Feeder = new Feeder({
  dir: join(env.ALERTS_DATA_DIR ?? '/data', 'forecasts'),
  zones: async (): Promise<Zone[]> => (await runner.data()).zones,
  tickMs: 5 * 60_000,
  log,
});
// Ensembles for the open hill, fetched once here and shared, from the same allowance.
const ensembles = new EnsembleCache({
  budget: {
    spentToday: () => feeder.spentToday(),
    spend: (w) => feeder.spend(w, 'ensembles'),
    dailyLimit: DAILY_LIMIT,
  },
});
// Skylines from terrain, worked out once in the background and kept.
const skylines = new SkylineBuilder({ dataDir: env.ALERTS_DATA_DIR ?? '/data', log });
const runner: Runner = new Runner({
  skylines: () => skylines.map(),
  store,
  forecasts: feeder,
  // Defined further down; only asked for when an email is written.
  traffic: () => traffic?.grid() ?? null,
  dataUrl: DATA_URL,
  siteUrl: SITE_URL,
  log,
  places: () => placeStore.list(),
  send: async (email) => {
    if (!env.ALERTS_FROM) throw new Error('Email isn’t set up: set ALERTS_FROM in .env');
    if (apiKey) return sendViaSmtp2go(email);
    if (!transport)
      throw new Error('Email isn’t set up: set SMTP2GO_API_KEY (or the SMTP settings) in .env');
    await transport.sendMail({ from: env.ALERTS_FROM, ...email });
  },
});

/** SMTP2GO's HTTP API: one POST with the key in a header, no SMTP login to get wrong. */
async function sendViaSmtp2go(email: { to: string; subject: string; text: string; html: string }) {
  const res = await fetch(`${apiUrl}/email/send`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      'X-Smtp2go-Api-Key': apiKey!,
    },
    body: JSON.stringify({
      sender: env.ALERTS_FROM,
      to: [email.to],
      subject: email.subject,
      text_body: email.text,
      html_body: email.html,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    data?: {
      succeeded?: number;
      failed?: number;
      failures?: string[];
      error?: string;
      error_code?: string;
    };
  };
  const d = body.data ?? {};
  if (!res.ok || d.error || (d.failed ?? 0) > 0 || d.succeeded === 0) {
    const why = d.error ?? d.failures?.join('; ') ?? `HTTP ${res.status}`;
    throw new Error(`SMTP2GO refused it: ${why}${d.error_code ? ` (${d.error_code})` : ''}`);
  }
}

// The scheduler: daily alerts each minute; "as soon as" alerts at five past every hour,
// when the hourly model runs have reached Open-Meteo.
let lastHour = -1;
setInterval(() => {
  const now = new Date();
  const hourly = now.getMinutes() >= 5 && now.getHours() !== lastHour;
  if (hourly) lastHour = now.getHours();
  runner.tick(hourly ? 'hourly' : 'minute').catch(() => undefined);
}, 60_000);

// Air traffic for plane trails, from OpenSky (no account). ATMOS_TRAFFIC=off turns it off.
const trafficOn = (env.ATMOS_TRAFFIC ?? 'on').toLowerCase() !== 'off';
const traffic = trafficOn ? new TrafficSampler({ dir: env.ALERTS_DATA_DIR ?? '/data', log }) : null;
if (traffic) {
  const sample = () => traffic.sample().catch(() => undefined);
  setTimeout(sample, 20_000);
  setInterval(sample, SAMPLE_EVERY_MS);
}

// Keeping score: this morning's verdicts logged once a day, each date checked against the
// archive two days later. Hourly; the site data is reloaded every six hours.
let scoreData: { at: number; data: SiteData } | null = null;
const scorekeeper = new Scorekeeper({
  dataDir: env.ALERTS_DATA_DIR ?? '/data',
  data: async () => {
    if (!scoreData || Date.now() - scoreData.at > 6 * 3_600_000) {
      scoreData = { at: Date.now(), data: await loadSiteData(DATA_URL) };
    }
    const sk = skylines.map();
    return sk ? { ...scoreData.data, skylines: sk } : scoreData.data;
  },
  forecastsFor: (id) => feeder.zone(id),
  budget: {
    spentToday: () => feeder.spentToday(),
    spend: (w) => feeder.spend(w, 'scorekeeping'),
    dailyLimit: DAILY_LIMIT,
  },
});
const scoreTick = () => scorekeeper.tick().catch(() => undefined);
// New places and hills get theirs on the next pass; a pass with nothing to do is instant.
const skylineTick = () =>
  runner
    .data()
    .then((d) => skylines.run(skylinePoints(d)))
    .catch((e) => log(`Skylines: ${String(e)}`));
setTimeout(skylineTick, 2 * 60_000);
setInterval(skylineTick, 6 * 3_600_000);
setTimeout(scoreTick, 3 * 60_000);
setInterval(scoreTick, 60 * 60_000);

// Shared forecasts: a pass every five minutes (most do nothing), and one at start.
// Home Assistant's forecast for home: only with all four HA_ settings in .env.
const homeSettings = homeConfig(env);
const home = homeSettings
  ? new HomeForecast({
      config: homeSettings,
      dataDir: env.ALERTS_DATA_DIR ?? '/data',
      budget: {
        spentToday: () => feeder.spentToday(),
        spend: (w) => feeder.spend(w, 'home'),
        limit: DAILY_LIMIT,
      },
      log,
    })
  : null;
if (home) {
  // Refreshes once an hour at most; checking every five minutes keeps it close to that.
  const homeTick = () => home.refresh().catch(() => undefined);
  setTimeout(homeTick, 20_000);
  setInterval(homeTick, 5 * 60_000);
  log('Home Assistant forecast: on');
}

// What was said first thing each day, and what people then saw.
const saidLog = new SaidLog(env.ALERTS_DATA_DIR ?? '/data');
const sightings = new SightingStore(join(env.ALERTS_DATA_DIR ?? '/data', 'sightings.json'));

// The week ahead for every listed hill and place, worked out whenever the forecasts change.
const outlook = new Outlook({
  onBuilt: (o) => {
    try {
      saidLog.keep(o);
    } catch (e) {
      log(`Couldn't keep today's verdicts: ${String(e)}`);
    }
  },
  data: () => runner.data(),
  forecastsFor: (id) => feeder.zone(id),
  version: () =>
    Object.values(feeder.index().feeds)
      .map((f) => f?.version)
      .concat(placeStore.list().map((p) => `${p.number}:${p.updatedAt}`))
      .join(','),
  log,
});

const feedTick = () =>
  feeder
    .tick()
    .catch(() => undefined)
    .then(() => outlook.refresh());
setTimeout(feedTick, 5_000);
setInterval(feedTick, 5 * 60_000);

/** One feed as gzipped JSON, with an ETag so an unchanged feed costs a 304. */
function sendFeed(req: IncomingMessage, res: ServerResponse, id: FeedId) {
  const data = feeder.feed(id);
  const gz = feeder.gzipped(id);
  if (!data || !gz) return send(res, 404, { error: 'Not fetched yet' });
  const etag = `"${data.version}"`;
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-cache',
    etag,
    vary: 'accept-encoding',
  };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  if (/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) {
    res.writeHead(200, { ...headers, 'content-encoding': 'gzip' });
    return res.end(gz);
  }
  res.writeHead(200, headers);
  res.end(gunzipSync(gz));
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 64_000) throw new Error('Too large');
    chunks.push(c as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

/** What the browser sees of an alert: everything but the bookkeeping. */
const view = (a: ReturnType<Store['list']>[number]) => ({ ...a, notified: undefined });

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const path = url.pathname.replace(/\/+$/, '');
  if (path === '/api/forecasts' && req.method === 'GET')
    return send(res, 200, {
      ...feeder.index(),
      ensembles: ensembles.status(),
      skylines: skylines.status(),
      home: home ? home.status() : null,
    });
  if (path === '/api/outlook' && req.method === 'GET') {
    const gz = outlook.gzipped();
    if (!gz) return send(res, 503, { error: 'Not worked out yet' });
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-cache',
      etag: gz.etag,
      vary: 'accept-encoding',
    };
    if (req.headers['if-none-match'] === gz.etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    if (/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) {
      res.writeHead(200, { ...headers, 'content-encoding': 'gzip' });
      return res.end(gz.body);
    }
    res.writeHead(200, headers);
    return res.end(gunzipSync(gz.body));
  }
  if (path === '/api/ha/best') {
    if (!home || !homeSettings) return send(res, 404, { error: 'Not found' });
    if (req.method !== 'GET') return send(res, 405, { error: 'GET only' });
    res.setHeader('cache-control', 'no-store');
    if (!home.authorised(req.headers.authorization)) {
      res.setHeader('www-authenticate', 'Bearer');
      return send(res, 401, { error: 'Unauthorised' });
    }
    const q = parseBestQuery(url.searchParams);
    if ('error' in q) return send(res, 400, q);
    const o = outlook.get();
    if (!o) return send(res, 503, { error: 'The outlook hasn’t been worked out yet' });
    const data = await runner.data();
    const body = bestNearHome(o, data.hills, homeSettings, q, SITE_URL);
    return body ? send(res, 200, body) : send(res, 503, { error: 'No outlook for that day yet' });
  }
  if (path === '/api/ha/home') {
    if (!home) return send(res, 404, { error: 'Not found' });
    if (req.method !== 'GET') return send(res, 405, { error: 'GET only' });
    const r = home.reply(req.headers.authorization);
    if (r.headers) for (const [k, v] of Object.entries(r.headers)) res.setHeader(k, v);
    res.setHeader('cache-control', 'no-store');
    return send(res, r.status, r.body);
  }
  if (path === '/api/skylines' && req.method === 'GET') {
    const gz = skylines.gzipped();
    if (!gz) return send(res, 404, { error: 'Not worked out yet' });
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-cache',
      etag: gz.etag,
      vary: 'accept-encoding',
    };
    if (req.headers['if-none-match'] === gz.etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    if (/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) {
      res.writeHead(200, { ...headers, 'content-encoding': 'gzip' });
      return res.end(gz.body);
    }
    res.writeHead(200, headers);
    return res.end(gunzipSync(gz.body));
  }
  if (path === '/api/scorekeeping' && req.method === 'GET')
    return send(res, 200, scorekeeper.summary());
  if (path === '/api/ensembles' && req.method === 'GET') {
    const family = url.searchParams.get('family') as EnsembleFamily;
    const lat = Number(url.searchParams.get('lat'));
    const lon = Number(url.searchParams.get('lon'));
    if (!ENSEMBLE_FAMILIES.includes(family) || !Number.isFinite(lat) || !Number.isFinite(lon))
      return send(res, 400, { error: 'Need family, lat and lon' });
    // UK and a little around it only: this isn't a general ensemble service.
    if (lat < 48 || lat > 62 || lon < -12 || lon > 4)
      return send(res, 400, { error: 'Outside the UK' });
    try {
      const data = await ensembles.get(family, lat, lon);
      if (!data) return send(res, 503, { error: "Over today's ensemble budget" });
      const body = gzipSync(JSON.stringify(data));
      const headers = {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'private, max-age=600',
        vary: 'accept-encoding',
      };
      if (/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) {
        res.writeHead(200, { ...headers, 'content-encoding': 'gzip' });
        return res.end(body);
      }
      res.writeHead(200, headers);
      return res.end(JSON.stringify(data));
    } catch (e) {
      return send(res, 502, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  if (path === '/api/traffic/grid' && req.method === 'GET')
    return traffic
      ? send(res, 200, traffic.grid())
      : send(res, 404, { error: 'Traffic sampling is off' });
  if (path === '/api/traffic/map' && req.method === 'GET') {
    if (!traffic) return send(res, 404, { error: 'Traffic sampling is off' });
    const body = gzipSync(JSON.stringify(traffic.map()));
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-encoding': 'gzip',
    });
    return res.end(body);
  }
  if (path === '/api/traffic' && req.method === 'GET')
    return traffic
      ? send(res, 200, traffic.summary())
      : send(res, 404, { error: 'Traffic sampling is off' });
  const fm = path.match(/^\/api\/forecasts\/([a-z]+)$/);
  if (fm && req.method === 'GET') {
    const id = fm[1] as FeedId;
    if (!FEED_IDS.includes(id)) return send(res, 404, { error: 'No such feed' });
    return sendFeed(req, res, id);
  }
  const sm = path.match(/^\/api\/sightings(?:\/([0-9a-f-]{36}))?$/);
  if (sm) {
    const id = sm[1];
    try {
      if (!id && req.method === 'GET') return send(res, 200, { sightings: sightings.list() });
      if (!id && req.method === 'POST') {
        const input = sightingInput.parse(await readJson(req));
        const problem = SightingStore.dateProblem(input.date);
        if (problem) return send(res, 400, { error: problem });
        const data = await runner.data();
        const hill = data.hills.get(input.hill);
        const cfg = data.config.profiles[input.condition];
        if (!hill) return send(res, 400, { error: 'Atmos doesn’t know that hill.' });
        if (!cfg?.periods.includes(input.period))
          return send(res, 400, { error: 'That condition isn’t judged at that time of day.' });
        // Only listed hills and places are in the outlook: elsewhere there's no "said".
        const scored =
          data.listNumbers.has(hill.number) ||
          [...data.placeNumbers.values()].includes(hill.number);
        const said = scored
          ? saidLog.lookup(input.date, input.hill, input.condition, input.period)
          : null;
        return send(res, 201, sightings.add(input, hill.name, said));
      }
      if (id && req.method === 'DELETE') {
        return sightings.remove(id)
          ? send(res, 200, {})
          : send(res, 404, { error: 'It’s already gone.' });
      }
      return send(res, 405, { error: 'Not allowed' });
    } catch (e) {
      if (e instanceof z.ZodError || e instanceof SyntaxError)
        return send(res, 400, { error: 'That sighting isn’t complete.' });
      log(`Sightings: ${String(e)}`);
      return send(res, 500, { error: 'The server couldn’t save that.' });
    }
  }
  const pm = path.match(/^\/api\/places(?:\/([0-9a-f-]{36}))?$/);
  if (pm) {
    const id = pm[1];
    try {
      if (!id && req.method === 'GET') return send(res, 200, { places: placeStore.list() });
      if (!id && req.method === 'POST') {
        const p = placeStore.create(placeInput.parse(await readJson(req)));
        void skylineTick();
        return send(res, 201, p);
      }
      if (id && req.method === 'PUT') {
        const p = placeStore.update(id, placeInput.parse(await readJson(req)));
        if (p) void skylineTick();
        return p ? send(res, 200, p) : send(res, 404, { error: 'No such place' });
      }
      if (id && req.method === 'DELETE') {
        return placeStore.remove(id)
          ? send(res, 204, {})
          : send(res, 404, { error: 'No such place' });
      }
      return send(res, 405, { error: 'Not allowed' });
    } catch (e) {
      if (e instanceof z.ZodError) {
        return send(res, 400, {
          error: 'That place isn’t complete',
          issues: e.issues.map((i) => i.message),
        });
      }
      if (e instanceof SyntaxError) return send(res, 400, { error: 'Not valid JSON' });
      return send(res, 500, { error: (e as Error).message });
    }
  }
  const m = path.match(/^\/api\/alerts(?:\/([0-9a-f-]{36}))?(?:\/(test))?$/);
  try {
    if (path === '/api/alerts/status' && req.method === 'GET') {
      return send(res, 200, {
        ok: true,
        email: emailReady,
        via: emailVia,
        from: env.ALERTS_FROM ?? null,
        lastRun: runner.lastRun,
        forecasts: feeder.index(),
        count: store.list().length,
      });
    }
    if (!m) return send(res, 404, { error: 'Not found' });
    const [, id, action] = m;
    if (!id && req.method === 'GET') return send(res, 200, { alerts: store.list().map(view) });
    if (!id && req.method === 'POST') {
      const input = alertInput.parse(await readJson(req));
      return send(res, 201, view(store.create(input)));
    }
    if (id && !action && req.method === 'PUT') {
      const input = alertInput.parse(await readJson(req));
      const a = store.update(id, input);
      return a ? send(res, 200, view(a)) : send(res, 404, { error: 'No such alert' });
    }
    if (id && !action && req.method === 'DELETE') {
      return store.remove(id) ? send(res, 204, {}) : send(res, 404, { error: 'No such alert' });
    }
    if (id && action === 'test' && req.method === 'POST') {
      const a = store.get(id);
      if (!a) return send(res, 404, { error: 'No such alert' });
      if (!emailReady)
        return send(res, 400, {
          error: 'Email isn’t set up yet: set SMTP2GO_API_KEY and ALERTS_FROM in .env.',
        });
      const r = await runner.run([a], Date.now(), true);
      return send(res, 200, r);
    }
    return send(res, 405, { error: 'Not allowed' });
  } catch (e) {
    if (e instanceof z.ZodError) {
      return send(res, 400, {
        error: 'That alert isn’t complete',
        issues: e.issues.map((i) => i.message),
      });
    }
    if (e instanceof SyntaxError) return send(res, 400, { error: 'Not valid JSON' });
    return send(res, 500, { error: (e as Error).message });
  }
});

server.listen(PORT, () => {
  log(
    `Atmos alerts on :${PORT}; data from ${DATA_URL}; links to ${SITE_URL}; ${store.list().length} alerts, ${placeStore.list().length} places`,
  );
  log(
    emailReady
      ? `Email via ${emailVia}, from ${env.ALERTS_FROM}`
      : 'Email isn’t set up: set SMTP2GO_API_KEY and ALERTS_FROM in .env.',
  );
});
