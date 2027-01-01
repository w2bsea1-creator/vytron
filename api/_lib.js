/**
 * Shared helpers for the Vercel deployment.
 *
 * On Vercel there is no aria2c/yt-dlp: serverless functions cannot keep a
 * long-running download engine or native binaries. So the Vercel project hosts
 * the dashboard + a thin proxy, and forwards every API call to a real Vytron
 * engine you run on a VPS / Docker host:
 *
 *   VYTRON_ENGINE_URL    https://engine.example.com   (required)
 *   VYTRON_ENGINE_TOKEN  shared secret               (optional)
 */

import { actionsConfigured } from './_store.js';

const RAW_ENGINE = (process.env.VYTRON_ENGINE_URL || '').trim();
export const ENGINE = RAW_ENGINE.replace(/\/+$/, '');
export const TOKEN = (process.env.VYTRON_ENGINE_TOKEN || '').trim();
export const configured = ENGINE.length > 0;

/**
 * Two ways to run Vytron from Vercel:
 *
 *   engine   — proxy every call to a real engine (VPS / Oracle free tier / Docker)
 *   actions  — no server at all: jobs are dispatched to GitHub Actions runners,
 *              files land in Supabase storage
 *
 * `VYTRON_MODE` wins; otherwise an engine URL implies `engine`, and Supabase
 * credentials imply `actions`.
 */
export const MODE = (() => {
  const explicit = (process.env.VYTRON_MODE || '').trim().toLowerCase();
  if (explicit === 'engine' || explicit === 'actions') return explicit;
  if (configured) return 'engine';
  if (actionsConfigured) return 'actions';
  return 'none';
})();

export const isActions = MODE === 'actions';
export const isEngine = MODE === 'engine';

export function engineUrl(pathname, search = '') {
  const suffix = search ? (search.startsWith('?') ? search : `?${search}`) : '';
  return `${ENGINE}${pathname}${suffix}`;
}

function authHeaders(extra = {}) {
  return TOKEN ? { ...extra, 'x-vytron-token': TOKEN } : { ...extra };
}

export function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(body);
}

/** The response the UI shows when no engine is wired up yet. */
export function notConfigured(res, { soft = false } = {}) {
  const payload = {
    configured: false,
    error: 'engine_not_configured',
    message:
      'This deployment is only the dashboard. Either point VYTRON_ENGINE_URL at your Vytron engine ' +
      '(docker run -p 3000:3000 …) or set SUPABASE_URL + SUPABASE_SERVICE_KEY to run downloads on ' +
      'GitHub Actions runners.',
    docs: 'https://github.com/w2bsea1-creator/vytron#deploy-the-dashboard-on-vercel',
  };
  return sendJson(res, soft ? 200 : 503, payload);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/**
 * Forward the current request to the engine and mirror its response.
 */
export async function proxy(req, res, pathname, { method, search } = {}) {
  if (!configured) return notConfigured(res);

  const httpMethod = method || req.method || 'GET';
  const query = search !== undefined ? search : (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '');

  const init = { method: httpMethod, headers: authHeaders({ accept: 'application/json' }) };

  if (httpMethod !== 'GET' && httpMethod !== 'HEAD') {
    const body = await readBody(req);
    if (body.length) {
      init.body = body;
      init.headers['content-type'] = req.headers['content-type'] || 'application/json';
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 55_000);
  init.signal = controller.signal;

  let upstream;
  try {
    upstream = await fetch(engineUrl(pathname, query), init);
  } catch (error) {
    clearTimeout(timer);
    return sendJson(res, 502, {
      error: 'engine_unreachable',
      message: `Could not reach the engine at ${ENGINE}: ${error.message}`,
    });
  }
  clearTimeout(timer);

  const buffer = Buffer.from(await upstream.arrayBuffer());
  res.statusCode = upstream.status;
  res.setHeader('content-type', upstream.headers.get('content-type') || 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(buffer);
}

/** 302 the browser straight at the engine (used for file streaming / range requests). */
export function redirectToEngine(res, pathname, search) {
  if (!configured) return notConfigured(res);
  const url = new URL(engineUrl(pathname, search));
  if (TOKEN) url.searchParams.set('token', TOKEN);
  res.statusCode = 302;
  res.setHeader('location', url.toString());
  res.setHeader('cache-control', 'no-store');
  res.end();
}

/** Vercel gives `req.query`, but keep a fallback for plain-node testing. */
export function queryOf(req) {
  if (req.query && typeof req.query === 'object') return req.query;
  const url = new URL(req.url, 'http://localhost');
  return Object.fromEntries(url.searchParams.entries());
}
