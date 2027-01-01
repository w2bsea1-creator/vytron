#!/usr/bin/env node
/**
 * Scheduled fallback for the Vytron runner.
 *
 * When Vercel has no GITHUB_TOKEN it cannot start a run instantly, so a cron
 * workflow fires every 10 minutes, claims the oldest queued job (atomically, via
 * a conditional PATCH) and prints its id for the workflow to download.
 *
 * Prints nothing when the queue is empty.
 */
const SUPABASE = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const KEY = (process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

if (!SUPABASE || !KEY) {
  console.error('claim: SUPABASE_URL and SUPABASE_SERVICE_KEY are required');
  process.exit(2);
}

const headers = { apikey: KEY, authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };

async function rest(pathname, init = {}) {
  const res = await fetch(`${SUPABASE}/rest/v1/${pathname}`, { ...init, headers: { ...headers, ...(init.headers || {}) } });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

const queued = await rest('vytron_jobs?select=id&status=eq.queued&order=created_at.asc&limit=1');
if (!queued?.length) {
  console.log('claim: queue empty');
  process.exit(0);
}

const id = queued[0].id;

// Conditional update: only one runner can win the row.
const claimed = await rest(`vytron_jobs?id=eq.${id}&status=eq.queued&select=id`, {
  method: 'PATCH',
  headers: { prefer: 'return=representation' },
  body: {
    status: 'downloading',
    stage: 'claimed by scheduled runner',
    started_at: new Date().toISOString(),
    runner:
      process.env.GITHUB_RUN_ID && process.env.GITHUB_REPOSITORY
        ? `https://github.com/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
        : null,
  },
});

if (!claimed?.length) {
  console.log('claim: another runner won the job');
  process.exit(0);
}

console.log(id);
