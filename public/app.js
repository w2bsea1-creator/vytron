/* Vytron dashboard — plain ES modules, no build step. */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  view: 'downloads',
  kind: 'auto',
  jobs: [],
  jobNodes: new Map(),
  settings: { concurrency: 2, connections: 16, rateLimit: 0 },
  status: null,
  realtime: true,
  configured: true,
  pollTimer: null,
  sites: { count: 0, families: [], query: '', items: [] },
  files: [],
  filesQuery: '',
  previewTimer: null,
};

/* ------------------------------------------------------------------ utils */

const fmtBytes = (bytes) => {
  const n = Number(bytes) || 0;
  if (n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const value = n / 1024 ** i;
  return `${value >= 100 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
};

const fmtSpeed = (bps) => (bps > 0 ? `${fmtBytes(bps)}/s` : '—');
const fmtEta = (seconds) => {
  const s = Number(seconds) || 0;
  if (s <= 0) return '—';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${sec}s`;
  return `${sec}s`;
};
const fmtDuration = (seconds) => {
  const s = Number(seconds) || 0;
  if (!s) return '';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
};
const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toast(message, kind = '') {
  const node = document.createElement('div');
  node.className = `toast ${kind}`;
  node.textContent = message;
  $('#toasts').appendChild(node);
  setTimeout(() => node.remove(), 4200);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text };
  }
  if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
  return data;
}

/* --------------------------------------------------------------- navigation */

function setView(view) {
  state.view = view;
  $$('.nav-item').forEach((btn) => btn.classList.toggle('active', btn.dataset.view === view));
  $$('.view').forEach((section) => section.classList.toggle('active', section.id === `view-${view}`));
  if (view === 'files') loadFiles();
  if (view === 'sites') loadSites();
}

$('#nav').addEventListener('click', (event) => {
  const btn = event.target.closest('.nav-item');
  if (btn) setView(btn.dataset.view);
});

/* ------------------------------------------------------------------ status */

function updateSetupBanner(status) {
  const banner = $('#setup-banner');
  if (!banner) return;
  banner.hidden = status.configured !== false;
}

function ensurePolling() {
  if (state.realtime || state.pollTimer) return;
  state.pollTimer = setInterval(async () => {
    try {
      const data = await api('/api/jobs');
      applyJobs(data.jobs || []);
      if (data.settings) state.settings = data.settings;
    } catch {
      /* engine offline — the banner already explains it */
    }
  }, 2000);
}

async function loadStatus() {
  try {
    const status = await api('/api/status');
    state.status = status;
    state.settings = status.settings || state.settings;
    renderCookiesState(status.settings);
    state.configured = status.configured !== false;
    state.realtime = status.realtime !== false;
    updateSetupBanner(status);
    if (!state.realtime) ensurePolling();

    const engines = [
      ['aria2c', status.tools.aria2c?.version],
      ['ytdlp', status.tools.ytdlp?.version],
      ['ffmpeg', status.tools.ffmpeg?.version],
    ];
    for (const [key, version] of engines) {
      const dot = $(`#dot-${key}`);
      const label = $(`#ver-${key}`);
      if (dot) dot.className = `dot ${version ? 'ok' : 'missing'}`;
      if (label) label.textContent = version ? String(version).slice(0, 18) : 'missing';
    }

    if (status.configured === false) {
      $('#jobs-empty').innerHTML =
        '<div class="empty-icon">⚡</div><p><b>Waiting for an engine</b></p>' +
        '<span>Set <code>VYTRON_ENGINE_URL</code> to your Vytron engine URL and redeploy this project.</span>';
    }
    $('#foot-sites').textContent = `${(status.sites?.count || 0).toLocaleString()} sites`;
    $('#foot-engine').textContent = `aria2 ${status.tools.aria2c?.version || '—'}`;
    $('#nav-sites').textContent = status.sites.count.toLocaleString();
    $('#files-dir').textContent = status.downloads.dir;
    $('#set-dir').textContent = status.downloads.dir;
    $('#sites-count').textContent = status.sites.count.toLocaleString();
    $('#sites-families').textContent = String(status.sites.families);
    $('#add-hint').textContent =
      `aria2c handles direct links & torrents · yt-dlp covers 1,800+ sites via ${status.sites.count.toLocaleString()} live extractors`;

    $('#set-concurrency').value = state.settings.concurrency;
    $('#out-concurrency').textContent = state.settings.concurrency;
    $('#set-connections').value = state.settings.connections;
    $('#out-connections').textContent = state.settings.connections;
    $('#set-ratelimit').value = state.settings.rateLimit || 0;

    const kv = [
      ['aria2c path', status.tools.aria2c?.path || 'not found'],
      ['aria2c features', status.tools.aria2c?.features || '—'],
      ['yt-dlp path', status.tools.ytdlp?.path || 'not found'],
      ['yt-dlp version', status.tools.ytdlp?.version || 'not found'],
      ['ffmpeg path', status.tools.ffmpeg?.path || 'not found (merging disabled)'],
      ['extractors', `${status.sites.count.toLocaleString()} across ${status.sites.families} families`],
      ['library size', `${status.downloads.files} files · ${fmtBytes(status.downloads.bytes)}`],
      ['host', status.host],
    ];
    $('#engine-kv').innerHTML = kv
      .map(([key, value]) => `<dt>${escapeHtml(key)}</dt><dd>${escapeHtml(value)}</dd>`)
      .join('');
  } catch (error) {
    toast(`Status check failed: ${error.message}`, 'err');
  }
}

/* ----------------------------------------------------------------- preview */

async function analyzeCurrent() {
  const raw = $('#url-input').value.trim();
  const preview = $('#preview');
  const urls = raw.split('\n').map((line) => line.trim()).filter(Boolean);
  if (urls.length !== 1) {
    preview.hidden = true;
    return;
  }
  try {
    const info = await api('/api/analyze', { method: 'POST', body: { url: urls[0], mode: state.kind } });
    if (!info || (!info.title && !info.extractor)) {
      preview.hidden = true;
      return;
    }
    preview.hidden = false;
    $('#preview-engine').textContent = info.engine || 'link';
    $('#preview-title').textContent = info.title || urls[0];
    const bits = [];
    if (info.uploader) bits.push(info.uploader);
    if (info.duration) bits.push(fmtDuration(info.duration));
    if (info.heights?.length) bits.push(`up to ${info.heights[0]}p`);
    if (info.formats) bits.push(`${info.formats} formats`);
    if (info.size) bits.push(fmtBytes(info.size));
    if (info.extractor) bits.push(info.extractor);
    if (info.contentType) bits.push(info.contentType);
    $('#preview-meta').textContent = bits.join(' · ') || 'Ready to download';
    const thumb = $('#preview-thumb');
    if (info.thumbnail) {
      thumb.src = info.thumbnail;
      thumb.style.display = '';
    } else {
      thumb.removeAttribute('src');
      thumb.style.display = 'none';
    }
  } catch {
    preview.hidden = true;
  }
}

function scheduleAnalyze() {
  clearTimeout(state.previewTimer);
  state.previewTimer = setTimeout(analyzeCurrent, 700);
}

/* -------------------------------------------------------------------- jobs */

function collectOptions() {
  return {
    kind: state.kind,
    mode: $('#opt-mode').value,
    quality: $('#opt-quality').value,
    audioFormat: $('#opt-audioformat').value,
    container: $('#opt-container').value,
    playlist: $('#opt-playlist').checked,
    turbo: $('#opt-turbo').checked,
    embedThumbnail: $('#opt-thumb').checked,
    embedMetadata: $('#opt-meta').checked,
    embedSubs: $('#opt-subs').checked,
    sponsorblock: $('#opt-sponsor').checked,
  };
}

async function submitDownload() {
  const raw = $('#url-input').value;
  const urls = raw.split('\n').map((line) => line.trim()).filter(Boolean);
  if (!urls.length) {
    toast('Paste a link first', 'err');
    $('#url-input').focus();
    return;
  }

  const button = $('#btn-add');
  button.disabled = true;
  try {
    const result = await api('/api/jobs', { method: 'POST', body: { urls, ...collectOptions() } });
    const queued = `Queued ${result.created.length} download${result.created.length > 1 ? 's' : ''}`;
    // actions mode: the runner may be waiting for the next scheduled slot
    toast(result.mode === 'scheduled' && result.note ? result.note : queued, 'ok');
    $('#url-input').value = '';
    $('#preview').hidden = true;
    applyJobs(result.jobs);
    setView('downloads');
  } catch (error) {
    toast(error.message, 'err');
  } finally {
    button.disabled = false;
  }
}

function statusLabel(job) {
  if (job.status === 'downloading') return job.stage || 'Downloading';
  if (job.status === 'queued') return 'Queued';
  if (job.status === 'paused') return 'Paused';
  if (job.status === 'complete') return 'Complete';
  if (job.status === 'error') return job.error || 'Failed';
  if (job.status === 'canceled') return 'Canceled';
  return job.status;
}

function jobNode(job) {
  let node = state.jobNodes.get(job.id);
  if (node) return node;

  const el = document.createElement('article');
  el.className = 'job';
  el.dataset.id = job.id;
  el.innerHTML = `
    <div class="job-thumb" data-thumb></div>
    <div class="job-main">
      <div class="job-top">
        <span class="job-title" data-title></span>
        <span class="tag" data-tag></span>
      </div>
      <div class="job-sub" data-sub></div>
      <div class="bar" data-bar><i></i></div>
      <div class="job-meta" data-meta></div>
      <pre class="log-tail" data-log hidden></pre>
    </div>
    <div class="job-actions" data-actions></div>`;

  el.addEventListener('click', async (event) => {
    const btn = event.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    try {
      if (act === 'remove') {
        await api(`/api/jobs/${job.id}`, { method: 'DELETE' });
      } else if (act === 'open') {
        window.open(`/api/files/raw?path=${encodeURIComponent(job.file?.name || '')}`, '_blank');
      } else {
        await api(`/api/jobs/${job.id}/${act}`, { method: 'POST' });
      }
    } catch (error) {
      toast(error.message, 'err');
    }
  });

  state.jobNodes.set(job.id, el);
  return el;
}

const hideBrokenThumb = (event) => {
  event.target.style.display = 'none';
};
$('#preview-thumb').addEventListener('error', hideBrokenThumb);

function renderJob(el, job) {
  const progress = job.progress || {};
  el.className = `job ${job.status}`;

  const thumb = $('[data-thumb]', el);
  if (job.thumbnail) {
    thumb.style.backgroundImage = `url("${job.thumbnail}")`;
    thumb.innerHTML = '';
  } else {
    thumb.style.backgroundImage = '';
    const icon = job.kind === 'torrent' ? '🧲' : job.kind === 'direct' ? '📦' : '🎬';
    thumb.textContent = icon;
  }

  $('[data-title]', el).textContent = job.title || job.url;
  const tag = $('[data-tag]', el);
  tag.className = `tag ${job.kind}`;
  tag.textContent = job.kind === 'media' ? (job.options?.mode === 'audio' ? 'audio' : 'video') : job.kind;

  const subBits = [statusLabel(job)];
  if (job.extractor) subBits.push(job.extractor);
  if (job.duration) subBits.push(fmtDuration(job.duration));
  if (job.file?.name) subBits.push(job.file.name);
  else if (job.url.length < 90) subBits.push(job.url);
  $('[data-sub]', el).textContent = subBits.filter(Boolean).join(' · ');

  const bar = $('[data-bar]', el);
  const pct = Math.max(0, Math.min(100, Number(progress.percent) || 0));
  const indeterminate =
    job.status === 'downloading' && (!progress.total || progress.total === 0) && !job.gid;
  bar.classList.toggle('indeterminate', Boolean(indeterminate) && job.status === 'downloading');
  $('i', bar).style.width = `${job.status === 'complete' ? 100 : pct}%`;

  const meta = [];
  if (job.status === 'downloading' || job.status === 'paused' || job.status === 'queued') {
    meta.push(`<span><b>${pct.toFixed(0)}%</b></span>`);
    if (progress.downloaded || progress.total) {
      meta.push(`<span>${fmtBytes(progress.downloaded)}${progress.total ? ` / ${fmtBytes(progress.total)}` : ''}</span>`);
    }
    if (progress.speed) meta.push(`<span>${fmtSpeed(progress.speed)}</span>`);
    if (progress.eta) meta.push(`<span>ETA ${fmtEta(progress.eta)}</span>`);
    if (progress.connections) meta.push(`<span>${progress.connections} conn</span>`);
    if (progress.peers) meta.push(`<span>${progress.peers} peers</span>`);
    if (job.options?.turbo) meta.push('<span>turbo</span>');
  } else if (job.status === 'complete') {
    meta.push(`<span><b>${fmtBytes(job.file?.size || progress.downloaded)}</b></span>`);
    meta.push('<span>finished</span>');
    if (job.file?.name) meta.push(`<span>${escapeHtml(job.file.name)}</span>`);
  } else if (job.status === 'error') {
    meta.push(`<span style="color:var(--bad)">${escapeHtml(job.error || 'failed')}</span>`);
  } else if (job.status === 'canceled') {
    meta.push('<span>canceled</span>');
  }
  $('[data-meta]', el).innerHTML = meta.join('');

  const log = $('[data-log]', el);
  if (job.status === 'error' && job.logTail?.length) {
    log.hidden = false;
    log.textContent = job.logTail.slice(-4).join('\n');
  } else {
    log.hidden = true;
  }

  const actions = $('[data-actions]', el);
  const buttons = [];
  if (job.status === 'downloading') {
    buttons.push(['pause', 'Pause', 'M9 5v14M15 5v14']);
    buttons.push(['cancel', 'Cancel', 'M6 6l12 12M18 6 6 18']);
  } else if (job.status === 'paused') {
    buttons.push(['resume', 'Resume', 'M7 4l13 8-13 8V4Z']);
    buttons.push(['cancel', 'Cancel', 'M6 6l12 12M18 6 6 18']);
  } else if (job.status === 'complete') {
    buttons.push(['open', 'Open file', 'M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7M12 3v13m0 0-4-4m4 4 4-4']);
    buttons.push(['remove', 'Remove from list', 'M6 6l12 12M18 6 6 18', 'danger']);
  } else if (job.status === 'error' || job.status === 'canceled') {
    buttons.push(['retry', 'Retry', 'M4 12a8 8 0 1 1 3 6.2M4 20v-5h5']);
    buttons.push(['remove', 'Remove', 'M6 6l12 12M18 6 6 18', 'danger']);
  } else {
    buttons.push(['cancel', 'Cancel', 'M6 6l12 12M18 6 6 18']);
  }

  actions.innerHTML = buttons
    .map(
      ([act, label, path, extra = '']) =>
        `<button class="icon-btn ${extra}" data-act="${act}" title="${label}" aria-label="${label}">
           <svg viewBox="0 0 24 24"><path d="${path}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>
         </button>`,
    )
    .join('');
}

function applyJobs(jobs) {
  state.jobs = jobs;
  const container = $('#jobs');
  const seen = new Set();

  for (const job of jobs) {
    seen.add(job.id);
    const el = jobNode(job);
    renderJob(el, job);
    container.appendChild(el);
  }

  for (const [id, el] of state.jobNodes) {
    if (!seen.has(id)) {
      el.remove();
      state.jobNodes.delete(id);
    }
  }

  $('#jobs-empty').hidden = jobs.length > 0;
  $('#nav-active').textContent = String(jobs.filter((j) => j.status === 'downloading').length);
  $('#stat-active').textContent = String(jobs.filter((j) => j.status === 'downloading').length);
  $('#stat-queued').textContent = String(jobs.filter((j) => j.status === 'queued').length);
  $('#stat-done').textContent = String(jobs.filter((j) => j.status === 'complete').length);
}

/* --------------------------------------------------------------------- SSE */

function connectEvents() {
  const source = new EventSource('/api/events');
  source.onmessage = (event) => {
    try {
      const payload = JSON.parse(event.data);
      if (payload.type === 'jobs') {
        applyJobs(payload.jobs);
        if (payload.settings) state.settings = payload.settings;
      }
    } catch {
      /* ignore malformed frame */
    }
  };
  source.onerror = () => {
    source.close();
    setTimeout(() => {
      if (state.realtime) connectEvents();
      else ensurePolling();
    }, 2500);
  };
}

/* ------------------------------------------------------------------- files */

async function loadFiles() {
  try {
    const data = await api('/api/files');
    state.files = data.files || [];
    $('#files-dir').textContent = data.dir;
    renderFiles();
  } catch (error) {
    toast(`Could not read library: ${error.message}`, 'err');
  }
}

function renderFiles() {
  const query = state.filesQuery.toLowerCase();
  const files = query ? state.files.filter((f) => f.name.toLowerCase().includes(query)) : state.files;
  const body = $('#files-body');

  $('#files-count').textContent = state.files.length.toLocaleString();
  $('#files-size').textContent = fmtBytes(state.files.reduce((sum, f) => sum + f.size, 0));
  $('#nav-files').textContent = String(state.files.length);

  body.innerHTML = files
    .map(
      (file) => `
      <tr>
        <td><div class="f-name"><div class="f-ext">${escapeHtml(file.ext || 'bin')}</div><span title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</span></div></td>
        <td class="f-size">${fmtBytes(file.size)}</td>
        <td class="f-date">${new Date(file.modified).toLocaleString()}</td>
        <td><div class="f-actions">
          <a class="icon-btn" title="Open" href="/api/files/raw?path=${encodeURIComponent(file.relPath)}" target="_blank" rel="noopener">
            <svg viewBox="0 0 24 24"><path d="M14 4h6v6M20 4 10 14M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </a>
          <a class="icon-btn" title="Download" href="/api/files/raw?download=1&path=${encodeURIComponent(file.relPath)}">
            <svg viewBox="0 0 24 24"><path d="M12 4v11m0 0-4-4m4 4 4-4M5 19h14" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </a>
          <button class="icon-btn danger" data-del="${escapeHtml(file.relPath)}" title="Delete">
            <svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V5h4v2m-7 0 1 13h8l1-13" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
        </div></td>
      </tr>`,
    )
    .join('');

  $('#files-empty').hidden = files.length > 0;
}

$('#files-body').addEventListener('click', async (event) => {
  const btn = event.target.closest('[data-del]');
  if (!btn) return;
  const relPath = btn.dataset.del;
  if (!confirm(`Delete "${relPath}" from disk?`)) return;
  try {
    await api(`/api/files?path=${encodeURIComponent(relPath)}`, { method: 'DELETE' });
    toast('File deleted');
    loadFiles();
  } catch (error) {
    toast(error.message, 'err');
  }
});

/* ------------------------------------------------------------------- sites */

async function loadSites(force = false) {
  const query = state.sites.query;
  if (state.sites.items.length && !force && query === state.sites.loadedQuery) return;
  try {
    const data = await api(`/api/sites?q=${encodeURIComponent(query)}&limit=2000`);
    state.sites = {
      ...state.sites,
      count: data.count,
      families: data.families || [],
      items: data.extractors || [],
      loadedQuery: query,
      matched: data.matched,
      generatedAt: data.generatedAt,
    };
    renderSites();
  } catch (error) {
    toast(`Could not load site list: ${error.message}`, 'err');
  }
}

function renderSites() {
  $('#sites-count').textContent = state.sites.count.toLocaleString();
  $('#sites-families').textContent = String(state.sites.families.length);

  $('#site-families').innerHTML = (state.sites.families || [])
    .slice(0, 24)
    .map(
      (family) =>
        `<button class="fam" data-fam="${escapeHtml(family.name)}">${escapeHtml(family.name)}<b>${family.total}</b></button>`,
    )
    .join('');

  const items = state.sites.items || [];
  $('#site-grid').innerHTML = items.map((name) => `<div class="site" title="${escapeHtml(name)}">${escapeHtml(name)}</div>`).join('');

  const matched = state.sites.matched ?? state.sites.count;
  $('#site-note').textContent = state.sites.query
    ? `${matched.toLocaleString()} extractors match “${state.sites.query}”.`
    : `Showing ${items.length.toLocaleString()} of ${state.sites.count.toLocaleString()} extractors (yt-dlp covers 1,800+ sites in total) · generated ${new Date(state.sites.generatedAt || Date.now()).toLocaleString()}. Any direct media URL also works through aria2c.`;
}

$('#site-families').addEventListener('click', (event) => {
  const btn = event.target.closest('[data-fam]');
  if (!btn) return;
  state.sites.query = btn.dataset.fam;
  $('#sites-search').value = btn.dataset.fam;
  loadSites(true);
});

let sitesTimer = null;
$('#sites-search').addEventListener('input', (event) => {
  clearTimeout(sitesTimer);
  const value = event.target.value;
  sitesTimer = setTimeout(() => {
    state.sites.query = value.trim().toLowerCase();
    loadSites(true);
  }, 220);
});

/* ------------------------------------------------------------------ wiring */

$('#kind-switch').addEventListener('click', (event) => {
  const chip = event.target.closest('.chip');
  if (!chip) return;
  state.kind = chip.dataset.kind;
  $$('#kind-switch .chip').forEach((c) => c.classList.toggle('active', c === chip));
  const directOnly = state.kind === 'direct' || state.kind === 'torrent';
  $('#field-quality').hidden = directOnly;
  $('#field-container').hidden = directOnly;
  $('#opt-mode').closest('.field').hidden = directOnly;
  scheduleAnalyze();
});

$('#opt-mode').addEventListener('change', (event) => {
  const audio = event.target.value === 'audio';
  $('#field-audioformat').hidden = !audio;
  $('#field-quality').hidden = audio;
  $('#field-container').hidden = audio;
});

$('#btn-add').addEventListener('click', submitDownload);
$('#btn-clear').addEventListener('click', () => {
  $('#url-input').value = '';
  $('#preview').hidden = true;
  $('#url-input').focus();
});

$('#btn-paste').addEventListener('click', async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (!text) return toast('Clipboard is empty', 'err');
    const input = $('#url-input');
    input.value = input.value.trim() ? `${input.value.trim()}\n${text.trim()}` : text.trim();
    scheduleAnalyze();
  } catch {
    toast('Browser blocked clipboard access — paste manually (Ctrl+V)', 'err');
  }
});

$('#url-input').addEventListener('input', scheduleAnalyze);
$('#url-input').addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') submitDownload();
});

$('#btn-clear-done').addEventListener('click', async () => {
  const finished = state.jobs.filter((job) => ['complete', 'error', 'canceled'].includes(job.status));
  if (!finished.length) return toast('Nothing to clear');
  for (const job of finished) {
    await api(`/api/jobs/${job.id}`, { method: 'DELETE' }).catch(() => {});
  }
  toast(`Cleared ${finished.length} job${finished.length > 1 ? 's' : ''}`);
});

$('#files-search').addEventListener('input', (event) => {
  state.filesQuery = event.target.value.trim();
  renderFiles();
});
$('#btn-refresh-files').addEventListener('click', loadFiles);

$('#btn-refresh-tools').addEventListener('click', async () => {
  toast('Re-detecting tools…');
  try {
    await api('/api/tools/refresh', { method: 'POST' });
    await loadStatus();
    await loadSites(true);
    toast('Tools re-detected', 'ok');
  } catch (error) {
    toast(error.message, 'err');
  }
});

let settingsTimer = null;
function pushSettings(patch) {
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(async () => {
    try {
      const result = await api('/api/settings', { method: 'POST', body: patch });
      state.settings = result.settings;
    } catch (error) {
      toast(error.message, 'err');
    }
  }, 250);
}

$('#set-concurrency').addEventListener('input', (event) => {
  $('#out-concurrency').textContent = event.target.value;
  pushSettings({ concurrency: Number(event.target.value) });
});
$('#set-connections').addEventListener('input', (event) => {
  $('#out-connections').textContent = event.target.value;
  pushSettings({ connections: Number(event.target.value) });
});
$('#set-ratelimit').addEventListener('change', (event) => {
  pushSettings({ rateLimit: Number(event.target.value) });
});

function renderCookiesState(settings) {
  const label = $('#cookies-state');
  if (!label) return;
  if (settings?.hasCookies) {
    const when = settings.cookiesUpdatedAt ? new Date(settings.cookiesUpdatedAt).toLocaleString() : '';
    label.textContent = `saved · ${Math.round((settings.cookiesLength || 0) / 1024) || 1} KB${when ? ` · ${when}` : ''}`;
  } else {
    label.textContent = 'not set';
  }
}

$('#btn-save-cookies').addEventListener('click', async () => {
  const value = $('#set-cookies').value;
  if (!value.trim()) return toast('Paste a cookies.txt export first', 'err');
  try {
    const result = await api('/api/settings', { method: 'POST', body: { cookies: value } });
    state.settings = result.settings;
    renderCookiesState(result.settings);
    $('#set-cookies').value = '';
    toast('Cookies saved — new media jobs will use them', 'ok');
  } catch (error) {
    toast(error.message, 'err');
  }
});

$('#btn-clear-cookies').addEventListener('click', async () => {
  try {
    const result = await api('/api/settings', { method: 'POST', body: { cookies: '' } });
    state.settings = result.settings;
    renderCookiesState(result.settings);
    toast('Cookies cleared');
  } catch (error) {
    toast(error.message, 'err');
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key === '/' && document.activeElement?.tagName !== 'TEXTAREA' && document.activeElement?.tagName !== 'INPUT') {
    event.preventDefault();
    setView('downloads');
    $('#url-input').focus();
  }
});

/* -------------------------------------------------------------------- boot */

(async function init() {
  await loadStatus();
  try {
    const jobs = await api('/api/jobs');
    applyJobs(jobs.jobs);
  } catch {
    /* ignore */
  }
  if (state.realtime) connectEvents();
  else ensurePolling();
  loadFiles();
  setInterval(loadFiles, 20_000);
  setInterval(loadStatus, 60_000);
})();
