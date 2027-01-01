import { proxy } from './_lib.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.statusCode = 405;
    return res.end(JSON.stringify({ error: 'POST required' }));
  }
  return proxy(req, res, '/api/analyze');
}
