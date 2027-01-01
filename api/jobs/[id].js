import { proxy, queryOf } from '../_lib.js';

export default async function handler(req, res) {
  const { id } = queryOf(req);
  if (!id) {
    res.statusCode = 400;
    return res.end(JSON.stringify({ error: 'job id is required' }));
  }
  return proxy(req, res, `/api/jobs/${encodeURIComponent(id)}`);
}
