import { proxy, sendJson, queryOf, isActions } from '../_lib.js';
import { listFiles, deleteFile, StoreError } from '../_store.js';

export default async function handler(req, res) {
  if (!isActions) return proxy(req, res, '/api/files');

  try {
    if (req.method === 'DELETE') {
      const objectPath = String(queryOf(req).path || '').trim();
      if (!objectPath) return sendJson(res, 400, { error: 'path is required' });
      await deleteFile(objectPath);
      return sendJson(res, 200, { ok: true, deleted: objectPath });
    }

    const library = await listFiles();
    return sendJson(res, 200, library);
  } catch (error) {
    const status = error instanceof StoreError ? error.status : 500;
    return sendJson(res, status, { error: error.message });
  }
}
