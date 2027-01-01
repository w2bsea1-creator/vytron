import { proxy, sendJson, queryOf, isActions } from './_lib.js';
import bundled from './_sites-bundled.js';

/** The bundled snapshot is the same for every request — filter it in memory. */
export default async function handler(req, res) {
  if (!isActions) return proxy(req, res, '/api/sites');

  const query = String(queryOf(req).q || '').toLowerCase().trim();
  const limit = Math.min(2000, Number(queryOf(req).limit || 400) || 400);
  const all = bundled.extractors || [];
  const matches = query ? all.filter((name) => name.toLowerCase().includes(query)) : all;

  return sendJson(res, 200, {
    count: bundled.count,
    broken: (bundled.broken || []).length,
    families: (bundled.namespaces || []).slice(0, 60),
    generatedAt: bundled.generatedAt,
    matched: matches.length,
    extractors: matches.slice(0, limit),
  });
}
