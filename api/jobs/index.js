import { proxy, sendJson, isActions } from '../_lib.js';
import { listJobs, createJobs, getSettings, dispatchJob, StoreError } from '../_store.js';

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new StoreError('Invalid JSON body', 400);
  }
}

export default async function handler(req, res) {
  if (!isActions) return proxy(req, res, '/api/jobs');

  try {
    if (req.method === 'GET' || req.method === 'HEAD') {
      const [jobs, settings] = await Promise.all([listJobs(), getSettings()]);
      return sendJson(res, 200, { jobs, settings });
    }

    if (req.method !== 'POST') {
      return sendJson(res, 405, { error: 'GET or POST required' });
    }

    const body = await readJson(req);
    const urls = (Array.isArray(body.urls) ? body.urls : [body.url])
      .map((value) => String(value || '').trim())
      .filter(Boolean)
      .slice(0, 40);

    if (!urls.length) return sendJson(res, 400, { error: 'At least one URL is required' });

    const created = await createJobs(urls, body);
    const dispatches = await Promise.all(created.map((job) => dispatchJob(job.id)));

    const jobs = await listJobs();
    const settings = await getSettings();
    const mode = dispatches.some((result) => result?.mode === 'dispatch') ? 'dispatch' : 'scheduled';

    return sendJson(res, 200, {
      created: created.map((job) => job.id),
      jobs,
      settings,
      mode,
      note:
        mode === 'dispatch'
          ? 'Dispatched to GitHub Actions.'
          : 'Queued — the scheduled runner picks it up within ~10 minutes (add GITHUB_TOKEN for instant dispatch).',
    });
  } catch (error) {
    const status = error instanceof StoreError ? error.status : 500;
    return sendJson(res, status, { error: error.message });
  }
}
