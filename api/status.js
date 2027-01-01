import { sendJson } from './_lib.js';
import { actionsConfigured, stats } from './_store.js';
import bundled from './_sites-bundled.js';

/**
 * In `actions` mode the engine is a fleet of GitHub Actions runners, so the
 * status payload is assembled from the database instead of an engine probe.
 */
export default async function handler(req, res) {
  const ready = actionsConfigured;

  let data;
  try {
    const snapshot = ready ? await stats() : null;
    data = snapshot
      ? {
          counts: snapshot.counts,
          settings: snapshot.settings,
          downloads: snapshot.downloads,
        }
      : {
          counts: { queued: 0, downloading: 0, complete: 0, error: 0, canceled: 0 },
          settings: { concurrency: 2, connections: 16, rateLimit: 0 },
          downloads: { dir: 'not configured', files: 0, bytes: 0 },
        };
  } catch (error) {
    data = {
      counts: { queued: 0, downloading: 0, complete: 0, error: 0, canceled: 0 },
      settings: { concurrency: 2, connections: 16, rateLimit: 0 },
      downloads: { dir: 'unreachable', files: 0, bytes: 0 },
      storage_error: error.message,
    };
  }

  return sendJson(res, 200, {
    configured: ready,
    realtime: false, // serverless: the dashboard polls /api/jobs every 2s
    ready,
    mode: 'actions',
    engine: 'github-actions',
    runner: process.env.VYTRON_REPO || 'w2bsea1-creator/vytron',
    dispatch: process.env.GITHUB_TOKEN ? 'instant' : 'scheduled',
    tools: {
      // Versions come from the runner image; they are the same on every run.
      aria2c: { version: '1.37.x (runner)', found: true },
      ytdlp: { version: 'latest (runner)', found: true },
      ffmpeg: { version: 'runner build', found: true },
    },
    sites: {
      count: bundled.count,
      families: (bundled.namespaces || []).length,
      broken: (bundled.broken || []).length,
    },
    settings: data.settings,
    downloads: data.downloads,
    host: 'vercel+github-actions',
    ...(data.storage_error ? { storage_error: data.storage_error } : {}),
  });
}
