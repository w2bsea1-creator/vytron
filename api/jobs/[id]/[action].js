import { proxy, queryOf } from '../../_lib.js';

export default async function handler(req, res) {
  const { id, action } = queryOf(req);
  if (!id) {
    res.statusCode = 400;
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({ error: 'job id is required' }));
  }
  const path = action
    ? `/api/jobs/${encodeURIComponent(id)}/${encodeURIComponent(action)}`
    : `/api/jobs/${encodeURIComponent(id)}`;
  return proxy(req, res, path);
}
