/**
 * Tool discovery + bootstrap.
 *
 * Vytron drives three external binaries:
 *   - aria2c : multi-connection HTTP/FTP + BitTorrent engine
 *   - yt-dlp : 1750+ site extractors (the "1800+ websites" part)
 *   - ffmpeg : muxing / audio extraction
 *
 * Binaries are looked up in ./bin, ~/.local/bin and the usual system paths so
 * the app works whether the tools were installed by the bootstrap script, by a
 * distro package manager, or dropped in manually.
 */
import { spawn } from 'node:child_process';
import { access, constants, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const HOME = os.homedir();

const SEARCH_DIRS = [
  path.join(ROOT, 'bin'),
  path.join(HOME, '.local', 'bin'),
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/snap/bin',
  '/opt/homebrew/bin',
];

export const TOOL_SPECS = {
  aria2c: { names: ['aria2c'], versionArgs: ['--version'], required: true },
  ytdlp: { names: ['yt-dlp', 'yt-dlp_linux', 'youtube-dl'], versionArgs: ['--version'], required: true },
  ffmpeg: { names: ['ffmpeg'], versionArgs: ['-version'], required: false },
};

async function isExecutable(p) {
  try {
    await access(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve an absolute path for one of the specs above. */
export async function findBinary(key) {
  const spec = TOOL_SPECS[key];
  if (!spec) throw new Error(`Unknown tool: ${key}`);

  const fromPath = (process.env.PATH || '')
    .split(path.delimiter)
    .filter(Boolean);
  const dirs = [...new Set([...SEARCH_DIRS, ...fromPath])];

  for (const dir of dirs) {
    for (const name of spec.names) {
      const candidate = path.join(dir, name);
      if (await isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

/** Run a binary and collect stdout (never uses a shell). */
export function run(bin, args, { timeout = 60_000, cwd, env } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawn(bin, args, {
        cwd,
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: String(error?.message || error) });
      return;
    }

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, timeout);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      if (stdout.length > 4_000_000) stdout = stdout.slice(-2_000_000);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 1_000_000) stderr = stderr.slice(-500_000);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}${error.message}` });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, signal, stdout, stderr });
    });
  });
}

export async function toolVersions(tools) {
  const versions = {};

  if (tools.aria2c) {
    const out = await run(tools.aria2c, ['--version'], { timeout: 10_000 });
    const match = out.stdout.match(/aria2 version ([^\s]+)/i);
    const features = out.stdout.match(/Enabled Features:\s*(.+)/i);
    versions.aria2c = match ? match[1] : 'unknown';
    versions.aria2cFeatures = features ? features[1].trim() : '';
  }
  if (tools.ytdlp) {
    const out = await run(tools.ytdlp, ['--version'], { timeout: 20_000 });
    versions.ytdlp = (out.stdout.trim() || out.stderr.trim() || 'unknown').split('\n')[0];
  }
  if (tools.ffmpeg) {
    const out = await run(tools.ffmpeg, ['-version'], { timeout: 10_000 });
    const match = out.stdout.match(/ffmpeg version ([^\s]+)/i);
    versions.ffmpeg = match ? match[1] : 'unknown';
  }
  return versions;
}

let bootstrapPromise = null;

/** Run scripts/install-tools.sh once, at most once per process. */
async function bootstrapTools(log) {
  if (bootstrapPromise) return bootstrapPromise;
  bootstrapPromise = (async () => {
    const script = path.join(ROOT, 'scripts', 'install-tools.sh');
    log?.('Setup  ', 'tools missing — running scripts/install-tools.sh (first run only)');
    const result = await run('bash', [script], { timeout: 900_000 });
    if (result.code !== 0) {
      log?.('Setup  ', `installer exited with code ${result.code}`);
    }
    const noise = `${result.stdout}\n${result.stderr}`.trim().split('\n').filter(Boolean).slice(-6);
    for (const line of noise) log?.('Setup  ', line);
    return result.code === 0;
  })();
  return bootstrapPromise;
}

/**
 * Resolve every tool, bootstrapping once if a required one is missing.
 * Returns { tools, versions, missing, ready }.
 */
export async function resolveTools({ log, autoInstall = process.env.VYTRON_NO_INSTALL !== '1' } = {}) {
  const collect = async () => {
    const tools = {};
    for (const key of Object.keys(TOOL_SPECS)) tools[key] = await findBinary(key);
    return tools;
  };

  let tools = await collect();
  const missingRequired = Object.entries(TOOL_SPECS)
    .filter(([key, spec]) => spec.required && !tools[key])
    .map(([key]) => key);

  if (missingRequired.length && autoInstall) {
    await bootstrapTools(log);
    tools = await collect();
  }

  const versions = await toolVersions(tools);
  const missing = Object.entries(tools)
    .filter(([, value]) => !value)
    .map(([key]) => key);

  return {
    tools,
    versions,
    missing,
    ready: Boolean(tools.aria2c && tools.ytdlp),
  };
}

export async function ensureDirs(dirs) {
  await Promise.all(dirs.map((dir) => mkdir(dir, { recursive: true })));
}
