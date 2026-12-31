// Link parsing shared by the browser (instant feedback) and the server (the real gate).
// The server never hands a user string to the engine: it extracts the 11-character
// id and rebuilds a canonical URL from it.

const ID = /^[A-Za-z0-9_-]{11}$/;

const HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
  "www.youtu.be",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
]);

function toUrl(input: string): URL | null {
  const raw = input.trim();
  if (!raw || raw.length > 2048 || /\s/.test(raw)) return null;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

export function parseYouTubeId(input: string): string | null {
  const raw = input.trim();
  if (ID.test(raw)) return raw;
  const url = toUrl(raw);
  if (!url) return null;
  const host = url.hostname.toLowerCase();
  if (!HOSTS.has(host)) return null;

  const parts = url.pathname.split("/").filter(Boolean);
  let id: string | null = null;
  if (host.endsWith("youtu.be")) {
    id = parts[0] ?? null;
  } else if (parts[0] === "watch") {
    id = url.searchParams.get("v");
  } else if (parts[0] && ["shorts", "embed", "live", "v", "e"].includes(parts[0])) {
    id = parts[1] ?? null;
  }
  return id && ID.test(id) ? id : null;
}

/** A specific sentence for a link we can't use. */
export function explainBadLink(input: string): string {
  const url = toUrl(input);
  if (!url) return "That isn’t a link. Paste the address of a YouTube video.";
  const host = url.hostname.toLowerCase();
  if (!HOSTS.has(host)) return "Sluice only reads YouTube links — youtube.com or youtu.be.";
  const first = url.pathname.split("/").filter(Boolean)[0] ?? "";
  if (first === "playlist") return "That’s a playlist. Open one video from it and paste that link instead.";
  if (first.startsWith("@") || ["channel", "c", "user"].includes(first))
    return "That’s a channel page. Open a video and paste its link instead.";
  if (first === "results") return "That’s a search page. Open a video and paste its link instead.";
  return "That link doesn’t point to a single video. Paste a watch, youtu.be or Shorts link.";
}

export function canonicalUrl(id: string): string {
  return `https://www.youtube.com/watch?v=${id}`;
}
