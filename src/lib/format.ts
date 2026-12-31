// Display formatting shared by server labels and client UI.

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return "size unknown";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit <= 1 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

/** "412 MB of 1.21 GB" without repeating the unit when it matches. */
export function formatPair(done: number, total: number | null): string {
  if (!total || total <= 0) return formatBytes(done);
  const a = formatBytes(Math.min(done, total));
  const b = formatBytes(total);
  const unitA = a.split(" ")[1];
  const unitB = b.split(" ")[1];
  return unitA === unitB ? `${a.split(" ")[0]} / ${b}` : `${a} / ${b}`;
}

export function formatClock(totalSeconds: number | null | undefined): string {
  if (totalSeconds == null || !Number.isFinite(totalSeconds) || totalSeconds < 0) return "–";
  const s = Math.round(totalSeconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

export function formatSpeed(bytesPerSecond: number | null | undefined): string | null {
  if (bytesPerSecond == null || !Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return null;
  return `${formatBytes(bytesPerSecond)}/s`;
}

export function tierBadge(tier: number): string {
  if (tier >= 4320) return "8K";
  if (tier >= 2160) return "4K";
  if (tier >= 1440) return "QHD";
  if (tier >= 1080) return "Full HD";
  if (tier >= 720) return "HD";
  return "";
}

export function minutesLeft(until: number | null, now: number): number | null {
  if (!until) return null;
  return Math.max(0, Math.ceil((until - now) / 60_000));
}
