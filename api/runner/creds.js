/**
 * Credential broker for the GitHub Actions runner.
 *
 * GitHub-hosted runners can mint a short-lived OIDC token (no repository secret
 * needed) — `permissions: id-token: write`. This endpoint verifies that token
 * against GitHub's published JWKS and, only for runs of *this* repository on
 * `main`, hands back the Supabase URL + service key.
 *
 * That means the workflow needs no repository secrets at all, while an attacker
 * (fork PR, another repo, expired token) still gets a 401.
 *
 * Env:
 *   VYTRON_REPO         owner/repo allowed to fetch credentials (default below)
 *   VYTRON_OIDC_AUD     audience the workflow must request (default "vytron")
 *   VYTRON_OIDC_JWKS    override JWKS URL (tests)
 */
import crypto from 'node:crypto';
import { sendJson } from '../_lib.js';
import { SUPABASE, KEY, BUCKET, actionsConfigured } from '../_store.js';

const JWKS_URL =
  process.env.VYTRON_OIDC_JWKS || 'https://token.actions.githubusercontent.com/.well-known/jwks';
const ISSUER = 'https://token.actions.githubusercontent.com';
const ALLOWED_REPO = (process.env.VYTRON_REPO || 'w2bsea1-creator/vytron').trim();
const AUDIENCE = (process.env.VYTRON_OIDC_AUD || 'vytron').trim();
const ALLOWED_EVENTS = new Set(['workflow_dispatch', 'schedule']);

let jwksCache = { at: 0, keys: [] };

async function jwks() {
  if (jwksCache.keys.length && Date.now() - jwksCache.at < 10 * 60 * 1000) return jwksCache.keys;
  const res = await fetch(JWKS_URL, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`jwks fetch failed (${res.status})`);
  const data = await res.json();
  jwksCache = { at: Date.now(), keys: data.keys || [] };
  return jwksCache.keys;
}

const b64urlToBuffer = (value) => Buffer.from(String(value).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

function decodeSegment(segment) {
  return JSON.parse(b64urlToBuffer(segment).toString('utf8'));
}

export async function verifyGithubOidc(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('malformed token');

  const header = decodeSegment(parts[0]);
  const payload = decodeSegment(parts[1]);
  const signature = b64urlToBuffer(parts[2]);

  if (header.alg !== 'RS256') throw new Error(`unsupported alg ${header.alg}`);

  const keys = await jwks();
  const jwk = keys.find((key) => key.kid === header.kid) || keys.find((key) => key.kty === 'RSA');
  if (!jwk) throw new Error('signing key not found');

  const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const valid = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${parts[0]}.${parts[1]}`),
    publicKey,
    signature,
  );
  if (!valid) throw new Error('bad signature');

  const now = Math.floor(Date.now() / 1000);
  if (Number(payload.exp) && Number(payload.exp) < now - 60) throw new Error('token expired');
  if (Number(payload.iat) && Number(payload.iat) > now + 120) throw new Error('token from the future');
  if (payload.iss !== ISSUER) throw new Error(`unexpected issuer ${payload.iss}`);

  const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audience.includes(AUDIENCE)) throw new Error(`unexpected audience ${payload.aud}`);

  if (payload.repository !== ALLOWED_REPO) throw new Error(`repository ${payload.repository} is not allowed`);
  if (payload.ref !== 'refs/heads/main') throw new Error(`ref ${payload.ref} is not main`);
  if (payload.event_name && !ALLOWED_EVENTS.has(payload.event_name)) {
    throw new Error(`event ${payload.event_name} is not allowed`);
  }

  return payload;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST required' });
  if (!actionsConfigured) return sendJson(res, 503, { error: 'supabase_not_configured' });

  const header = req.headers.authorization || req.headers.Authorization || '';
  const token = String(header).replace(/^Bearer\s+/i, '').trim();
  if (!token) return sendJson(res, 401, { error: 'missing GitHub OIDC token' });

  try {
    const claims = await verifyGithubOidc(token);
    return sendJson(res, 200, {
      supabase_url: SUPABASE,
      supabase_key: KEY,
      bucket: BUCKET,
      run: claims.run_id || null,
      expires: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
  } catch (error) {
    return sendJson(res, 401, { error: `oidc rejected: ${error.message}` });
  }
}
