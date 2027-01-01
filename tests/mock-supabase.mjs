/**
 * In-memory stand-in for the Supabase endpoints api/* and scripts/runner.mjs use
 * (PostgREST subset + storage sign/upload/delete). Import it from a test to get a
 * server on MOCK_PORT (default 9099) and the shared `state` object.
 */
import http from 'node:http';
import { createWriteStream, mkdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const PORT = Number(process.env.MOCK_PORT || 9099);
export const STORE_DIR = process.env.MOCK_STORAGE || path.join(os.tmpdir(), 'vytron-mock-storage');
mkdirSync(STORE_DIR, { recursive: true });

const db = {
  vytron_jobs: [],
  vytron_files: [],
  vytron_settings: [{ id: 1, concurrency: 2, connections: 16, rate_limit: 0, updated_at: new Date().toISOString() }],
};

export const state = db;

const RESERVED = ['select', 'order', 'limit', 'on_conflict'];

function matches(row, params) {
  for (const [key, raw] of params.entries()) {
    if (RESERVED.includes(key) || !raw.startsWith('eq.')) continue;
    if (String(row[key]) !== raw.slice(3)) return false;
  }
  return true;
}

function shape(rows, params) {
  const select = params.get('select') || '*';
  const limit = params.get('limit') ? Number(params.get('limit')) : null;
  let out = rows.map((row) => {
    if (select === '*' || select.endsWith('*')) return row;
    const picked = {};
    for (const key of select.split(',').map((part) => part.trim())) if (key in row) picked[key] = row[key];
    return picked;
  });

  const order = params.get('order');
  if (order) {
    const [column, direction = 'asc'] = order.split('.');
    out.sort((a, b) =>
      direction.startsWith('desc')
        ? String(b[column] ?? '').localeCompare(String(a[column] ?? ''))
        : String(a[column] ?? '').localeCompare(String(b[column] ?? '')),
    );
  }
  return limit ? out.slice(0, limit) : out;
}

const json = (res, status, payload) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(payload === undefined ? '' : JSON.stringify(payload));
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const params = url.searchParams;
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');

  if (url.pathname.startsWith('/storage/v1/object/sign/')) {
    const objectPath = decodeURIComponent(url.pathname.replace('/storage/v1/object/sign/', ''));
    return json(res, 200, { signedURL: `/object/sign/${objectPath}?token=mock-token` });
  }
  if (url.pathname.startsWith('/storage/v1/object/') && req.method === 'DELETE') {
    return json(res, 200, { message: 'deleted' });
  }
  if (url.pathname.startsWith('/storage/v1/object/') && req.method === 'POST') {
    const target = path.join(STORE_DIR, url.pathname.replace('/storage/v1/object/', ''));
    mkdirSync(path.dirname(target), { recursive: true });
    const stream = createWriteStream(target);
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
    });
    req.pipe(stream);
    return stream.on('finish', () => json(res, 200, { Key: url.pathname, bytes }));
  }

  const table = url.pathname.replace('/rest/v1/', '').split('/')[0];
  if (!(table in db)) return json(res, 404, { message: `unknown table ${table}` });

  const rows = db[table];
  const body = raw ? JSON.parse(raw) : null;

  if (req.method === 'GET') return json(res, 200, shape(rows.filter((row) => matches(row, params)), params));

  if (req.method === 'POST') {
    const incoming = Array.isArray(body) ? body : [body];
    const created = incoming.map((row) => {
      const record = { id: row.id || crypto.randomUUID(), created_at: new Date().toISOString(), ...row };
      const key = params.get('on_conflict');
      if (key) {
        const index = rows.findIndex((existing) => existing[key] === record[key]);
        if (index >= 0) {
          rows[index] = { ...rows[index], ...record };
          return rows[index];
        }
      }
      rows.push(record);
      return record;
    });
    return json(res, 201, created);
  }

  if (req.method === 'PATCH') {
    const updated = [];
    for (const row of rows) {
      if (!matches(row, params)) continue;
      Object.assign(row, body, { updated_at: new Date().toISOString() });
      updated.push(row);
    }
    return json(res, 200, shape(updated, params));
  }

  if (req.method === 'DELETE') {
    for (let index = rows.length - 1; index >= 0; index -= 1) if (matches(rows[index], params)) rows.splice(index, 1);
    return json(res, 204);
  }

  return json(res, 405, { message: 'method not allowed' });
});

server.listen(PORT, '127.0.0.1', () => console.log(`mock supabase on http://127.0.0.1:${PORT}`));
export const MOCK_URL = `http://127.0.0.1:${PORT}`;
