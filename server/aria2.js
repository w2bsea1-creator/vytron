/**
 * Minimal aria2 JSON-RPC client.
 *
 * Vytron runs one aria2c daemon in RPC mode and drives every direct/torrent
 * download through it. That gives exact byte counters, live speed, connection
 * counts, pause/unpause and resumable sessions — everything the CLI readout
 * only approximates by scraping.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import net from 'node:net';

export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

export class Aria2 {
  constructor({ bin, dir, sessionFile, log = () => {}, connections = 16, maxConcurrent = 4 }) {
    this.bin = bin;
    this.dir = dir;
    this.sessionFile = sessionFile;
    this.log = log;
    this.connections = connections;
    this.maxConcurrent = maxConcurrent;
    this.proc = null;
    this.port = null;
    this.secret = randomBytes(16).toString('hex');
    this.starting = null;
    this.rpcId = 0;
  }

  get endpoint() {
    return this.port ? `http://127.0.0.1:${this.port}/jsonrpc` : null;
  }

  get alive() {
    return Boolean(this.proc && this.proc.exitCode === null && this.port);
  }

  async start() {
    if (this.alive) return this;
    if (this.starting) return this.starting;

    this.starting = (async () => {
      this.port = await freePort();
      const args = [
        '--enable-rpc',
        '--rpc-listen-all=false',
        `--rpc-listen-port=${this.port}`,
        `--rpc-secret=${this.secret}`,
        '--rpc-max-request-size=16M',
        `--dir=${this.dir}`,
        '--continue=true',
        '--file-allocation=none',
        `--max-concurrent-downloads=${this.maxConcurrent}`,
        `--max-connection-per-server=${this.connections}`,
        `--split=${this.connections}`,
        '--min-split-size=1M',
        '--auto-file-renaming=true',
        '--allow-overwrite=false',
        '--check-integrity=true',
        '--follow-torrent=true',
        '--bt-enable-lpd=false',
        '--enable-dht=true',
        '--bt-max-peers=200',
        '--summary-interval=0',
        '--console-log-level=warn',
        '--quiet=true',
        '--retry-wait=3',
        '--max-tries=5',
        '--timeout=30',
        '--connect-timeout=15',
        '--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
        `--save-session=${this.sessionFile}`,
        '--save-session-interval=30',
        '--input-file=/dev/null',
        '--pause-metadata=false',
      ];

      this.log('aria2c ', `starting RPC daemon on 127.0.0.1:${this.port}`);
      this.proc = spawn(this.bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });

      const strip = (chunk) =>
        chunk
          .toString()
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
          .slice(-3);

      this.proc.stdout.on('data', (chunk) => strip(chunk).forEach((line) => this.log('aria2c ', line)));
      this.proc.stderr.on('data', (chunk) => strip(chunk).forEach((line) => this.log('aria2c ', line)));
      this.proc.on('exit', (code, signal) => {
        this.port = null;
        this.log('aria2c ', `daemon exited (code=${code} signal=${signal})`);
      });

      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        try {
          const version = await this.call('aria2.getVersion', [], 2_000);
          this.log('aria2c ', `ready — aria2 ${version?.version || 'unknown'}`);
          return this;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
      throw new Error('aria2c RPC daemon did not become ready in time');
    })();

    try {
      return await this.starting;
    } finally {
      this.starting = null;
    }
  }

  async call(method, params = [], timeout = 15_000) {
    return this.post(method, [`token:${this.secret}`, ...params], timeout);
  }

  /** Raw JSON-RPC POST — no token injected (system.multicall carries its own). */
  async post(method, params, timeout = 15_000) {
    if (!this.port) throw new Error('aria2 RPC is not running');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetch(`http://127.0.0.1:${this.port}/jsonrpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: String(++this.rpcId),
          method,
          params,
        }),
        signal: controller.signal,
      });
      const json = await res.json();
      if (json.error) throw new Error(json.error.message || 'aria2 RPC error');
      return json.result;
    } finally {
      clearTimeout(timer);
    }
  }

  addUri(urls, options = {}) {
    return this.call('aria2.addUri', [urls, options]);
  }

  addTorrent(base64Torrent, uris = [], options = {}) {
    return this.call('aria2.addTorrent', [base64Torrent, uris, options]);
  }

  tellStatus(gid, keys) {
    return this.call('aria2.tellStatus', keys ? [gid, keys] : [gid]);
  }

  /** tellStatus for many gids in one round trip (skips failures). */
  async tellMany(gids, keys) {
    if (!gids.length) return [];
    // system.multicall requires the auth token inside every sub-request.
    const calls = gids.map((gid) => ({
      methodName: 'aria2.tellStatus',
      params: [`token:${this.secret}`, gid, keys],
    }));
    const raw = await this.post('system.multicall', [calls]);
    const out = [];
    raw.forEach((entry, index) => {
      const value = Array.isArray(entry) ? entry[0] : entry;
      const failed = value && typeof value === 'object' && typeof value.code === 'number';
      out.push({
        gid: gids[index],
        status: failed ? null : value,
        error: failed ? value.message : null,
      });
    });
    return out;
  }

  getGlobalStat() {
    return this.call('aria2.getGlobalStat', []);
  }

  pause(gid) {
    return this.call('aria2.forcePause', [gid]);
  }

  unpause(gid) {
    return this.call('aria2.unpause', [gid]);
  }

  remove(gid) {
    return this.call('aria2.forceRemove', [gid]);
  }

  removeResult(gid) {
    return this.call('aria2.removeDownloadResult', [gid]);
  }

  changeGlobalOption(options) {
    return this.call('aria2.changeGlobalOption', [options]);
  }

  async stop() {
    try {
      if (this.port) await this.call('aria2.shutdown', [], 3_000);
    } catch {
      /* ignore */
    }
    if (this.proc && this.proc.exitCode === null) this.proc.kill('SIGTERM');
    this.proc = null;
    this.port = null;
  }
}
