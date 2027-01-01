#!/usr/bin/env node
/**
 * Vytron runner — claims one queued job and downloads it on a GitHub Actions
 * runner.
 *
 * Why a runner? Serverless platforms cannot keep native binaries or a long-lived
 * process, but a public-repository GitHub runner is free, has 4 CPUs / 16 GB RAM,
 * a 14 GB disk and a 6-hour limit — and it ships aria2c, ffmpeg and python. The
 * finished file is uploaded into Supabase storage, where the dashboard streams it
 * from.
 *
 * Credentials: no repository secrets are required. The runner mints a GitHub OIDC
 * token (`permissions: id-token: write`) and trades it at /api/runner/creds for
 * the Supabase URL + service key, which the dashboard only hands to verified runs
 * of this repository on `main`. Set SUPABASE_URL/SUPABASE_SERVICE_KEY instead to
 * skip the broker (e.g. when you do have repository secrets).
 *
 * Inputs (environment):
 *   JOB_ID          optional — without it the oldest queued job is claimed
 *   VYTRON_API_BASE dashboard origin used for the credential broker
 *   SUPABASE_URL, SUPABASE_SERVICE_KEY   optional direct credentials
 *   VYTRON_BUCKET   default "vytron"
 *   VYTRON_WORKDIR  default "$RUNNER_TEMP/vytron"
 */
import { spawn } from 'node:child_process';
import { createReadStream, writeFileSync } from 'node:fs';
import { mkdir, readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

let SUPABASE = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
let KEY = (process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
let JOB_ID = (process.env.JOB_ID || '').trim();
const BUCKET = (process.env.VYTRON_BUCKET || 'vytron').trim();
const API_BASE = (process.env.VYTRON_API_BASE || 'https://vytron-ten.vercel.app').trim().replace(/\/+$/, '');
const OIDC_AUDIENCE = (process.env.VYTRON_OIDC_AUD || 'vytron').trim();
const WORK = process.env.VYTRON_WORKDIR || path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'vytron');
const RUN_URL =
  process.env.GITHUB_RUN_ID && process.env.GITHUB_REPOSITORY
    ? `https://github.com/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : null;

const MAX_LOG = 8;

/* ------------------------------------------------------------ credentials */

/** Short-lived OIDC token minted by the Actions runtime (no secret needed). */
async function githubOidcToken() {
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !requestToken) {
    throw new Error(
      'no OIDC endpoint — add `permissions: id-token: write` to the workflow, or set SUPABASE_URL/SUPABASE_SERVICE_KEY',
    );
  }
  const endpoint = `${url}${url.includes('?') ? '&' : '?'}audience=${encodeURIComponent(OIDC_AUDIENCE)}`;
  const res = await fetch(endpoint, { headers: { authorization: `Bearer ${requestToken}` } });
  if (!res.ok) throw new Error(`could not mint OIDC token (${res.status})`);
  const data = await res.json();
  if (!data.value) throw new Error('OIDC endpoint returned no token');
  return data.value;
}

async function bootstrapCredentials() {
  if (SUPABASE && KEY) return;

  const token = await githubOidcToken();
  const res = await fetch(`${API_BASE}/api/runner/creds`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`credential broker refused (${res.status}): ${text.slice(0, 200)}`);

  const data = JSON.parse(text || '{}');
  if (!data.supabase_url || !data.supabase_key) throw new Error('credential broker returned incomplete data');
  SUPABASE = String(data.supabase_url).replace(/\/+$/, '');
  KEY = String(data.supabase_key);
}

/* --------------------------------------------------------------- supabase */

function authHeaders(extra = {}) {
  return { apikey: KEY, authorization: `Bearer ${KEY}`, 'content-type': 'application/json', ...extra };
}

async function rest(pathname, { method = 'GET', body, headers } = {}) {
  const res = await fetch(`${SUPABASE}/rest/v1/${pathname}`, {
    method,
    headers: authHeaders(headers),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`supabase ${method} ${pathname} -> ${res.status} ${text.slice(0, 300)}`);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const COLUMNS =
  'id,url,kind,status,options,title,extractor,duration,thumbnail,progress,log_tail,file,storage_path';

async function getJob() {
  const rows = await rest(`vytron_jobs?select=${COLUMNS}&id=eq.${encodeURIComponent(JOB_ID)}&limit=1`);
  return rows?.[0] || null;
}

let logLines = [];
// Every non-progress line the downloader prints, so a failure explains itself.
let rawTail = [];

function remember(line) {
  const clean = String(line).trim().slice(0, 300);
  if (!clean) return;
  rawTail.push(clean);
  if (rawTail.length > 30) rawTail = rawTail.slice(-30);
}

/** The most informative lines for a failure: errors, then whatever came last. */
function failureDetail() {
  const errors = rawTail.filter((line) => /(^|\s)(ERROR|error:|ExtractorError)/.test(line));
  const picked = [...errors.slice(-2), ...rawTail.slice(-2)];
  return [...new Set(picked)].join(' | ').slice(0, 480);
}
let lastPatch = 0;
let pendingPatch = null;

async function patch(payload, { force = true } = {}) {
  const now = Date.now();
  if (!force && now - lastPatch < 3500) {
    pendingPatch = payload;
    return;
  }
  lastPatch = now;
  pendingPatch = null;
  await rest(`vytron_jobs?id=eq.${encodeURIComponent(JOB_ID)}`, { method: 'PATCH', body: payload });
}

function log(line) {
  const clean = String(line).trim();
  if (!clean) return;
  console.log(clean);
  logLines.push(clean.slice(0, 400));
  if (logLines.length > MAX_LOG) logLines = logLines.slice(-MAX_LOG);
}

async function progress(patchBody) {
  await patch({ ...patchBody, log_tail: logLines }, { force: false }).catch((error) =>
    console.error('progress patch failed:', error.message),
  );
}

/* ---------------------------------------------------------------- helpers */

function encodeObjectPath(objectPath) {
  return String(objectPath)
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
}

async function upload(filePath, objectPath) {
  const res = await fetch(`${SUPABASE}/storage/v1/object/${BUCKET}/${encodeObjectPath(objectPath)}`, {
    method: 'POST',
    headers: {
      apikey: KEY,
      authorization: `Bearer ${KEY}`,
      'content-type': 'application/octet-stream',
      'x-upsert': 'true',
      'cache-control': 'max-age=3600',
    },
    body: createReadStream(filePath),
    duplex: 'half',
  });
  if (!res.ok) throw new Error(`storage upload failed (${res.status}) ${(await res.text()).slice(0, 200)}`);
}

const SIZE_UNITS = { B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, KB: 1000, MB: 1000 ** 2, GB: 1000 ** 3 };

function parseSize(value, unit) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return 0;
  return Math.round(amount * (SIZE_UNITS[unit] || 1));
}

function slugify(name) {
  return name
    .replace(/[^\w.\-+() ]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || 'download';
}

async function listFiles(dir) {
  const out = [];
  const walk = async (current) => {
    let entries = [];
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (!/\.(aria2|part|ytdl|tmp)$/i.test(entry.name)) out.push(full);
    }
  };
  await walk(dir);
  return out;
}

async function largestFile(dir) {
  const files = await listFiles(dir);
  let best = null;
  for (const file of files) {
    const info = await stat(file);
    if (!best || info.size > best.size) best = { path: file, size: info.size, name: path.basename(file) };
  }
  return best;
}

/* ------------------------------------------------------- cancellation poll */

let child = null;
let cancelRequested = false;

function watchCancellation() {
  const timer = setInterval(async () => {
    try {
      const job = await getJob();
      if (job && job.status === 'canceled') {
        cancelRequested = true;
        log('cancel requested — stopping the download');
        if (child && !child.killed) child.kill('SIGTERM');
      }
    } catch {
      /* transient network error — try again next tick */
    }
  }, 5000);
  timer.unref?.();
  return timer;
}

/* ------------------------------------------------------------------ yt-dlp */

function ytdlpArgs(job, outDir, settings) {
  const opts = job.options || {};
  const connections = Math.max(1, Math.min(32, Number(settings.connections) || 16));
  const args = [
    '--no-colors',
    '--newline',
    '--progress',
    '--no-simulate',
    '--no-warnings',
    '--progress-template',
    'download:VYTPRG|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s',
    '--print',
    'before_dl:VYTMETA|%(title)s|%(duration)s|%(uploader)s|%(extractor_key)s|%(thumbnail)s',
    '--print',
    'after_move:VYTFILE|%(filepath)s',
    '--paths',
    outDir,
    '--output',
    '%(title).150B [%(id)s].%(ext)s',
    '--trim-filenames',
    '180',
    '--retries',
    '5',
    '--fragment-retries',
    '10',
    '--no-mtime',
    '--ignore-config',
    opts.playlist ? '--yes-playlist' : '--no-playlist',
  ];

  if (opts.mode === 'audio') {
    args.push('-f', 'ba/b', '--extract-audio');
    if (opts.audioFormat && opts.audioFormat !== 'best') args.push('--audio-format', opts.audioFormat);
    args.push('--audio-quality', '0');
  } else {
    const quality = opts.quality || 'best';
    if (quality === 'best') args.push('-f', 'bv*+ba/b');
    else args.push('-f', `bv*[height<=${quality}]+ba/b[height<=${quality}]/bv*+ba/b`);

    if (opts.container === 'mp4') args.push('--merge-output-format', 'mp4', '--remux-video', 'mp4');
    else if (opts.container === 'mkv' || opts.container === 'webm') args.push('--merge-output-format', opts.container);
  }

  if (opts.embedThumbnail) args.push('--embed-thumbnail');
  if (opts.embedMetadata) args.push('--embed-metadata');
  if (opts.embedSubs) args.push('--write-subs', '--write-auto-subs', '--embed-subs');
  if (opts.sponsorblock) args.push('--sponsorblock-remove', 'sponsor,selfpromo');
  if (settings.rateLimit > 0) args.push('--limit-rate', `${settings.rateLimit}K`);

  if (opts.turbo !== false) {
    args.push('--downloader', 'aria2c');
    args.push(
      '--downloader-args',
      `aria2c:-x${connections} -s${connections} -k1M --min-split-size=1M --file-allocation=none ` +
        '--allow-overwrite=true --auto-file-renaming=false --summary-interval=0 ' +
        '--console-log-level=warn --connect-timeout=15 --max-tries=5 --retry-wait=2',
    );
    args.push('--concurrent-fragments', '4');
  }

  // Cookies for sites that demand a login ("Sign in to confirm you're not a bot").
  // Job-level cookies win; otherwise the shared jar saved in Settings is used.
  const jar = (typeof opts.cookies === 'string' && opts.cookies.trim()) || settings.cookies || '';
  if (jar.trim()) {
    const cookieFile = path.join(WORK, 'cookies.txt');
    try {
      writeFileSync(cookieFile, jar, { mode: 0o600 });
      args.push('--cookies', cookieFile);
      log(`using cookies (${jar.length} bytes)`);
    } catch (error) {
      log(`could not write cookies: ${error.message}`);
    }
  }

  // Escape hatch: extra yt-dlp flags stored on the job (e.g. player_client, po_token).
  if (Array.isArray(opts.extraArgs)) {
    const extra = opts.extraArgs.filter((value) => typeof value === 'string' && value.length < 500);
    if (extra.length) args.push(...extra);
  }

  args.push('--', job.url);
  return args;
}

/* ------------------------------------------------------------------ aria2c */

function aria2Args(job, outDir, settings, kind) {
  const connections = Math.max(1, Math.min(32, Number(settings.connections) || 16));
  const args = [
    '--dir',
    outDir,
    `-x${connections}`,
    `-s${connections}`,
    '-k1M',
    '--min-split-size=1M',
    '--file-allocation=none',
    '--summary-interval=0',
    '--console-log-level=warn',
    '--allow-overwrite=true',
    '--auto-file-renaming=false',
    '--connect-timeout=15',
    '--max-tries=5',
    '--retry-wait=2',
  ];

  if (settings.rateLimit > 0) args.push(`--max-download-limit=${settings.rateLimit}K`);

  if (kind === 'torrent') {
    args.push('--seed-time=0', '--bt-save-metadata=false', '--follow-torrent=mem');
  } else {
    const guessed = decodeURIComponent(String(job.url).split('/').pop() || '').split('?')[0];
    if (guessed && guessed.length < 120) args.push('--out', slugify(guessed));
  }

  args.push(job.url);
  return args;
}

const ARIA_PROGRESS = /\[#\w+\s+([\d.]+)([KMGi]*B?)\/([\d.]+)([KMGi]*B?)\((\d+)%\)(?:.*?DL:([\d.]+)([KMGi]*B?))?/;

function runProcess(bin, args, { onLine, cwd }) {
  return new Promise((resolve) => {
    const proc = spawn(bin, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    child = proc;

    const handle = (chunk) => {
      for (const line of String(chunk).split(/\r?\n|\r/)) {
        if (line.trim()) onLine(line.trim());
      }
    };

    proc.stdout.on('data', handle);
    proc.stderr.on('data', handle);

    proc.on('error', (error) => resolve({ code: -1, error: error.message }));
    proc.on('close', (code) => {
      child = null;
      resolve({ code, canceled: cancelRequested });
    });
  });
}

/* --------------------------------------------------------------------- main */

/** Atomically take the oldest queued job (used by the scheduled workflow). */
async function claimNext() {
  const queued = await rest('vytron_jobs?select=id&status=eq.queued&order=created_at.asc&limit=1');
  if (!queued?.length) return null;

  const id = queued[0].id;
  const claimed = await rest(`vytron_jobs?id=eq.${id}&status=eq.queued&select=id`, {
    method: 'PATCH',
    headers: { prefer: 'return=representation' },
    body: {
      status: 'downloading',
      stage: 'claimed by runner',
      started_at: new Date().toISOString(),
      runner: RUN_URL,
    },
  });
  return claimed?.length ? id : null;
}

async function main() {
  await bootstrapCredentials();

  if (!JOB_ID) {
    JOB_ID = await claimNext();
    if (!JOB_ID) {
      console.log('runner: queue empty');
      return;
    }
    console.log(`runner: claimed ${JOB_ID}`);
  }

  const job = await getJob();
  if (!job) throw new Error(`job ${JOB_ID} not found`);
  if (job.status === 'canceled') {
    log('job was cancelled before it started');
    return;
  }

  logLines = Array.isArray(job.log_tail) ? job.log_tail.slice(-MAX_LOG) : [];
  await patch(
    {
      status: 'downloading',
      stage: 'starting runner',
      started_at: new Date().toISOString(),
      error: null,
      runner: RUN_URL,
      progress: { percent: 0 },
    },
    { force: true },
  );

  const settings = await loadSettings();
  await mkdir(WORK, { recursive: true });

  const kind = job.kind === 'auto' || !job.kind ? guessKind(job.url) : job.kind;
  const watcher = watchCancellation();

  let result;
  try {
    result = kind === 'media' ? await runMedia(job, settings, kind) : await runAria(job, settings, kind);
  } finally {
    clearInterval(watcher);
  }

  if (cancelRequested) {
    log('stopped: cancelled');
    await patch({ status: 'canceled', stage: 'canceled', finished_at: new Date().toISOString(), log_tail: logLines });
    return;
  }

  if (result.code !== 0) {
    const detail = failureDetail();
    const message =
      result.error ||
      (detail ? `exit ${result.code}: ${detail}` : `downloader exited with code ${result.code}`);
    log(`failed: ${message}`);
    await patch({
      status: 'error',
      stage: 'failed',
      error: message.slice(0, 500),
      log_tail: [...new Set([...logLines, ...rawTail.slice(-6)])].slice(-MAX_LOG),
      finished_at: new Date().toISOString(),
    });
    process.exitCode = 1;
    return;
  }

  const file = result.file || (await largestFile(WORK));
  if (!file) throw new Error('the downloader finished but produced no file');

  await patch({ stage: 'uploading to storage', progress: { percent: 99 }, log_tail: logLines }, { force: true });

  const objectPath = `${job.id}/${slugify(file.name)}`;
  await upload(file.path, objectPath);

  await rest('vytron_files?on_conflict=path', {
    method: 'POST',
    headers: { prefer: 'resolution=merge-duplicates,return=minimal' },
    body: [{ job_id: job.id, name: file.name, path: objectPath, size: file.size, modified: new Date().toISOString() }],
  });

  log(`uploaded ${file.name} (${file.size} bytes)`);
  await patch(
    {
      status: 'complete',
      stage: 'complete',
      file: { name: file.name, size: file.size, path: objectPath },
      storage_path: objectPath,
      progress: { percent: 100, downloaded: file.size, total: file.size },
      log_tail: logLines,
      finished_at: new Date().toISOString(),
    },
    { force: true },
  );

  console.log('runner: done');
}

async function loadSettings() {
  try {
    const rows = await rest('vytron_settings?select=*&id=eq.1&limit=1');
    const row = rows?.[0] || {};
    return {
      concurrency: Number(row.concurrency) || 2,
      connections: Number(row.connections) || 16,
      rateLimit: Number(row.rate_limit) || 0,
      cookies: typeof row.cookies === 'string' ? row.cookies : '',
    };
  } catch {
    return { concurrency: 2, connections: 16, rateLimit: 0 };
  }
}

function guessKind(url = '') {
  const lower = String(url).toLowerCase();
  if (lower.startsWith('magnet:') || lower.includes('.torrent')) return 'torrent';
  return 'media';
}

async function runMedia(job, settings, kind) {
  const outDir = path.join(WORK, 'media');
  await mkdir(outDir, { recursive: true });

  let finalFile = null;
  const args = ytdlpArgs(job, outDir, settings);
  log(`yt-dlp ${args.slice(0, 12).join(' ')}…`);

  const runWith = (argsToRun) =>
    runProcess('yt-dlp', argsToRun, {
      cwd: outDir,
      onLine: (line) => handleLine(line),
    });

  function handleLine(line) {
      if (line.startsWith('VYTMETA|')) {
        const [, title, duration, uploader, extractor, thumbnail] = line.split('|');
        patch({
          title: title || null,
          duration: Number(duration) || null,
          extractor: extractor || null,
          thumbnail: thumbnail || null,
          stage: 'downloading',
        }).catch(() => {});
        return;
      }
      if (line.startsWith('VYTPRG|')) {
        const [, downloaded, total, totalEstimate, speed, eta] = line.split('|');
        const size = Number(total) || Number(totalEstimate) || 0;
        const done = Number(downloaded) || 0;
        progress({
          status: 'downloading',
          stage: 'downloading',
          progress: {
            percent: size ? Math.min(99, (done / size) * 100) : 0,
            downloaded: done,
            total: size,
            speed: Number(speed) || 0,
            eta: Number(eta) || 0,
          },
        });
        return;
      }
      if (line.startsWith('VYTFILE|')) {
        finalFile = line.slice('VYTFILE|'.length);
        return;
      }
      remember(line);
      if (/^\[(download|Merger|ExtractAudio|Metadata|EmbedThumbnail)/.test(line) || /error/i.test(line)) {
        log(line);
      }
  }

  let result = await runWith(args);

  // `pip install --user` puts the entry point outside PATH on some images.
  if (result.error && /ENOENT/.test(result.error)) {
    log('yt-dlp not on PATH — falling back to `python3 -m yt_dlp`');
    const pythonRun = (argsToRun) =>
      runProcess('python3', ['-m', 'yt_dlp', ...argsToRun], {
        cwd: outDir,
        onLine: (line) => handleLine(line),
      });
    result = await pythonRun(args);
    if (result.code !== 0 && isBotCheck()) {
      result = await retryPlayerClients(pythonRun, args, outDir);
    }
    if (result.code !== 0) return result;
    const file = finalFile ? await describe(finalFile) : await largestFile(outDir);
    return { ...result, file };
  }

  // YouTube answers datacenter IPs with "Sign in to confirm you're not a bot".
  // Try the alternate player clients before giving up.
  if (result.code !== 0 && isBotCheck()) {
    result = await retryPlayerClients(runWith, args, outDir);
  }

  if (result.code !== 0) return result;

  const file = finalFile ? await describe(finalFile) : await largestFile(outDir);
  return { ...result, file };
}

/** Alternate YouTube player clients, tried when Google wants a bot check. */
const BOT_CLIENTS = ['android', 'ios', 'tv', 'web_safari', 'mweb'];

function isBotCheck() {
  return /Sign in to confirm|not a bot|cookies for the authentication|HTTP Error 429/i.test(rawTail.join('\n'));
}

/** Insert flags before the trailing `-- <url>` pair. */
function withFlags(args, flags) {
  const separator = args.lastIndexOf('--');
  if (separator === -1) return [...args, ...flags];
  return [...args.slice(0, separator), ...flags, ...args.slice(separator)];
}

async function retryPlayerClients(run, baseArgs, outDir) {
  let result = { code: 1 };
  for (const client of BOT_CLIENTS) {
    log(`retrying with youtube player_client=${client}`);
    await patch({ stage: `retrying (${client} client)`, log_tail: logLines }).catch(() => {});
    rawTail = [];
    if (outDir) await clearDir(outDir);
    result = await run(withFlags(baseArgs, ['--extractor-args', `youtube:player_client=${client}`]));
    if (result.code === 0) return result;
    if (!isBotCheck()) return result;
  }
  return result;
}

async function clearDir(dir) {
  try {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) await clearDir(target);
      else await unlink(target).catch(() => {});
    }
  } catch {
    /* nothing to clear */
  }
}

async function runAria(job, settings, kind) {
  const outDir = path.join(WORK, 'aria');
  await mkdir(outDir, { recursive: true });

  const args = aria2Args(job, outDir, settings, kind);
  log(`aria2c ${args.join(' ').slice(0, 200)}`);
  await patch({ stage: kind === 'torrent' ? 'connecting to peers' : 'downloading', log_tail: logLines }, { force: true });

  let lastPercent = 0;
  const result = await runProcess('aria2c', args, {
    cwd: outDir,
    onLine: (line) => {
      const match = ARIA_PROGRESS.exec(line);
      if (match) {
        const [, doneValue, doneUnit, totalValue, totalUnit, percent, speedValue, speedUnit] = match;
        lastPercent = Number(percent) || lastPercent;
        progress({
          status: 'downloading',
          stage: kind === 'torrent' ? 'downloading torrent' : 'downloading',
          progress: {
            percent: Number(percent) || 0,
            downloaded: parseSize(doneValue, doneUnit),
            total: parseSize(totalValue, totalUnit),
            speed: parseSize(speedValue, speedUnit),
          },
        });
        return;
      }
      remember(line);
      if (/error|failed|warning/i.test(line)) log(line);
    },
  });

  if (result.code !== 0) {
    const hint =
      kind === 'torrent'
        ? 'Torrent failed — the runner has no inbound ports, so magnet links need public peers/DHT.'
        : null;
    return { ...result, error: hint };
  }

  const file = await largestFile(outDir);
  return { ...result, file };
}

async function describe(filePath) {
  const info = await stat(filePath);
  return { path: filePath, size: info.size, name: path.basename(filePath) };
}

main().catch(async (error) => {
  console.error('runner failed:', error);
  await patch(
    {
      status: 'error',
      stage: 'failed',
      error: String(error.message || error).slice(0, 500),
      log_tail: [...logLines, String(error.message || error).slice(0, 300)].slice(-MAX_LOG),
      finished_at: new Date().toISOString(),
    },
    { force: true },
  ).catch(() => {});
  process.exitCode = 1;
});
