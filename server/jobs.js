/**
 * Job engine: queueing, process supervision and progress accounting.
 *
 * Two engines are orchestrated behind one job model:
 *   media   -> yt-dlp (1750+ extractors, optional aria2c as external downloader)
 *   direct  -> aria2c (multi-connection HTTP/HTTPS/FTP)
 *   torrent -> aria2c (magnet links and .torrent URLs)
 */
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const VIDEO_QUALITIES = ['best', '2160', '1440', '1080', '720', '480', '360'];
const AUDIO_FORMATS = ['mp3', 'm4a', 'opus', 'flac', 'wav', 'best'];
const CONTAINERS = ['auto', 'mp4', 'mkv', 'webm'];
const MEDIA_EXT = new Set([
  '.mp4', '.mkv', '.webm', '.mov', '.avi', '.flv', '.ts', '.m4v', '.mp3', '.m4a', '.opus', '.flac', '.wav',
]);

const BULK_FILE_EXT =
  /\.(zip|rar|7z|tar|gz|bz2|xz|zst|iso|img|dmg|exe|msi|apk|ipa|deb|rpm|appimage|pdf|epub|mobi|docx?|xlsx?|pptx?|csv|json|xml|srt|vtt|bin|img|pkg|jar|mp3|m4a|flac|wav|opus|ogg|mkv|mp4|webm|avi|mov|ts)$/i;

export function classifyUrl(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (/^magnet:/i.test(url)) return { kind: 'torrent', protocol: 'magnet' };
  if (/\.torrent(\?|#|$)/i.test(url)) return { kind: 'torrent', protocol: 'http' };
  if (/^(https?|ftp):\/\//i.test(url)) {
    // Straight files (archives, media, documents) belong to aria2c — the
    // generic yt-dlp extractor would only get in the way.
    try {
      const pathname = new URL(url).pathname;
      if (BULK_FILE_EXT.test(pathname)) return { kind: 'direct', protocol: 'http' };
    } catch {
      /* fall through */
    }
    return { kind: 'auto', protocol: 'http' };
  }
  return { kind: 'unknown', protocol: 'unknown' };
}

export function sanitizeFilename(name, fallback = 'download') {
  const cleaned = String(name || '')
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 150);
  return cleaned || fallback;
}

function basenameFromUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const last = decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() || '');
    return sanitizeFilename(last || url.hostname, 'download');
  } catch {
    return 'download';
  }
}

function parseNum(value) {
  if (value === undefined || value === null) return 0;
  const n = Number(String(value).replace(/[^\d.]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

function nowIso() {
  return new Date().toISOString();
}

export class JobManager extends EventEmitter {
  constructor({ tools, aria2, paths, settings, log = () => {} }) {
    super();
    this.tools = tools;
    this.aria2 = aria2;
    this.paths = paths;
    this.settings = { ...settings };
    this.log = log;

    this.jobs = new Map(); // id -> job
    this.gidToJob = new Map(); // aria2 gid -> job id
    this.children = new Map(); // job id -> ChildProcess
    this.pollTimer = null;
    this.saveTimer = null;
    this.dirty = false;
  }

  /* ------------------------------------------------------------------ state */

  async load() {
    try {
      const raw = JSON.parse(await readFile(this.paths.stateFile, 'utf8'));
      if (raw?.settings) this.settings = { ...this.settings, ...raw.settings };
      for (const saved of raw?.jobs || []) {
        if (!saved?.id) continue;
        const job = {
          ...saved,
          logs: Array.isArray(saved.logs) ? saved.logs.slice(-40) : [],
        };
        if (['downloading', 'queued', 'paused', 'starting'].includes(job.status)) {
          job.status = 'error';
          job.error = 'Interrupted by a server restart — press retry to resume.';
          job.finishedAt = job.finishedAt || nowIso();
        }
        this.jobs.set(job.id, job);
      }
      this.log('state  ', `restored ${this.jobs.size} job(s)`);
    } catch {
      /* first run */
    }
    this.emitChange();
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(async () => {
      this.saveTimer = null;
      const payload = {
        settings: this.settings,
        jobs: [...this.jobs.values()].slice(-200),
      };
      try {
        await writeFile(this.paths.stateFile, JSON.stringify(payload, null, 1), 'utf8');
      } catch (error) {
        this.log('state  ', `save failed: ${error.message}`);
      }
    }, 800);
    this.saveTimer.unref?.();
  }

  emitChange() {
    this.dirty = true;
    this.emit('change');
    this.scheduleSave();
  }

  /** Public snapshot for the API/UI. */
  snapshot() {
    const jobs = [...this.jobs.values()].map((job) => this.publicJob(job));
    jobs.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    return jobs;
  }

  publicJob(job) {
    const { logs, ...rest } = job;
    return { ...rest, logTail: (logs || []).slice(-8) };
  }

  get activeCount() {
    return [...this.jobs.values()].filter((job) => job.status === 'downloading').length;
  }

  /* --------------------------------------------------------------- commands */

  create(input) {
    const urls = (Array.isArray(input.urls) ? input.urls : [input.url])
      .flatMap((value) => String(value || '').split(/[\n\r]+/))
      .map((value) => value.trim())
      .filter(Boolean);

    if (!urls.length) throw new Error('No URL supplied');
    if (urls.length > 50) throw new Error('Too many URLs in one go (max 50)');

    const created = [];
    for (const url of urls) {
      const classified = classifyUrl(url);
      if (classified.kind === 'unknown') {
        throw new Error(`Unsupported link: ${url.slice(0, 120)}`);
      }
      const requested = input.kind && input.kind !== 'auto' ? input.kind : classified.kind;
      const kind = requested === 'auto' ? 'media' : requested;

      const job = {
        id: randomUUID().slice(0, 8),
        url,
        kind,
        status: 'queued',
        stage: 'Waiting in queue',
        createdAt: nowIso(),
        startedAt: null,
        finishedAt: null,
        title: null,
        thumbnail: null,
        uploader: null,
        duration: null,
        extractor: null,
        error: null,
        options: {
          mode: input.mode === 'audio' ? 'audio' : 'video',
          quality: VIDEO_QUALITIES.includes(input.quality) ? input.quality : 'best',
          audioFormat: AUDIO_FORMATS.includes(input.audioFormat) ? input.audioFormat : 'mp3',
          container: CONTAINERS.includes(input.container) ? input.container : 'auto',
          playlist: Boolean(input.playlist),
          turbo: input.turbo !== false,
          embedThumbnail: Boolean(input.embedThumbnail),
          embedSubs: Boolean(input.embedSubs),
          embedMetadata: input.embedMetadata !== false,
          sponsorblock: Boolean(input.sponsorblock),
          filename: input.filename ? sanitizeFilename(input.filename) : null,
        },
        progress: { percent: 0, downloaded: 0, total: 0, speed: 0, eta: 0, connections: 0, peers: 0 },
        file: null,
        logs: [],
        attempts: 0,
      };

      this.jobs.set(job.id, job);
      created.push(job.id);
    }

    this.emitChange();
    queueMicrotask(() => this.pump());
    return created;
  }

  get(id) {
    return this.jobs.get(id);
  }

  pushLog(job, line) {
    if (!line) return;
    const text = String(line).replace(/\s+$/, '');
    if (!text) return;
    job.logs.push(text.slice(0, 500));
    if (job.logs.length > 60) job.logs.splice(0, job.logs.length - 60);
  }

  async pump() {
    const running = [...this.jobs.values()].filter((job) => job.status === 'downloading').length;
    const limit = Math.max(1, Number(this.settings.concurrency) || 2);
    if (running >= limit) return;

    const next = [...this.jobs.values()]
      .filter((job) => job.status === 'queued')
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));

    for (const job of next) {
      if ([...this.jobs.values()].filter((j) => j.status === 'downloading').length >= limit) break;
      this.start(job).catch((error) => this.fail(job, error.message));
    }
  }

  async start(job) {
    job.status = 'downloading';
    job.stage = job.kind === 'media' ? 'Connecting to site…' : 'Requesting…';
    job.startedAt = job.startedAt || nowIso();
    job.finishedAt = null;
    job.error = null;
    job.attempts += 1;
    job.progress = { percent: 0, downloaded: 0, total: 0, speed: 0, eta: 0, connections: 0, peers: 0 };
    this.emitChange();

    if (job.kind === 'media') return this.startMedia(job);
    return this.startAria(job);
  }

  /* ------------------------------------------------------------- yt-dlp run */

  buildYtdlpArgs(job) {
    const { opts = job.options } = job;
    const args = [
      '--no-colors',
      '--newline',
      '--progress',
      '--no-simulate',
      '--no-warnings',
      '--progress-template',
      'download:VYTPRG|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s|%(progress.fragment_index)s|%(progress.fragment_count)s',
      '--print',
      'before_dl:VYTMETA|%(title)s|%(duration)s|%(uploader)s|%(extractor_key)s|%(thumbnail)s',
      '--print',
      'after_move:VYTFILE|%(filepath)s',
      '--paths',
      this.paths.downloads,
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
    ];

    if (this.tools.ffmpeg) args.push('--ffmpeg-location', this.tools.ffmpeg);

    if (opts.playlist) args.push('--yes-playlist');
    else args.push('--no-playlist');

    if (opts.mode === 'audio') {
      args.push('-f', 'ba/b');
      args.push('--extract-audio');
      if (opts.audioFormat !== 'best') args.push('--audio-format', opts.audioFormat);
      args.push('--audio-quality', '0');
    } else {
      const q = opts.quality;
      if (q === 'best') args.push('-f', 'bv*+ba/b');
      else args.push('-f', `bv*[height<=${q}]+ba/b[height<=${q}]/bv*+ba/b`);

      if (opts.container === 'mp4') {
        args.push('--merge-output-format', 'mp4');
        if (ffmpegAvailable(this.tools)) args.push('--remux-video', 'mp4');
      } else if (opts.container === 'mkv' || opts.container === 'webm') {
        args.push('--merge-output-format', opts.container);
      }
    }

    if (opts.embedThumbnail) args.push('--embed-thumbnail');
    if (opts.embedMetadata) args.push('--embed-metadata');
    if (opts.embedSubs) args.push('--write-subs', '--write-auto-subs', '--sub-langs', 'en.*,en', '--embed-subs');
    if (opts.sponsorblock) args.push('--sponsorblock-remove', 'sponsor,selfpromo');

    const cap = Number(this.settings.rateLimit) || 0;
    if (cap > 0) args.push('--limit-rate', `${cap}K`);

    if (opts.turbo && this.tools.aria2c) {
      const conn = Math.max(1, Math.min(32, Number(this.settings.connections) || 16));
      args.push('--downloader', `aria2c:${this.tools.aria2c}`);
      args.push(
        '--downloader-args',
        `aria2c:-x${conn} -s${conn} -k1M --min-split-size=1M --file-allocation=none ` +
          '--allow-overwrite=true --auto-file-renaming=false --summary-interval=0 ' +
          '--console-log-level=warn --connect-timeout=15 --max-tries=5 --retry-wait=2',
      );
      args.push('--concurrent-fragments', '4');
    }

    // `--` keeps a URL that starts with a dash from being read as a flag.
    args.push('--', job.url);
    return args;
  }

  async startMedia(job) {
    const args = this.buildYtdlpArgs(job);
    this.pushLog(job, `yt-dlp ${args.filter((a) => !a.startsWith('%')).join(' ').slice(0, 300)}`);
    job.stage = 'Fetching media info…';
    this.emitChange();

    const child = spawn(this.tools.ytdlp, args, {
      cwd: this.paths.downloads,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.children.set(job.id, child);

    let stdoutBuffer = '';
    let lastEmit = 0;
    const touch = () => {
      const t = Date.now();
      if (t - lastEmit > 400) {
        lastEmit = t;
        this.emitChange();
      }
    };

    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk.toString();
      const lines = stdoutBuffer.split('\n');
      stdoutBuffer = lines.pop() ?? '';
      for (const line of lines) this.handleYtdlpLine(job, line, touch);
    });

    child.stderr.on('data', (chunk) => {
      for (const line of chunk.toString().split('\n')) {
        const clean = line.trim();
        if (clean) this.pushLog(job, clean);
      }
      touch();
    });

    child.on('error', (error) => this.fail(job, `yt-dlp failed to start: ${error.message}`));

    child.on('close', async (code) => {
      this.children.delete(job.id);
      if (job.status === 'paused' || job.status === 'canceled') return;

      if (code === 0) {
        if (!job.file?.path) await this.discoverFile(job);
        if (job.file?.path) {
          try {
            const info = await stat(job.file.path);
            job.file.size = info.size;
            job.progress.total = info.size;
            job.progress.downloaded = info.size;
          } catch {
            /* keep whatever we parsed */
          }
        }
        if (job.file?.name) {
          job.progress.percent = 100;
          job.progress.speed = 0;
          job.progress.eta = 0;
          this.finish(job, 'complete', null, `Saved ${job.file.name}`);
        } else {
          this.finish(job, 'complete', null, 'Finished (file not located on disk)');
        }
      } else {
        const reason =
          [...job.logs].reverse().find((line) => /^ERROR/i.test(line))?.replace(/^ERROR:\s*/i, '') ||
          `yt-dlp exited with code ${code}`;
        this.fail(job, reason);
      }
      this.emitChange();
      this.pump();
    });
  }

  handleYtdlpLine(job, rawLine, touch) {
    const line = rawLine.trim();
    if (!line) return;

    if (line.startsWith('VYTPRG|')) {
      const [, downloaded, total, estimate, speed, eta] = line.split('|');
      const totalBytes = parseNum(total) || parseNum(estimate);
      const downloadedBytes = parseNum(downloaded);
      job.progress.downloaded = downloadedBytes;
      job.progress.total = totalBytes;
      job.progress.speed = parseNum(speed);
      job.progress.eta = parseNum(eta);
      job.progress.percent = totalBytes > 0 ? Math.min(99.9, (downloadedBytes / totalBytes) * 100) : 0;
      job.stage = totalBytes > 0 ? 'Downloading' : 'Downloading (size unknown)';
      touch();
      return;
    }

    if (line.startsWith('VYTMETA|')) {
      const [, title, duration, uploader, extractor, thumbnail] = line.split('|');
      if (title && title !== 'NA') job.title = title;
      if (duration && duration !== 'NA') job.duration = parseNum(duration);
      if (uploader && uploader !== 'NA') job.uploader = uploader;
      if (extractor && extractor !== 'NA') job.extractor = extractor;
      if (thumbnail && thumbnail !== 'NA') job.thumbnail = thumbnail;
      this.pushLog(job, `Matched ${job.extractor || 'generic'} — ${job.title || job.url}`);
      touch();
      return;
    }

    if (line.startsWith('VYTFILE|')) {
      const filePath = line.slice('VYTFILE|'.length).trim();
      if (filePath) {
        const name = path.basename(filePath);
        job.file = { path: filePath, name, size: job.progress.downloaded || 0 };
        this.pushLog(job, `Saved ${name}`);
      }
      return;
    }

    if (/^\[download\]\s+Destination:/.test(line)) {
      job.stage = 'Downloading';
      return;
    }
    if (/^\[(Merger|ExtractAudio|VideoRemuxer|Metadata|EmbedThumbnail|SponsorBlock)\]/.test(line)) {
      job.stage = line.replace(/^\[([^\]]+)\].*/, 'Post-processing: $1');
      touch();
      return;
    }
    if (/^\[(youtube|generic|info)\]/i.test(line)) {
      this.pushLog(job, line);
      return;
    }
    if (/^ERROR/i.test(line)) {
      this.pushLog(job, line);
    }
  }

  /** Fallback: newest media file written since the job started. */
  async discoverFile(job) {
    try {
      const entries = await readdir(this.paths.downloads, { withFileTypes: true });
      const startedAt = new Date(job.startedAt || job.createdAt).getTime();
      const candidates = [];
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (!MEDIA_EXT.has(ext)) continue;
        const info = await stat(path.join(this.paths.downloads, entry.name));
        if (info.mtimeMs >= startedAt - 5_000) {
          candidates.push({ name: entry.name, size: info.size, mtimeMs: info.mtimeMs });
        }
      }
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      if (candidates[0]) {
        job.file = {
          path: path.join(this.paths.downloads, candidates[0].name),
          name: candidates[0].name,
          size: candidates[0].size,
        };
      }
    } catch {
      /* ignore */
    }
  }

  /* ------------------------------------------------------------- aria2 runs */

  async startAria(job) {
    try {
      await this.aria2.start();
    } catch (error) {
      this.fail(job, `aria2c unavailable: ${error.message}`);
      return;
    }

    const conn = Math.max(1, Math.min(32, Number(this.settings.connections) || 16));
    const baseOptions = {
      dir: this.paths.downloads,
      continue: 'true',
      'max-connection-per-server': String(conn),
      split: String(conn),
      'min-split-size': '1M',
      'file-allocation': 'none',
      // Let aria2 pick sample.1.mp4 instead of failing when the name is taken.
      'auto-file-renaming': 'true',
      'allow-overwrite': 'false',
      'retry-wait': '3',
      'max-tries': '5',
      'connect-timeout': '15',
      'check-integrity': 'true',
    };

    try {
      if (job.kind === 'torrent') {
        job.stage = 'Fetching torrent metadata…';
        const torrentOptions = {
          ...baseOptions,
          'seed-time': '0',
          'bt-save-metadata': /^magnet:/i.test(job.url) ? 'true' : 'false',
          'follow-torrent': 'true',
          'bt-max-peers': '200',
        };
        if (/^magnet:/i.test(job.url)) {
          job.title = job.title || decodeURIComponent((job.url.match(/[?&]dn=([^&]+)/) || [])[1] || '') || 'Magnet link';
          const gid = await this.aria2.addUri([job.url], torrentOptions);
          this.trackGid(job, gid);
        } else {
          const res = await fetch(job.url, {
            headers: { 'user-agent': 'Mozilla/5.0 (compatible; Vytron/1.0)' },
          });
          if (!res.ok) throw new Error(`torrent download failed (HTTP ${res.status})`);
          const buffer = Buffer.from(await res.arrayBuffer());
          job.title = job.title || basenameFromUrl(job.url).replace(/\.torrent$/i, '');
          const gid = await this.aria2.addTorrent(buffer.toString('base64'), [], torrentOptions);
          this.trackGid(job, gid);
        }
      } else {
        job.stage = 'Connecting…';
        const options = { ...baseOptions };
        // Only pin the name when the user asked for one — otherwise let aria2 use
        // the server's filename (and auto-rename on collisions).
        if (job.options.filename) options.out = job.options.filename;
        job.title = job.title || job.options.filename || basenameFromUrl(job.url);
        const gid = await this.aria2.addUri([job.url], options);
        this.trackGid(job, gid);
      }
      job.status = 'downloading';
      this.startPolling();
      this.emitChange();
    } catch (error) {
      this.fail(job, error.message);
    }
  }

  trackGid(job, gid) {
    job.gid = gid;
    this.gidToJob.set(gid, job.id);
    this.pushLog(job, `aria2 gid ${gid}`);
  }

  startPolling() {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => this.poll(), 800);
    this.pollTimer.unref?.();
  }

  async poll() {
    const gids = [...this.gidToJob.keys()];
    if (!gids.length) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
      return;
    }

    let results;
    try {
      results = await this.aria2.tellMany(gids, [
        'gid',
        'status',
        'totalLength',
        'completedLength',
        'downloadSpeed',
        'connections',
        'numSeeders',
        'errorMessage',
        'files',
        'bittorrent',
      ]);
    } catch (error) {
      this.log('aria2c ', `poll failed: ${error.message}`);
      return;
    }

    let changed = false;
    for (const result of results) {
      const jobId = this.gidToJob.get(result.gid);
      const job = jobId ? this.jobs.get(jobId) : null;
      if (!job) continue;

      if (!result.status) {
        // The daemon forgot this gid (restart, evicted result…). Recover from disk.
        this.gidToJob.delete(result.gid);
        const expected = job.options?.filename;
        const guess = expected ? path.join(this.paths.downloads, expected) : null;
        let recovered = false;
        if (guess) {
          try {
            const info = await stat(guess);
            job.file = { path: guess, name: expected, size: info.size };
            job.progress.percent = 100;
            job.progress.downloaded = info.size;
            this.finish(job, 'complete', null, `Saved ${expected}`);
            recovered = true;
          } catch {
            /* not on disk */
          }
        }
        if (!recovered) this.fail(job, 'aria2 lost track of this download — retry to resume from the partial file.');
        changed = true;
        continue;
      }

      const s = result.status;
      const total = parseNum(s.totalLength);
      const done = parseNum(s.completedLength);
      const previousBytes = job.progress.downloaded || 0;
      job.progress.downloaded = done;
      job.progress.total = total;
      job.progress.speed = parseNum(s.downloadSpeed);
      job.progress.connections = parseNum(s.connections);
      job.progress.peers = parseNum(s.numSeeders);
      job.progress.percent = total > 0 ? Math.min(100, (done / total) * 100) : 0;
      job.progress.eta = job.progress.speed > 0 && total > done ? Math.round((total - done) / job.progress.speed) : 0;

      if (!job.title && s.files?.[0]?.path) {
        job.title = path.basename(s.files[0].path);
      }
      if (s.bittorrent?.info?.name) job.title = s.bittorrent.info.name;

      switch (s.status) {
        case 'active':
          job.status = 'downloading';
          job.stage = job.kind === 'torrent' && total === 0 ? 'Fetching torrent metadata…' : job.kind === 'torrent' ? 'Downloading (BitTorrent)' : 'Downloading';
          changed = true;
          break;
        case 'waiting':
          job.status = 'downloading';
          job.stage = 'Waiting for a slot…';
          changed = true;
          break;
        case 'paused':
          job.status = 'paused';
          job.stage = 'Paused';
          changed = true;
          break;
        case 'complete': {
          const alreadyThere = previousBytes === 0 && total > 0 && done >= total;
          const filePath = s.files?.[0]?.path || null;
          const fileName = job.options.filename || (filePath ? path.basename(filePath) : null);
          job.file = filePath ? { path: filePath, name: path.basename(filePath), size: done } : null;
          job.progress.percent = 100;
          job.progress.downloaded = done;
          job.progress.total = total || done;
          this.gidToJob.delete(result.gid);
          this.aria2.removeResult(result.gid).catch(() => {});
          this.finish(
            job,
            'complete',
            null,
            alreadyThere ? `${fileName || 'File'} was already on disk` : `Saved ${fileName || 'file'}`,
          );
          changed = true;
          break;
        }
        case 'error': {
          this.gidToJob.delete(result.gid);
          this.aria2.removeResult(result.gid).catch(() => {});
          this.fail(job, s.errorMessage || 'aria2 reported an error');
          changed = true;
          break;
        }
        case 'removed': {
          this.gidToJob.delete(result.gid);
          if (job.status !== 'canceled') this.fail(job, 'Download removed from aria2');
          changed = true;
          break;
        }
        default:
          break;
      }
    }

    if (changed) {
      this.emitChange();
      this.pump();
    } else {
      this.emit('progress');
    }
  }

  /* ---------------------------------------------------------------- control */

  finish(job, status, error, stage) {
    job.status = status;
    job.error = error;
    job.stage = stage || job.stage;
    job.finishedAt = nowIso();
    job.progress.speed = 0;
    job.progress.eta = 0;
    this.emitChange();
  }

  fail(job, message) {
    job.stage = 'Failed';
    this.pushLog(job, `ERROR ${message}`);
    this.finish(job, 'error', message, 'Failed');
  }

  async pause(id) {
    const job = this.jobs.get(id);
    if (!job) throw new Error('Job not found');

    if (job.kind === 'media') {
      const child = this.children.get(job.id);
      if (child) {
        job.status = 'paused';
        job.stage = 'Paused';
        child.kill('SIGTERM');
        this.children.delete(job.id);
      }
    } else if (job.gid) {
      await this.aria2.pause(job.gid);
      job.status = 'paused';
      job.stage = 'Paused';
    }
    job.progress.speed = 0;
    job.progress.eta = 0;
    this.emitChange();
    return this.publicJob(job);
  }

  async resume(id) {
    const job = this.jobs.get(id);
    if (!job) throw new Error('Job not found');

    if (job.status === 'paused' && job.gid && job.kind !== 'media') {
      try {
        await this.aria2.unpause(job.gid);
        job.status = 'downloading';
        job.stage = 'Resuming…';
        this.startPolling();
        this.emitChange();
        return this.publicJob(job);
      } catch {
        /* gid is gone — restart from scratch, aria2 will resume the file */
      }
    }

    job.status = 'queued';
    job.stage = 'Waiting in queue';
    job.error = null;
    this.emitChange();
    this.pump();
    return this.publicJob(job);
  }

  async cancel(id, { removeFiles = false } = {}) {
    const job = this.jobs.get(id);
    if (!job) throw new Error('Job not found');

    job.status = 'canceled';
    job.stage = 'Canceled';
    job.finishedAt = nowIso();

    const child = this.children.get(job.id);
    if (child) {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 3_000).unref?.();
      this.children.delete(job.id);
    }

    if (job.gid) {
      try {
        await this.aria2.remove(job.gid);
      } catch {
        /* already gone */
      }
      try {
        await this.aria2.removeResult(job.gid);
      } catch {
        /* ignore */
      }
      this.gidToJob.delete(job.gid);
    }

    if (removeFiles) await this.removePartialFiles(job);

    this.emitChange();
    this.pump();
    return this.publicJob(job);
  }

  async removePartialFiles(job) {
    try {
      const entries = await readdir(this.paths.downloads);
      for (const name of entries) {
        if (!/\.(part|ytdl|aria2)$/i.test(name)) continue;
        await rm(path.join(this.paths.downloads, name), { force: true }).catch(() => {});
      }
    } catch {
      /* ignore */
    }
  }

  async remove(id) {
    const job = this.jobs.get(id);
    if (!job) throw new Error('Job not found');
    if (['downloading', 'paused', 'queued'].includes(job.status)) await this.cancel(id);
    this.jobs.delete(id);
    this.emitChange();
    return true;
  }

  async retry(id) {
    const job = this.jobs.get(id);
    if (!job) throw new Error('Job not found');
    job.status = 'queued';
    job.stage = 'Waiting in queue';
    job.error = null;
    job.file = null;
    job.progress = { percent: 0, downloaded: 0, total: 0, speed: 0, eta: 0, connections: 0, peers: 0 };
    this.emitChange();
    this.pump();
    return this.publicJob(job);
  }

  async setSettings(patch = {}) {
    if (patch.concurrency !== undefined) {
      this.settings.concurrency = Math.max(1, Math.min(10, Number(patch.concurrency) || 1));
    }
    if (patch.connections !== undefined) {
      this.settings.connections = Math.max(1, Math.min(32, Number(patch.connections) || 16));
    }
    if (patch.rateLimit !== undefined) {
      const limit = Math.max(0, Number(patch.rateLimit) || 0);
      this.settings.rateLimit = limit;
      if (this.aria2.alive) {
        await this.aria2
          .changeGlobalOption({ 'max-overall-download-limit': limit ? `${limit}K` : '0' })
          .catch(() => {});
      }
    }
    this.emitChange();
    this.pump();
    return this.settings;
  }

  async shutdown() {
    for (const [id, child] of this.children) {
      child.kill('SIGTERM');
      this.children.delete(id);
    }
    if (this.pollTimer) clearInterval(this.pollTimer);
  }
}

function ffmpegAvailable(tools) {
  return Boolean(tools.ffmpeg);
}

/** Present download files on disk (finished + leftovers from other tools). */
export async function listFiles(downloadsDir) {
  const out = [];
  const walk = async (dir, depth = 0) => {
    if (depth > 2) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
        continue;
      }
      if (/\.(aria2|part|ytdl|tmp)$/i.test(entry.name)) continue;
      if (/^[0-9a-f]{40}\.torrent$/i.test(entry.name)) continue; // aria2 metadata artifact
      try {
        const info = await stat(full);
        if (info.size === 0) continue;
        out.push({
          name: entry.name,
          relPath: path.relative(downloadsDir, full),
          size: info.size,
          modified: info.mtime.toISOString(),
          ext: path.extname(entry.name).slice(1).toLowerCase(),
        });
      } catch {
        /* ignore */
      }
    }
  };
  await walk(downloadsDir);
  out.sort((a, b) => (a.modified < b.modified ? 1 : -1));
  return out;
}
