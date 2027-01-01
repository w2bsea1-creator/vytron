import { redirectToEngine, sendJson, queryOf, isActions } from '../_lib.js';
import { signedFileUrl, StoreError } from '../_store.js';

/**
 * Files live in Supabase storage, so hand the browser a short-lived signed URL
 * instead of streaming bytes through a lambda (Range requests and large files
 * then work exactly like they do against a real engine).
 */
export default async function handler(req, res) {
  const { path, download } = queryOf(req);

  if (!isActions) {
    if (!path) return sendJson(res, 400, { error: 'path is required' });
    const params = new URLSearchParams({ path, ...(download ? { download: String(download) } : {}) });
    return redirectToEngine(res, '/api/files/raw', `?${params.toString()}`);
  }

  const objectPath = String(path || '').trim();
  if (!objectPath) return sendJson(res, 400, { error: 'path is required' });

  try {
    const url = await signedFileUrl(objectPath, {
      expires: 900,
      download: download ? objectPath.split('/').pop() : null,
    });
    res.statusCode = 302;
    res.setHeader('location', url);
    res.setHeader('cache-control', 'no-store');
    res.end();
  } catch (error) {
    const status = error instanceof StoreError ? error.status : 500;
    return sendJson(res, status, { error: error.message });
  }
}
