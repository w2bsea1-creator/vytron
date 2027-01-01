/**
 * Tests api/runner/creds.js — a real RS256 token signed with a throwaway keypair
 * and verified against a local JWKS.
 *
 *   node tests/creds.test.mjs
 */
import crypto from 'node:crypto';
import http from 'node:http';
import { MOCK_URL } from './mock-supabase.mjs';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key-1', alg: 'RS256', use: 'sig' };

const jwks = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ keys: [jwk] }));
});
await new Promise((resolve) => jwks.listen(9097, '127.0.0.1', resolve));

process.env.VYTRON_OIDC_JWKS = 'http://127.0.0.1:9097/jwks';
process.env.SUPABASE_URL = MOCK_URL;
process.env.SUPABASE_SERVICE_KEY = 'test-key';
process.env.VYTRON_MODE = 'actions';

const { default: handler } = await import('../api/runner/creds.js');

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

function token(claims = {}, { tamper = false } = {}) {
  const header = b64({ alg: 'RS256', typ: 'JWT', kid: 'test-key-1' });
  const now = Math.floor(Date.now() / 1000);
  const payload = b64({
    iss: 'https://token.actions.githubusercontent.com',
    aud: 'vytron',
    iat: now,
    exp: now + 300,
    repository: 'w2bsea1-creator/vytron',
    ref: 'refs/heads/main',
    event_name: 'workflow_dispatch',
    run_id: '12345',
    ...claims,
  });
  const signature = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url');
  return `${header}.${payload}.${tamper ? `${signature.slice(0, -4)}AAAA` : signature}`;
}

async function call({ method = 'POST', bearer, body } = {}) {
  const req = {
    method,
    url: '/api/runner/creds',
    headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
    query: {},
    [Symbol.asyncIterator]: async function* iterator() {
      if (body) yield Buffer.from(JSON.stringify(body));
    },
  };
  const res = {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(key, value) {
      this.headers[key.toLowerCase()] = value;
    },
    end(chunk) {
      if (chunk !== undefined) this.body += String(chunk);
    },
  };
  await handler(req, res);
  let data = null;
  try {
    data = res.body ? JSON.parse(res.body) : null;
  } catch {
    data = res.body;
  }
  return { status: res.statusCode, data };
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` — ${detail}`}`);
};

let res = await call({ bearer: token() });
check('valid run gets credentials', res.status === 200 && Boolean(res.data.supabase_key), JSON.stringify(res.data).slice(0, 120));
check('returns the configured supabase url', res.data?.supabase_url === MOCK_URL, res.data?.supabase_url);

res = await call({});
check('anonymous -> 401', res.status === 401, String(res.status));

res = await call({ bearer: token({}, { tamper: true }) });
check('tampered signature -> 401', res.status === 401 && /bad signature/.test(res.data.error), res.data.error);

res = await call({ bearer: token({ repository: 'someone/else' }) });
check('other repository -> 401', res.status === 401 && /not allowed/.test(res.data.error), res.data.error);

res = await call({ bearer: token({ ref: 'refs/pull/7/merge', event_name: 'pull_request' }) });
check('fork/PR ref -> 401', res.status === 401, res.data.error);

res = await call({ bearer: token({ event_name: 'push' }) });
check('push event -> 401', res.status === 401 && /not allowed/.test(res.data.error), res.data.error);

res = await call({ bearer: token({ aud: 'somewhere-else' }) });
check('wrong audience -> 401', res.status === 401 && /audience/.test(res.data.error), res.data.error);

const now = Math.floor(Date.now() / 1000);
res = await call({ bearer: token({ iat: now - 7200, exp: now - 3600 }) });
check('expired token -> 401', res.status === 401 && /expired/.test(res.data.error), res.data.error);

res = await call({ method: 'GET', bearer: token() });
check('GET -> 405', res.status === 405, String(res.status));

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
jwks.close();
process.exit(failed ? 1 : 0);
