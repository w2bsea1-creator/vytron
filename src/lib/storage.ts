import fs from "node:fs";
import fsp from "node:fs/promises";

const BUCKET = "sluice";
const MAX_ATTEMPTS = 3;

const MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".opus": "audio/ogg",
};

export function contentType(name: string): string {
  const ext = name.slice(name.lastIndexOf(".")).toLowerCase();
  return MIME[ext] ?? "application/octet-stream";
}

function credentials(): { url: string; key: string } | null {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return { url: url.replace(/\/$/, ""), key };
}

export function storageConfigured(): boolean {
  return credentials() !== null;
}

/** A key is derived from the unguessable job id, never from the video title. */
export function storageKey(id: string, extension: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(id) || !/^[a-z0-9]+$/i.test(extension)) {
    throw new Error("Invalid storage object name");
  }
  return `${id}/media.${extension.toLowerCase()}`;
}

function objectPath(key: string, authenticated = false, sign = false): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(key) || key.includes("..")) {
    throw new Error("Invalid storage object key");
  }
  const encoded = key.split("/").map(encodeURIComponent).join("/");
  const mode = sign ? "sign/" : authenticated ? "authenticated/" : "";
  return `/storage/v1/object/${mode}${BUCKET}/${encoded}`;
}

function authHeaders(): Record<string, string> {
  const auth = credentials();
  if (!auth) throw new Error("Supabase storage is not configured");
  return { Authorization: `Bearer ${auth.key}`, apikey: auth.key };
}

function storageUrl(key: string, authenticated = false): string {
  const auth = credentials();
  if (!auth) throw new Error("Supabase storage is not configured");
  return `${auth.url}${objectPath(key, authenticated)}`;
}

async function errorText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 1200);
  } catch {
    return "";
  }
}

/** Upload a completed file before the job is allowed to become ready. */
export async function uploadFile(key: string, file: string): Promise<void> {
  const stat = await fsp.stat(file);
  if (!stat.isFile() || stat.size <= 0) throw new Error("The completed file is empty");
  const url = storageUrl(key);
  const headers = {
    ...authHeaders(),
    "Content-Type": contentType(file),
    "Content-Length": String(stat.size),
    "x-upsert": "true",
  };
  let lastError = "Storage upload failed";

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    let retryable = true;
    try {
      // A new stream is required for every retry; a consumed request body cannot
      // be rewound. Vercel's Node fetch needs duplex for a streaming request.
      const body = fs.createReadStream(file);
      const init = {
        method: "POST",
        headers,
        body: body as unknown as BodyInit,
        duplex: "half",
        signal: AbortSignal.timeout(240_000),
      } as RequestInit & { duplex: "half" };
      const res = await fetch(url, init);
      const error = res.ok ? "" : await errorText(res);
      if (res.ok) {
        await res.body?.cancel();
        return;
      }
      lastError = `Storage upload returned HTTP ${res.status}${error ? `: ${error}` : ""}`;
      retryable = res.status === 429 || res.status >= 500;
      if (!retryable) throw new Error(lastError);
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (!retryable) throw err;
    }
    if (attempt + 1 < MAX_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
  }
  throw new Error(lastError);
}

/** Delete an object during cancellation, expiry, or cleanup. Missing is fine. */
export async function deleteFile(key: string): Promise<void> {
  const res = await fetch(storageUrl(key), { method: "DELETE", headers: authHeaders() });
  if (res.ok || res.status === 404) {
    await res.body?.cancel();
    return;
  }
  throw new Error(`Storage delete returned HTTP ${res.status}: ${await errorText(res)}`);
}

/** Create a short-lived URL for the private object without exposing the service key. */
export async function createSignedUrl(key: string, expiresIn = 3600): Promise<string> {
  const auth = credentials();
  if (!auth) throw new Error("Supabase storage is not configured");
  const res = await fetch(`${auth.url}${objectPath(key, false, true)}`, {
    method: "POST",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ expiresIn }),
  });
  const text = await res.text();
  let data: { signedURL?: string; signedUrl?: string } = {};
  try {
    data = JSON.parse(text) as { signedURL?: string; signedUrl?: string };
  } catch {
    // The status check below gives a useful error without logging the response.
  }
  const signed = data.signedURL ?? data.signedUrl;
  if (!res.ok || !signed) throw new Error(`Storage signing returned HTTP ${res.status}`);
  const base = new URL(auth.url);
  if (/^https?:\/\//i.test(signed)) {
    const absolute = new URL(signed);
    if (absolute.origin !== base.origin) throw new Error("Storage returned a cross-origin signed URL");
    return absolute.toString();
  }
  // The REST endpoint returns /object/sign/... relative to the Storage API,
  // not to the project host. Add /storage/v1 exactly once before redirecting.
  const path = signed.startsWith("/") ? signed : `/${signed}`;
  const prefixed = path.startsWith("/storage/v1/") ? path : `/storage/v1${path}`;
  return new URL(prefixed, base).toString();
}
