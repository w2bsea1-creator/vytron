import { proxy, sendJson, isActions } from '../_lib.js';
import bundled from '../_sites-bundled.js';

/**
 * There is nothing to detect in `actions` mode — every run boots a fresh GitHub
 * runner with aria2c + ffmpeg + the latest yt-dlp — so report the bundled
 * catalogue instead of pretending to re-scan a machine.
 */
export default async function handler(req, res) {
  if (!isActions) return proxy(req, res, '/api/tools/refresh');

  return sendJson(res, 200, {
    ok: true,
    mode: 'actions',
    message: 'Tools live on the GitHub runner image and are refreshed on every run.',
    tools: { ytdlp: 'latest (runner)', aria2c: 'apt (runner)', ffmpeg: 'runner build' },
    sites: bundled.count,
    generatedAt: bundled.generatedAt,
  });
}
