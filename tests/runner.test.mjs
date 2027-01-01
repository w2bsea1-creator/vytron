/**
 * End-to-end test of scripts/runner.mjs with no Supabase environment variables:
 * OIDC mint -> /api/runner/creds broker -> claim oldest queued job -> yt-dlp
 * download -> storage upload -> job complete.
 *
 *   node tests/runner.test.mjs        (needs yt-dlp on PATH)
 */
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createReadStream, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { state, MOCK_URL, STORE_DIR } from './mock-supabase.mjs';

const OIDC_PORT = 9095;
const BROKER_PORT = 9096;
const FILE_PORT = 9098;
const work = await mkdtemp(path.join(os.tmpdir(), 'vytron-run-'));
const media = path.join(work, 'media');
mkdirSync(media, { recursive: true });

const payload = Buffer.alloc(384 * 1024, 'vytron-runner-test\n');
writeFileSync(path.join(media, 'clip.bin'), payload);

const oidc = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ value: 'oidc-token-abc' }));
});
const broker = http.createServer((req, res) => {
  if (req.url !== '/api/runner/creds') return res.writeHead(404).end();
  broker.auth = req.headers.authorization || null;
  broker.calls += 1;
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ supabase_url: MOCK_URL, supabase_key: 'test-key', bucket: 'vytron' }));
});
broker.calls = 0;
broker.auth = null;

const files = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': payload.length });
  createReadStream(path.join(media, 'clip.bin')).pipe(res);
});

await Promise.all([
  new Promise((resolve) => oidc.listen(OIDC_PORT, '127.0.0.1', resolve)),
  new Promise((resolve) => broker.listen(BROKER_PORT, '127.0.0.1', resolve)),
  new Promise((resolve) => files.listen(FILE_PORT, '127.0.0.1', resolve)),
]);

// A saved cookie jar must be attached to media jobs.
state.vytron_settings[0].cookies = '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t1799999999\tSID\tsecret\n';

const jobId = crypto.randomUUID();
state.vytron_jobs.push({
  id: jobId,
  created_at: new Date().toISOString(),
  url: `http://127.0.0.1:${FILE_PORT}/clip.bin`,
  kind: 'media',
  status: 'queued',
  options: { mode: 'video', quality: 'best', turbo: false },
  progress: { percent: 0 },
  log_tail: [],
});

const env = {
  ...process.env,
  ACTIONS_ID_TOKEN_REQUEST_URL: `http://127.0.0.1:${OIDC_PORT}/token`,
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token',
  VYTRON_API_BASE: `http://127.0.0.1:${BROKER_PORT}`,
  VYTRON_WORKDIR: path.join(work, 'run'),
  GITHUB_RUN_ID: '9876',
  GITHUB_REPOSITORY: 'w2bsea1-creator/vytron',
};
delete env.SUPABASE_URL;
delete env.SUPABASE_SERVICE_KEY;
delete env.JOB_ID;

const child = spawn(process.execPath, ['scripts/runner.mjs'], { stdio: ['ignore', 'pipe', 'pipe'], env });
let out = '';
child.stdout.on('data', (chunk) => {
  out += chunk;
});
child.stderr.on('data', (chunk) => {
  out += chunk;
});
const code = await new Promise((resolve) => child.on('close', resolve));

const job = state.vytron_jobs.find((row) => row.id === jobId);
const uploaded = (await readdir(STORE_DIR, { recursive: true }).catch(() => [])).filter((entry) =>
  String(entry).includes(jobId),
);

const checks = [
  ['runner exits 0', code === 0],
  ['broker called once', broker.calls === 1],
  ['broker saw the OIDC bearer token', broker.auth === 'Bearer oidc-token-abc'],
  ['job claimed and completed', job.status === 'complete'],
  ['file row recorded', state.vytron_files.length === 1],
  ['uploaded size matches', job.file?.size === payload.length],
  ['storage object written', uploaded.length > 0],
  ['run url recorded', String(job.runner || '').includes('actions/runs/9876')],
  ['saved cookies were used', /using cookies \(\d+ bytes\)/.test(out)],
];

let failed = 0;
for (const [name, ok] of checks) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failed += 1;
}
if (failed) console.log(out.split('\n').slice(-12).join('\n'));

oidc.close();
broker.close();
files.close();
await rm(work, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
