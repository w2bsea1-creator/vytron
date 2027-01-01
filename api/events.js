/**
 * Server-sent events cannot be proxied through a serverless function, so the
 * dashboard polls /api/jobs while `realtime: false` is reported by /api/status.
 */
export default async function handler(req, res) {
  res.statusCode = 204;
  res.setHeader('cache-control', 'no-store');
  res.end();
}
