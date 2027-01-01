import { proxy, sendJson, isActions } from './_lib.js';
import { guessKind } from './_store.js';

/**
 * In `actions` mode there is no yt-dlp in the lambda, so metadata comes from
 * public oEmbed endpoints (YouTube / Vimeo / SoundCloud / TikTok). If a site has
 * no oEmbed the preview simply stays hidden — the runner resolves the real title
 * once the job starts.
 */

const OEMBED = [
  { test: /youtu\.?be/i, url: (u) => `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(u)}` },
  { test: /vimeo\.com/i, url: (u) => `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(u)}` },
  { test: /soundcloud\.com/i, url: (u) => `https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(u)}` },
  { test: /tiktok\.com/i, url: (u) => `https://www.tiktok.com/oembed?url=${encodeURIComponent(u)}` },
  { test: /dailymotion\.com/i, url: (u) => `https://www.dailymotion.com/services/oembed?format=json&url=${encodeURIComponent(u)}` },
];

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
}

async function lookUp(target) {
  const provider = OEMBED.find((entry) => entry.test.test(target));
  if (!provider) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(provider.url(target), { signal: controller.signal });
    if (!res.ok) return null;
    const data = await res.json();
    return {
      title: data.title || null,
      uploader: data.author_name || null,
      thumbnail: data.thumbnail_url || null,
      provider: data.provider_name || null,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export default async function handler(req, res) {
  if (!isActions) {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST required' });
    return proxy(req, res, '/api/analyze');
  }

  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST required' });

  const body = await readJson(req);
  const target = String(body.url || '').trim();
  if (!target) return sendJson(res, 400, { error: 'A URL is required' });

  const kind = body.mode === 'direct' ? 'direct' : guessKind(target);

  if (kind === 'torrent') {
    const name = target.startsWith('magnet:')
      ? decodeURIComponent((target.match(/[?&]dn=([^&]+)/) || [])[1] || 'Magnet link')
      : target.split('/').pop();
    return sendJson(res, 200, { kind: 'torrent', engine: 'aria2c', title: name });
  }

  if (kind === 'direct') {
    const name = decodeURIComponent(target.split('/').pop() || '').split('?')[0];
    return sendJson(res, 200, {
      kind: 'direct',
      engine: 'aria2c',
      title: name || target,
      contentType: 'direct file',
      extractor: 'generic',
    });
  }

  const info = await lookUp(target);
  if (!info) {
    // No oEmbed: let the runner resolve it. The UI hides an empty preview.
    return sendJson(res, 200, { kind: 'media', engine: 'yt-dlp', extractor: 'runner', title: null });
  }

  return sendJson(res, 200, {
    kind: 'media',
    engine: 'yt-dlp',
    title: info.title,
    uploader: info.uploader,
    thumbnail: info.thumbnail,
    extractor: info.provider || 'media',
  });
}
