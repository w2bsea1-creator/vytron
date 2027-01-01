/**
 * Supported-sites catalogue.
 *
 * The list is generated from the installed yt-dlp binary itself
 * (`yt-dlp --list-extractors`), so the number on the dashboard is always the
 * real, live capability of the extractor engine instead of a hard-coded claim.
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { run } from './tools.js';

const CACHE_TTL_MS = 12 * 60 * 60 * 1000;

/** Group extractors that share a namespace (`youtube:tab` -> `youtube`). */
function namespaceOf(name) {
  const base = name.split(':')[0];
  return base.replace(/^(generic|extractor)$/i, 'generic');
}

let cache = { at: 0, data: null };

export async function loadSites({ ytdlp, cacheFile, log = () => {}, force = false }) {
  if (!force && cache.data && Date.now() - cache.at < CACHE_TTL_MS) return cache.data;

  if (!force && cacheFile) {
    try {
      const cached = JSON.parse(await readFile(cacheFile, 'utf8'));
      if (cached?.extractors?.length && Date.now() - new Date(cached.generatedAt).getTime() < CACHE_TTL_MS) {
        cache = { at: Date.now(), data: cached };
        return cached;
      }
    } catch {
      /* no cache yet */
    }
  }

  if (!ytdlp) {
    const fallback = { count: 0, namespaces: [], extractors: [], generatedAt: new Date().toISOString(), error: 'yt-dlp not available' };
    cache = { at: Date.now(), data: fallback };
    return fallback;
  }

  const result = await run(ytdlp, ['--list-extractors'], { timeout: 120_000 });

  // yt-dlp annotates known-broken extractors with " (CURRENTLY BROKEN)"; keep the
  // name, remember the flag so the UI can be honest about it.
  const names = new Set();
  const broken = new Set();
  for (const raw of result.stdout.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const match = /^(.+?)(\s+\(CURRENTLY BROKEN\))?$/i.exec(line);
    const name = (match?.[1] || line).trim();
    if (!name || name.startsWith('[') || /\s/.test(name)) continue;
    names.add(name);
    if (match?.[2]) broken.add(name);
  }

  const extractors = [...names].sort((a, b) => a.localeCompare(b));

  const groups = new Map();
  for (const name of extractors) {
    const ns = namespaceOf(name);
    groups.set(ns, (groups.get(ns) || 0) + 1);
  }

  const data = {
    count: extractors.length,
    // Namespaces with the most variants lead: they cover the biggest services.
    namespaces: [...groups.entries()]
      .map(([name, total]) => ({ name, total }))
      .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name)),
    extractors,
    broken: [...broken].sort((a, b) => a.localeCompare(b)),
    generatedAt: new Date().toISOString(),
  };

  cache = { at: Date.now(), data };

  if (cacheFile) {
    try {
      await mkdir(path.dirname(cacheFile), { recursive: true });
      await writeFile(cacheFile, JSON.stringify(data), 'utf8');
    } catch (error) {
      log('sites  ', `could not write cache: ${error.message}`);
    }
  }

  log('sites  ', `${data.count} extractors across ${data.namespaces.length} site families`);
  return data;
}
