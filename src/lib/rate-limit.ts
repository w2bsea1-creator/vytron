// Token buckets, held in memory. Enough to stop one client from flooding the queue.

type Bucket = { tokens: number; at: number };

const holder = globalThis as typeof globalThis & { __sluiceBuckets?: Map<string, Bucket> };
const buckets = (holder.__sluiceBuckets ??= new Map<string, Bucket>());

export function take(
  key: string,
  capacity: number,
  refillPerMinute: number,
): { ok: boolean; retryAfter: number } {
  const now = Date.now();
  if (buckets.size > 5000) {
    for (const [name, bucket] of buckets) {
      if (now - bucket.at > 10 * 60_000) buckets.delete(name);
    }
  }
  const bucket = buckets.get(key) ?? { tokens: capacity, at: now };
  bucket.tokens = Math.min(capacity, bucket.tokens + ((now - bucket.at) / 60_000) * refillPerMinute);
  bucket.at = now;
  buckets.set(key, bucket);
  if (bucket.tokens < 1) {
    return { ok: false, retryAfter: Math.max(1, Math.ceil(((1 - bucket.tokens) / refillPerMinute) * 60)) };
  }
  bucket.tokens -= 1;
  return { ok: true, retryAfter: 0 };
}
