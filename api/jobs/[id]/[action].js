import { proxy, sendJson, queryOf, isActions } from '../../_lib.js';
import { getJobRow, updateJob, jobToUi, listJobs, dispatchJob, StoreError } from '../../_store.js';

const ACTIONS = new Set(['cancel', 'retry', 'pause', 'resume']);

export default async function handler(req, res) {
  const { id, action } = queryOf(req);

  if (!isActions) {
    if (!id) return sendJson(res, 400, { error: 'job id is required' });
    const path = action
      ? `/api/jobs/${encodeURIComponent(id)}/${encodeURIComponent(action)}`
      : `/api/jobs/${encodeURIComponent(id)}`;
    return proxy(req, res, path);
  }

  if (!id) return sendJson(res, 400, { error: 'job id is required' });
  if (!action || !ACTIONS.has(action)) return sendJson(res, 400, { error: `unknown action: ${action || '(none)'}` });

  try {
    const row = await getJobRow(id);
    if (!row) return sendJson(res, 404, { error: 'job not found' });

    if (action === 'pause' || action === 'resume') {
      // A GitHub runner is a single ephemeral process: there is nothing to
      // suspend and resume, so say so instead of pretending.
      return sendJson(res, 409, {
        error:
          action === 'pause'
            ? 'GitHub runner jobs cannot be paused — cancel and add the link again.'
            : 'Nothing to resume — this job is not paused.',
        mode: 'actions',
      });
    }

    if (action === 'cancel') {
      if (['complete', 'canceled'].includes(row.status)) {
        return sendJson(res, 409, { error: `job is already ${row.status}` });
      }
      await updateJob(id, {
        status: 'canceled',
        stage: 'canceled',
        finished_at: new Date().toISOString(),
        error: null,
      });
      // The runner polls its own row and kills the child process when it flips.
      const jobs = await listJobs();
      return sendJson(res, 200, { ok: true, job: jobToUi(await getJobRow(id)), jobs });
    }

    // retry — reset the row and let the runner have another go.
    await updateJob(id, {
      status: 'queued',
      stage: null,
      progress: { percent: 0 },
      error: null,
      log_tail: [],
      file: null,
      storage_path: null,
      started_at: null,
      finished_at: null,
    });
    const dispatch = await dispatchJob(id);
    const jobs = await listJobs();
    return sendJson(res, 200, { ok: true, mode: dispatch.mode, job: jobToUi(await getJobRow(id)), jobs });
  } catch (error) {
    const status = error instanceof StoreError ? error.status : 500;
    return sendJson(res, status, { error: error.message });
  }
}
