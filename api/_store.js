/**
 * Supabase store — the backend for the **actions** engine mode.
 *
 * In this mode there is no long-running engine at all: the Vercel dashboard
 * writes a row into `vytron_jobs`, a GitHub Actions runner picks it up, downloads
 * with yt-dlp / aria2c (both free on GitHub-hosted runners) and uploads the
 * finished file into the `vytron` storage bucket.
 *
 *   SUPABASE_URL          https://<ref>.supabase.co
 *   SUPABASE_SERVICE_KEY  service_role key (never exposed to the browser)
 *   GITHUB_TOKEN          optional — fine-grained PAT with Actions: write.
 *                         Without it jobs wait for the scheduled workflow.
 */

const RAW_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const RAW_KEY = (
  process.env.SUPABASE_SERVICE_KEY ||
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_KEY ||
  ''
).trim();

export const SUPABASE = RAW_URL;
export const KEY = RAW_KEY;
export const BUCKET = (process.env.VYTRON_BUCKET || 'vytron').trim();
export const actionsConfigured = Boolean(SUPABASE && KEY);

export class StoreError extends Error {
  constructor(message, status = 500) {
    super(message);
    this.name = 'StoreError';
    this.status = status;
  }
}

const REPO = (process.env.VYTRON_REPO || 'w2bsea1-creator/vytron').trim();
const WORKFLOW = (process.env.VYTRON_WORKFLOW || 'vytron-engine.yml').trim();
const REF = (process.env.VYTRON_REF || 'main').trim();
const GH_TOKEN = (process.env.GITHUB_TOKEN || '').trim();

function authHeaders(extra = {}) {
  return {
    apikey: KEY,
    authorization: `Bearer ${KEY}`,
    'content-type': 'application/json',
    ...extra,
  };
}

/** Minimal PostgREST client. Throws StoreError with a readable message. */
export async function rest(pathname, { method = 'GET', body, headers } = {}) {
  if (!actionsConfigured) throw new StoreError('Supabase is not configured', 503);

  const res = await fetch(`${SUPABASE}/rest/v1/${pathname}`, {
    method,
    headers: authHeaders(headers),
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }

  if (!res.ok) {
    const detail = typeof data === 'object' && data ? data.message || data.details || data.hint : data;
    throw new StoreError(detail || `Supabase error (${res.status})`, res.status);
  }
  return data;
}

/* ------------------------------------------------------------------ helpers */

const MEDIA_HINTS = [
  'youtube.com', 'youtu.be', 'vimeo.com', 'tiktok.com', 'instagram.com', 'facebook.com',
  'fb.watch', 'twitter.com', 'x.com', 'soundcloud.com', 'twitch.tv', 'dailymotion.com',
  'bilibili.com', 'reddit.com', 'redditmedia', 'streamable.com', 'podcast', 'spotify.com',
  'rumble.com', 'odysee.com', 'bitchute.com', 'ok.ru', 'vk.com', 'naver.com',
];

export function guessKind(url = '') {
  const lower = String(url).toLowerCase();
  if (lower.startsWith('magnet:') || lower.endsWith('.torrent') || lower.includes('.torrent?')) return 'torrent';
  if (MEDIA_HINTS.some((host) => lower.includes(host))) return 'media';
  return 'direct';
}

/** Database row -> the shape public/app.js already renders. */
export function jobToUi(row) {
  if (!row) return null;
  const options = row.options || {};
  return {
    id: row.id,
    url: row.url,
    kind: row.kind === 'auto' ? guessKind(row.url) : row.kind,
    title: row.title || null,
    extractor: row.extractor || null,
    duration: row.duration || null,
    thumbnail: row.thumbnail || null,
    status: row.status,
    stage: row.stage || null,
    progress: row.progress || {},
    options,
    file: row.file || null,
    error: row.error || null,
    logTail: row.log_tail || [],
    runUrl: row.runner || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function fileToUi(row) {
  const name = row.name || 'file';
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase().slice(0, 5) : 'bin';
  return {
    name,
    relPath: row.path,
    size: Number(row.size) || 0,
    ext,
    modified: row.modified || row.created_at,
  };
}

/* --------------------------------------------------------------------- jobs */

const JOB_COLUMNS =
  'id,created_at,updated_at,url,kind,status,stage,title,extractor,duration,thumbnail,options,progress,error,log_tail,file,storage_path,runner,started_at,finished_at';

export async function listJobs({ limit = 60 } = {}) {
  const rows = await rest(`vytron_jobs?select=${JOB_COLUMNS}&order=created_at.desc&limit=${Number(limit) || 60}`);
  return (rows || []).map(jobToUi);
}

export async function getJobRow(id) {
  const rows = await rest(`vytron_jobs?select=${JOB_COLUMNS}&id=eq.${encodeURIComponent(id)}&limit=1`);
  return rows?.[0] || null;
}

export async function updateJob(id, patch) {
  const rows = await rest(`vytron_jobs?id=eq.${encodeURIComponent(id)}&select=${JOB_COLUMNS}`, {
    method: 'PATCH',
    body: patch,
    headers: { prefer: 'return=representation' },
  });
  return Array.isArray(rows) ? rows[0] : null;
}

export async function deleteJob(id) {
  await rest(`vytron_jobs?id=eq.${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function createJobs(urls, options = {}) {
  const now = new Date().toISOString();
  const rows = urls.map((url) => ({
    url,
    kind: options.kind || 'auto',
    status: 'queued',
    options: {
      mode: options.mode || 'video',
      quality: options.quality || 'best',
      audioFormat: options.audioFormat || 'mp3',
      container: options.container || 'auto',
      playlist: Boolean(options.playlist),
      turbo: options.turbo !== false,
      embedThumbnail: Boolean(options.embedThumbnail),
      embedMetadata: options.embedMetadata !== false,
      embedSubs: Boolean(options.embedSubs),
      sponsorblock: Boolean(options.sponsorblock),
    },
    progress: { percent: 0 },
    created_at: now,
    updated_at: now,
  }));

  const created = await rest('vytron_jobs?select=*', {
    method: 'POST',
    body: rows,
    headers: { prefer: 'return=representation' },
  });
  return (created || []).map(jobToUi);
}

/** Ask GitHub to start the runner. Falls back to the scheduled workflow. */
export async function dispatchJob(jobId) {
  if (!GH_TOKEN) return { ok: false, reason: 'no_token', mode: 'scheduled' };

  try {
    const res = await fetch(
      `https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${GH_TOKEN}`,
          accept: 'application/vnd.github+json',
          'content-type': 'application/json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'vytron-dashboard',
        },
        body: JSON.stringify({ ref: REF, inputs: { job_id: String(jobId) } }),
      },
    );
    if (res.ok) return { ok: true, mode: 'dispatch' };
    return { ok: false, reason: `github_${res.status}`, detail: (await res.text()).slice(0, 300), mode: 'scheduled' };
  } catch (error) {
    return { ok: false, reason: 'github_unreachable', detail: error.message, mode: 'scheduled' };
  }
}

/* -------------------------------------------------------------------- files */

export async function listFiles() {
  const rows = await rest('vytron_files?select=*&order=modified.desc&limit=500');
  const files = (rows || []).map(fileToUi);
  return {
    files,
    dir: `${BUCKET} (Supabase storage)`,
    total: files.reduce((sum, file) => sum + file.size, 0),
  };
}

export async function deleteFile(objectPath) {
  const encoded = encodeObjectPath(objectPath);
  const res = await fetch(`${SUPABASE}/storage/v1/object/${BUCKET}/${encoded}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  if (!res.ok && res.status !== 404) {
    throw new StoreError(`Could not delete object (${res.status})`, res.status);
  }
  await rest(`vytron_files?path=eq.${encodeURIComponent(objectPath)}`, { method: 'DELETE' });
}

function encodeObjectPath(objectPath) {
  return String(objectPath)
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
}

/** Time-limited signed URL — the browser downloads straight from Supabase. */
export async function signedFileUrl(objectPath, { expires = 3600, download = null } = {}) {
  const encoded = encodeObjectPath(objectPath);
  const res = await fetch(`${SUPABASE}/storage/v1/object/sign/${BUCKET}/${encoded}`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ expiresIn: expires }),
  });
  const text = await res.text();
  if (!res.ok) throw new StoreError(`Could not sign ${objectPath} (${res.status}): ${text.slice(0, 200)}`, res.status);

  const data = JSON.parse(text || '{}');
  const relative = data.signedURL || data.signedUrl || data.url;
  if (!relative) throw new StoreError('Storage did not return a signed URL', 502);

  const url = new URL(relative.startsWith('http') ? relative : `${SUPABASE}/storage/v1${relative}`);
  if (download) url.searchParams.set('download', download);
  return url.toString();
}

/* ----------------------------------------------------------------- settings */

export async function getSettings() {
  const rows = await rest('vytron_settings?select=*&id=eq.1&limit=1');
  const row = rows?.[0] || {};
  const cookies = typeof row.cookies === 'string' ? row.cookies : '';
  return {
    concurrency: Number(row.concurrency) || 2,
    connections: Number(row.connections) || 16,
    rateLimit: Number(row.rate_limit) || 0,
    // Never send the cookie jar itself to the browser — only its presence.
    hasCookies: cookies.trim().length > 0,
    cookiesLength: cookies.length,
    cookiesUpdatedAt: row.cookies_updated_at || null,
  };
}

export async function saveSettings(patch = {}) {
  const update = {};
  if (patch.concurrency !== undefined) update.concurrency = clamp(Number(patch.concurrency), 1, 8, 2);
  if (patch.connections !== undefined) update.connections = clamp(Number(patch.connections), 1, 32, 16);
  if (patch.rateLimit !== undefined) update.rate_limit = Math.max(0, Number(patch.rateLimit) || 0);
  if (patch.cookies !== undefined) {
    const jar = String(patch.cookies || '').trim();
    if (jar.length > 400_000) throw new StoreError('cookies.txt is too large (max 400 KB)', 413);
    if (jar && !/^(#\s*Netscape HTTP Cookie File|#HttpOnly_|\.|[a-z0-9-]+\.[a-z]{2,}\s)/im.test(jar)) {
      throw new StoreError('that does not look like a Netscape cookies.txt export', 400);
    }
    update.cookies = jar || null;
    update.cookies_updated_at = jar ? new Date().toISOString() : null;
  }
  if (Object.keys(update).length) {
    update.updated_at = new Date().toISOString();
    await rest('vytron_settings?id=eq.1', { method: 'PATCH', body: update });
  }
  return getSettings();
}

function clamp(value, min, max, fallback) {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/* ------------------------------------------------------------------- status */

export async function stats() {
  const [jobs, files, settings] = await Promise.all([
    rest(`vytron_jobs?select=status,progress&limit=200`),
    rest('vytron_files?select=size&limit=500'),
    getSettings(),
  ]);

  const counts = { queued: 0, downloading: 0, complete: 0, error: 0, canceled: 0 };
  for (const job of jobs || []) {
    if (counts[job.status] !== undefined) counts[job.status] += 1;
  }

  const bytes = (files || []).reduce((sum, row) => sum + (Number(row.size) || 0), 0);

  return {
    counts,
    settings,
    downloads: {
      dir: `${BUCKET} (Supabase storage)`,
      files: (files || []).length,
      bytes,
    },
  };
}
