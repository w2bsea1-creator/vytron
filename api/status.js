import { proxy, configured, ENGINE } from './_lib.js';

export default async function handler(req, res) {
  if (!configured) {
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.end(
      JSON.stringify({
        configured: false,
        realtime: false,
        ready: false,
        engine: null,
        tools: { aria2c: {}, ytdlp: {}, ffmpeg: {} },
        sites: { count: 0, families: 0, broken: 0 },
        settings: { concurrency: 2, connections: 16, rateLimit: 0 },
        downloads: { dir: '— (engine not connected)', files: 0, bytes: 0 },
        host: 'vercel',
      }),
    );
    return;
  }

  // Ask the engine, then decorate the reply for a serverless front end.
  const upstream = await fetch(new URL('/api/status', ENGINE), {
    headers: process.env.VYTRON_ENGINE_TOKEN ? { 'x-vytron-token': process.env.VYTRON_ENGINE_TOKEN } : {},
  }).catch(() => null);

  if (!upstream || !upstream.ok) {
    res.statusCode = 502;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ configured: true, realtime: false, ready: false, engine: ENGINE, error: 'engine_unreachable' }));
    return;
  }

  const payload = await upstream.json();
  payload.configured = true;
  payload.realtime = false; // SSE is not available through a serverless proxy
  payload.engine = ENGINE;
  res.statusCode = 200;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(payload));
}
