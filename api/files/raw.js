import { redirectToEngine, queryOf } from '../_lib.js';

/**
 * File streaming needs Range support and long-lived responses, so hand the
 * browser a redirect to the engine instead of proxying bytes through a lambda.
 */
export default async function handler(req, res) {
  const { path, download } = queryOf(req);
  if (!path) {
    res.statusCode = 400;
    return res.end(JSON.stringify({ error: 'path is required' }));
  }
  const params = new URLSearchParams({ path, ...(download ? { download: String(download) } : {}) });
  return redirectToEngine(res, '/api/files/raw', `?${params.toString()}`);
}
