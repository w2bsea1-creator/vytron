import { proxy } from '../_lib.js';

export default async function handler(req, res) {
  return proxy(req, res, '/api/tools/refresh');
}
