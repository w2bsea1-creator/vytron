// Browser-side helpers for getting a finished file onto the device — including the
// routes that still work when the app is shown inside a frame that blocks downloads.

/** Containers a browser can play directly. */
export const PLAYABLE = new Set(["mp4", "webm", "m4a", "mp3", "opus"]);

export function fileUrl(id: string): string {
  return `/api/jobs/${id}/file`;
}

/** A small page that presents one file and starts its download: the address to copy or share. */
export function landingPath(id: string): string {
  return `/get/${id}`;
}

/** True when the app is shown inside another page (a preview pane, an embed). */
export function isEmbedded(): boolean {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

/** Hand the file to the browser's download manager. */
export function saveFile(id: string): void {
  const link = document.createElement("a");
  link.href = fileUrl(id);
  link.download = "";
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/**
 * Copy text to the clipboard. Embedded frames are often denied the Clipboard API,
 * so fall back to the older selection-based copy, which only needs a click.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    /* denied or unsupported: try the older way */
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "0";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, text.length);
    const copied = document.execCommand("copy");
    area.remove();
    return copied;
  } catch {
    return false;
  }
}
