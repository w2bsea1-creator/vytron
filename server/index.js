/**
 * Vytron HTTP server — zero dependencies.
 *
 * Serves the dashboard from ./public and a small JSON API:
 *   GET    /api/status                 tool versions + supported-site count
 *   POST   /api/analyze                probe a link before downloading
 *   GET    /api/jobs                   job list
 *   POST   /api/jobs                   create job(s)
 *   POST   /api/jobs/:id/:action       pause | resume | cancel | retry
 *   DELETE /api/jobs/:id               forget a job
 *   GET    /api/sites                  supported site catalogue
 *   GET    /api/files                  files on disk
 *   GET    /api/files/raw?path=…       stream / download a file
 *   DELETE /api/files?path=…           delete a file
 *   GET/POST /api/settings             queue + connection settings
 *   GET    /api/events                 server-sent events (live progress)
 */
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { createReadStream } from 'node:fs';
import { readFile, stat, rm, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { Aria2 } from './aria2.js';
import { JobManager, listFiles, classifyUrl } from './jobs.js';
import { loadSites } from './sites.js';
import { ROOT, resolveTools, run, ensureDirs } from './tools.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const DOWNLOAD_DIR = process.env.VYTRON_DOWNLOAD_DIR || path.join(ROOT, 'downloads');
const PORT = Number(process.env.PORT || 3000);
// Set VYTRON_TOKEN to expose this engine to a remote dashboard (e.g. the Vercel
// deployment). Clients must send `x-vytron-token` or `?token=`.
const ACCESS_TOKEN = (process.env.VYTRON_TOKEN || '').trim();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.torrent': 'application/x-bittorrent',
  '.zip': 'application/zip',
  '.pdf': 'application/pdf',
};

const log = (tag, message) => {
  const time = new Date().toISOString().slice(11, 19);
  console.log(`\x1b[90m${time}\x1b[0m \x1b[36m${tag}\x1b[0m ${message}`);
};

/* ------------------------------------------------------------------ helpers */

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function safeJoin(root, relative) {
  const target = path.resolve(root, relative);
  const normalisedRoot = path.resolve(root);
  if (target !== normalisedRoot && !target.startsWith(normalisedRoot + path.sep)) {
    throw new Error('Path escapes the downloads folder');
  }
  return target;
}

/* ---------------------------------------------------------------- app state */

const state = {
  tools: {},
  versions: {},
  sites: { count: 0, namespaces: [], extractors: [] },
  settings: { concurrency: 2, connections: 16, rateLimit: 0 },
};

let aria2;
let manager;
const sseClients = new Set();

function broadcast(payload) {
  const frame = `data: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(frame);
    } catch {
      sseClients.delete(client);
    }
  }
}

function jobsPayload() {
  return {
    type: 'jobs',
    jobs: manager.snapshot(),
    settings: manager.settings,
    stats: {
      active: manager.activeCount,
      queued: [...manager.jobs.values()].filter((job) => job.status === 'queued').length,
      complete: [...manager.jobs.values()].filter((job) => job.status === 'complete').length,
      failed: [...manager.jobs.values()].filter((job) => job.status === 'error').length,
    },
  };
}

/* ------------------------------------------------------------------ analysis */

const analyzeCache = new Map(); // url -> { at, promise }
const ANALYZE_TTL_MS = 120_000;

function cachedProbe(url, factory) {
  const hit = analyzeCache.get(url);
  if (hit && Date.now() - hit.at < ANALYZE_TTL_MS) return hit.promise;
  const promise = factory();
  analyzeCache.set(url, { at: Date.now(), promise });
  if (analyzeCache.size > 200) analyzeCache.delete(analyzeCache.keys().next().value);
  return promise;
}

async function probeWithYtdlp(url) {
  const args = ['--dump-single-json', '--no-warnings', '--no-playlist', '--ignore-config', url];
  const result = await run(state.tools.ytdlp, args, { timeout: 45_000 });
  if (result.code !== 0) return null;
  try {
    const info = JSON.parse(result.stdout);
    const heights = [...new Set(
      (info.formats || [])
        .map((format) => Number(format.height))
        .filter((height) => Number.isFinite(height) && height > 0),
    )].sort((a, b) => b - a);

    return {
      engine: 'yt-dlp',
      title: info.title || null,
      uploader: info.uploader || info.channel || null,
      duration: info.duration || null,
      thumbnail: info.thumbnail || null,
      extractor: info.extractor_key || info.extractor || 'generic',
      webpageUrl: info.webpage_url || url,
      isLive: Boolean(info.is_live),
      heights: heights.slice(0, 8),
      formats: (info.formats || []).length,
      kind: 'media',
    };
  } catch {
    return null;
  }
}

function filenameFromUrl(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || url);
  } catch {
    return url;
  }
}

/**
 * HEAD probe for direct links. curl is preferred over fetch() because it honours
 * the operating system trust store (some hosts sit behind TLS-inspecting proxies
 * that Node's bundled CA list does not know about).
 */
async function probeDirect(url) {
  const fallback = { engine: 'aria2c', title: filenameFromUrl(url), kind: 'direct', size: 0 };

  const curl = await run('curl', ['-sIL', '--max-time', '20', '--retry', '1', url], { timeout: 25_000 });
  if (curl.code === 0 && curl.stdout.trim()) {
    const blocks = curl.stdout.trim().split(/\r?\n\r?\n/);
    const last = blocks[blocks.length - 1] || '';
    const status = Number((/^HTTP\/[\d.]+\s+(\d+)/m.exec(last) || [])[1] || 0);
    const size = Number((/^content-length:\s*(\d+)/im.exec(last) || [])[1] || 0);
    const type = (/^content-type:\s*(.+)$/im.exec(last) || [])[1] || '';
    const disposition = (/^content-disposition:\s*(.+)$/im.exec(last) || [])[1] || '';
    const filename = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition)?.[1];
    return {
      ...fallback,
      status,
      size,
      contentType: type.trim(),
      title: filename ? decodeURIComponent(filename) : fallback.title,
    };
  }

  try {
    const res = await fetch(url, { method: 'HEAD', redirect: 'follow' });
    return {
      ...fallback,
      status: res.status,
      size: Number(res.headers.get('content-length') || 0),
      contentType: (res.headers.get('content-type') || '').trim(),
    };
  } catch {
    // Unknown size is fine — aria2c discovers it live.
    return fallback;
  }
}

/* --------------------------------------------------------------- static files */

async function serveStatic(req, res, urlPath) {
  const relative = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const filePath = safeJoin(PUBLIC_DIR, relative);
  try {
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error('not a file');
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'content-length': info.size,
      'cache-control': 'no-cache',
    });
    if (req.method === 'HEAD') return res.end();
    createReadStream(filePath).pipe(res);
  } catch {
    const index = path.join(PUBLIC_DIR, 'index.html');
    try {
      const body = await readFile(index);
      res.writeHead(200, { 'content-type': MIME['.html'], 'content-length': body.length });
      res.end(body);
    } catch {
      sendJson(res, 404, { error: 'Not found' });
    }
  }
}

/** Range-aware file streaming so media files can be scrubbed in the browser. */
async function serveDownloadFile(req, res, filePath, { download = false } = {}) {
  let info;
  try {
    info = await stat(filePath);
  } catch {
    sendJson(res, 404, { error: 'File not found' });
    return;
  }

  const name = path.basename(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const headers = {
    'content-type': MIME[ext] || 'application/octet-stream',
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
  };
  if (download) {
    headers['content-disposition'] = `attachment; filename="${encodeURIComponent(name).replace(/'/g, '')}"; filename*=UTF-8''${encodeURIComponent(name)}`;
  }

  const range = req.headers.range;
  if (range) {
    const match = /bytes=(\d*)-(\d*)/.exec(range);
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Number(match[2]) : info.size - 1;
      if (start >= info.size || end >= info.size || start > end) {
        res.writeHead(416, { 'content-range': `bytes */${info.size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        ...headers,
        'content-range': `bytes ${start}-${end}/${info.size}`,
        'content-length': end - start + 1,
      });
      createReadStream(filePath, { start, end }).pipe(res);
      return;
    }
  }

  res.writeHead(200, { ...headers, 'content-length': info.size });
  createReadStream(filePath).pipe(res);
}

/* ------------------------------------------------------------------- routing */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const { pathname } = url;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
    });
    res.end();
    return;
  }

  try {
    // ------------------------------------------------------------- engine auth
    if (ACCESS_TOKEN && pathname.startsWith('/api/')) {
      const provided = req.headers['x-vytron-token'] || url.searchParams.get('token');
      if (provided !== ACCESS_TOKEN) {
        return sendJson(res, 401, { error: 'unauthorized', message: 'Missing or wrong engine token' });
      }
    }

    /* ---------------------------------------------------------------- events */
    if (pathname === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'access-control-allow-origin': '*',
      });
      res.write('retry: 3000\n\n');
      res.write(`data: ${JSON.stringify(jobsPayload())}\n\n`);
      sseClients.add(res);
      const ping = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          /* ignore */
        }
      }, 20_000);
      ping.unref?.();
      req.on('close', () => {
        clearInterval(ping);
        sseClients.delete(res);
      });
      return;
    }

    /* ---------------------------------------------------------------- status */
    if (pathname === '/api/status' && req.method === 'GET') {
      const stats = await listFiles(DOWNLOAD_DIR);
      return sendJson(res, 200, {
        ready: Boolean(state.tools.aria2c && state.tools.ytdlp),
        tools: {
          aria2c: { path: state.tools.aria2c || null, version: state.versions.aria2c || null, features: state.versions.aria2cFeatures || null },
          ytdlp: { path: state.tools.ytdlp || null, version: state.versions.ytdlp || null },
          ffmpeg: { path: state.tools.ffmpeg || null, version: state.versions.ffmpeg || null },
        },
        sites: {
          count: state.sites.count,
          families: state.sites.namespaces?.length || 0,
          broken: state.sites.broken?.length || 0,
        },
        settings: manager.settings,
        downloads: { dir: DOWNLOAD_DIR, files: stats.length, bytes: stats.reduce((sum, f) => sum + f.size, 0) },
        host: os.hostname(),
      });
    }

    if (pathname === '/api/tools/refresh' && req.method === 'POST') {
      const resolved = await resolveTools({ log });
      state.tools = resolved.tools;
      state.versions = resolved.versions;
      manager.tools = resolved.tools;
      aria2.bin = resolved.tools.aria2c;
      state.sites = await loadSites({ ytdlp: resolved.tools.ytdlp, cacheFile: path.join(DATA_DIR, 'sites.json'), log, force: true });
      return sendJson(res, 200, { ok: true, tools: state.tools, versions: state.versions, sites: state.sites.count });
    }

    /* ----------------------------------------------------------------- sites */
    if (pathname === '/api/sites' && req.method === 'GET') {
      const query = (url.searchParams.get('q') || '').toLowerCase().trim();
      const limit = Math.min(2000, Number(url.searchParams.get('limit') || 400));
      const all = state.sites.extractors || [];
      const matches = query ? all.filter((name) => name.toLowerCase().includes(query)) : all;
      return sendJson(res, 200, {
        count: state.sites.count,
        broken: state.sites.broken?.length || 0,
        families: (state.sites.namespaces || []).slice(0, 60),
        generatedAt: state.sites.generatedAt,
        matched: matches.length,
        extractors: matches.slice(0, limit),
      });
    }

    /* --------------------------------------------------------------- analyze */
    if (pathname === '/api/analyze' && req.method === 'POST') {
      const body = await readBody(req);
      const target = String(body.url || '').trim();
      if (!target) return sendJson(res, 400, { error: 'A URL is required' });

      const shape = classifyUrl(target);
      if (shape.kind === 'torrent') {
        const name = /^magnet:/i.test(target)
          ? decodeURIComponent((target.match(/[?&]dn=([^&]+)/) || [])[1] || 'Magnet link')
          : target.split('/').pop();
        return sendJson(res, 200, { kind: 'torrent', engine: 'aria2c', title: name });
      }

      // Straight files skip yt-dlp entirely — aria2c handles them better.
      const wantsDirect = body.mode === 'direct' || shape.kind === 'direct';

      const info = await cachedProbe(`${wantsDirect ? 'direct' : 'auto'}:${target}`, async () => {
        let probed = null;
        if (state.tools.ytdlp && !wantsDirect) probed = await probeWithYtdlp(target);
        if (!probed) {
          probed = await probeDirect(target);
          probed.kind = wantsDirect ? 'direct' : probed.kind || 'direct';
        }
        return probed;
      });
      return sendJson(res, 200, info);
    }

    /* ------------------------------------------------------------------ jobs */
    if (pathname === '/api/jobs' && req.method === 'GET') {
      return sendJson(res, 200, jobsPayload());
    }

    if (pathname === '/api/jobs' && req.method === 'POST') {
      const body = await readBody(req);
      const ids = manager.create(body);
      return sendJson(res, 201, { created: ids, jobs: manager.snapshot() });
    }

    const jobAction = /^\/api\/jobs\/([\w-]+)(?:\/(pause|resume|cancel|retry))?$/.exec(pathname);
    if (jobAction) {
      const [, id, action] = jobAction;
      if (req.method === 'DELETE') {
        await manager.remove(id);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST') {
        if (!action) return sendJson(res, 400, { error: 'Unknown action' });
        if (action === 'pause') return sendJson(res, 200, await manager.pause(id));
        if (action === 'resume') return sendJson(res, 200, await manager.resume(id));
        if (action === 'cancel') return sendJson(res, 200, await manager.cancel(id));
        if (action === 'retry') return sendJson(res, 200, await manager.retry(id));
      }
    }

    /* ----------------------------------------------------------------- files */
    if (pathname === '/api/files' && req.method === 'GET') {
      const files = await listFiles(DOWNLOAD_DIR);
      return sendJson(res, 200, { dir: DOWNLOAD_DIR, files });
    }

    if (pathname === '/api/files/raw' && req.method === 'GET') {
      const relative = url.searchParams.get('path') || '';
      const filePath = safeJoin(DOWNLOAD_DIR, relative);
      return serveDownloadFile(req, res, filePath, { download: url.searchParams.get('download') === '1' });
    }

    if (pathname === '/api/files' && req.method === 'DELETE') {
      const relative = url.searchParams.get('path') || '';
      const filePath = safeJoin(DOWNLOAD_DIR, relative);
      await rm(filePath, { force: true });
      return sendJson(res, 200, { ok: true });
    }

    /* -------------------------------------------------------------- settings */
    if (pathname === '/api/settings' && req.method === 'POST') {
      const body = await readBody(req);
      const settings = await manager.setSettings(body);
      return sendJson(res, 200, { settings });
    }

    /* ---------------------------------------------------------------- static */
    if (!pathname.startsWith('/api/')) {
      return serveStatic(req, res, pathname);
    }

    return sendJson(res, 404, { error: 'Unknown endpoint' });
  } catch (error) {
    const notFound = /not found|Unknown endpoint/i.test(error.message || '');
    if (!notFound) log('error  ', error.stack || error.message);
    if (!res.headersSent) sendJson(res, notFound ? 404 : 500, { error: error.message });
    else res.end();
  }
});

/* -------------------------------------------------------------------- boot */

async function main() {
  await ensureDirs([DATA_DIR, DOWNLOAD_DIR, path.join(ROOT, 'bin')]);

  log('boot   ', 'resolving tools (aria2c, yt-dlp, ffmpeg)…');
  const resolved = await resolveTools({ log });
  state.tools = resolved.tools;
  state.versions = resolved.versions;

  if (!resolved.ready) {
    log('boot   ', 'WARNING: aria2c and/or yt-dlp missing. Run `npm run bootstrap` (Linux/macOS) then reload.');
  } else {
    log('boot   ', `aria2c ${state.versions.aria2c} · yt-dlp ${state.versions.ytdlp} · ffmpeg ${state.versions.ffmpeg || 'missing'}`);
  }

  state.sites = await loadSites({
    ytdlp: resolved.tools.ytdlp,
    cacheFile: path.join(DATA_DIR, 'sites.json'),
    log,
  });

  aria2 = new Aria2({
    bin: resolved.tools.aria2c,
    dir: DOWNLOAD_DIR,
    sessionFile: path.join(DATA_DIR, 'aria2.session'),
    log,
  });

  manager = new JobManager({
    tools: resolved.tools,
    aria2,
    paths: { downloads: DOWNLOAD_DIR, stateFile: path.join(DATA_DIR, 'state.json') },
    settings: state.settings,
    log,
  });

  await manager.load();
  state.settings = manager.settings;

  if (resolved.tools.aria2c) {
    aria2
      .start()
      .then(() => {
        const cap = Number(manager.settings.rateLimit) || 0;
        if (cap > 0) {
          return aria2.changeGlobalOption({ 'max-overall-download-limit': `${cap}K` });
        }
        return null;
      })
      .catch((error) => log('aria2c ', `daemon start failed: ${error.message}`));
  }

  let pending = null;
  manager.on('change', () => {
    if (pending) return;
    pending = setTimeout(() => {
      pending = null;
      broadcast(jobsPayload());
    }, 250);
    pending.unref?.();
  });

  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
      log('boot   ', `port ${PORT} is already in use — start with PORT=3001 npm start`);
      process.exit(1);
    }
    throw error;
  });

  server.listen(PORT, '0.0.0.0', () => {
    log('boot   ', `Vytron is live on http://0.0.0.0:${PORT}`);
    log('boot   ', `${state.sites.count} supported sites · downloads → ${DOWNLOAD_DIR}`);
  });

  const shutdown = async () => {
    log('boot   ', 'shutting down…');
    await manager.shutdown();
    await aria2.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2_500).unref?.();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error) => {
  console.error('Fatal:', error);
  process.exit(1);
});
