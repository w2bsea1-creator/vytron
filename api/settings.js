import { proxy, sendJson, isActions } from './_lib.js';
import { getSettings, saveSettings, StoreError } from './_store.js';

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
}

export default async function handler(req, res) {
  if (!isActions) return proxy(req, res, '/api/settings');

  try {
    if (req.method === 'POST' || req.method === 'PATCH') {
      const patch = await readJson(req);
      const settings = await saveSettings(patch);
      return sendJson(res, 200, { ok: true, settings });
    }
    return sendJson(res, 200, { settings: await getSettings() });
  } catch (error) {
    const status = error instanceof StoreError ? error.status : 500;
    return sendJson(res, status, { error: error.message });
  }
}
