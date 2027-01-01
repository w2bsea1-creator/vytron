import { proxy, sendJson, queryOf, isActions } from '../_lib.js';
import { getJobRow, deleteJob, jobToUi, StoreError } from '../_store.js';

export default async function handler(req, res) {
  const { id } = queryOf(req);

  if (!isActions) {
    if (!id) return sendJson(res, 400, { error: 'job id is required' });
    return proxy(req, res, `/api/jobs/${encodeURIComponent(id)}`);
  }

  if (!id) return sendJson(res, 400, { error: 'job id is required' });

  try {
    if (req.method === 'DELETE') {
      await deleteJob(id);
      return sendJson(res, 200, { ok: true, deleted: id });
    }

    const row = await getJobRow(id);
    if (!row) return sendJson(res, 404, { error: 'job not found' });
    return sendJson(res, 200, { job: jobToUi(row) });
  } catch (error) {
    const status = error instanceof StoreError ? error.status : 500;
    return sendJson(res, status, { error: error.message });
  }
}
