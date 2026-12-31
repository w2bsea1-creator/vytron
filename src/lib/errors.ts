// Turns raw engine output into something a person can act on.

import { config } from "./config";

export class EngineError extends Error {
  code: string;
  retryable: boolean;
  status: number;

  constructor(code: string, text: string, opts: { retryable?: boolean; status?: number } = {}) {
    super(text);
    this.name = "EngineError";
    this.code = code;
    this.retryable = opts.retryable ?? false;
    this.status = opts.status ?? 422;
  }
}

/**
 * Route bundles each get their own copy of this module, so `instanceof` fails for
 * errors thrown by the shared job manager. Check the shape instead.
 */
export function isEngineError(err: unknown): err is EngineError {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: unknown; code?: unknown; status?: unknown; message?: unknown };
  return (
    e.name === "EngineError" &&
    typeof e.code === "string" &&
    typeof e.status === "number" &&
    typeof e.message === "string"
  );
}

type Rule = { test: RegExp; code: string; text: string; retryable?: boolean; status?: number };

// Order matters: the first match wins.
const RULES: Rule[] = [
  {
    test: /confirm your age|age[- ]restricted|inappropriate for some users/i,
    code: "age",
    text: "This video is age-restricted. It needs a signed-in session, which Sluice doesn’t use.",
  },
  {
    test: /not a bot|Sign in to confirm you/i,
    code: "bot_check",
    text: "YouTube asked this server to sign in before serving the video. That’s a block on the server’s address, not on your link — try again in a few minutes.",
    retryable: true,
    status: 503,
  },
  { test: /Private video|video is private/i, code: "private", text: "This video is private." },
  {
    test: /members[- ]only|Join this channel/i,
    code: "members",
    text: "This video is for channel members only.",
  },
  {
    test: /Premieres in|live event will begin|This live event/i,
    code: "upcoming",
    text: "This premiere or live stream hasn’t started yet.",
  },
  {
    test: /not available in your country|geo.?restrict|blocked it in your country/i,
    code: "geo",
    text: "This video isn’t available in the region this server runs in.",
  },
  {
    test: /Requested format is not available/i,
    code: "format_gone",
    text: "That format is no longer offered for this video. Read the link again and pick from the current list.",
  },
  {
    test: /HTTP Error 429|Too Many Requests/i,
    code: "rate_limited",
    text: "YouTube is rate-limiting this server. Give it a few minutes, then try again.",
    retryable: true,
    status: 503,
  },
  {
    test: /HTTP Error 403/i,
    code: "forbidden",
    text: "YouTube refused the stream request. This usually clears on a second try.",
    retryable: true,
    status: 502,
  },
  {
    test: /No space left on device/i,
    code: "disk",
    text: "The server ran out of disk space for this file.",
    status: 507,
  },
  {
    test: /ffmpeg (is )?not (found|installed)|ffprobe and ffmpeg not found/i,
    code: "ffmpeg",
    text: "ffmpeg is missing on the server, so picture and sound can’t be joined.",
    status: 500,
  },
  {
    test: /Temporary failure in name resolution|getaddrinfo|timed out|Connection reset|Network is unreachable|Unable to download (webpage|API page)/i,
    code: "network",
    text: "The server couldn’t reach YouTube. Try again in a moment.",
    retryable: true,
    status: 502,
  },
  {
    test: /Video unavailable|This video is unavailable|has been removed|account associated with this video has been terminated|copyright (claim|grounds)/i,
    code: "unavailable",
    text: "This video is unavailable — it may have been removed or made private.",
  },
  {
    test: /Incomplete YouTube ID|is not a valid URL|Unsupported URL/i,
    code: "bad_link",
    text: "That link doesn’t point to a video.",
  },
];

function scrub(line: string): string {
  return line
    .replace(/^ERROR:\s*/, "")
    .replace(/^\[[\w:+-]+\]\s*(?:[\w-]{11}:\s*)?/, "")
    .split(config.dataDir)
    .join("")
    .slice(0, 220)
    .trim();
}

export function classify(output: string): EngineError {
  const errors = output.split(/\r?\n/).filter((line) => line.startsWith("ERROR:"));
  const haystack = errors.length ? errors.join("\n") : output;
  for (const rule of RULES) {
    if (rule.test.test(haystack)) {
      return new EngineError(rule.code, rule.text, { retryable: rule.retryable, status: rule.status });
    }
  }
  const last = errors.at(-1);
  const detail = last ? scrub(last) : "";
  return new EngineError(
    "engine",
    detail
      ? `The download engine reported: ${detail}`
      : "The download engine stopped without saying why. Try again.",
    { status: 502 },
  );
}
