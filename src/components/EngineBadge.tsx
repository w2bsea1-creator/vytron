"use client";

import { useEffect, useState } from "react";
import type { EngineStatus } from "@/lib/types";

/** Header readout: is the pipeline ready, and what is it running on. */
export default function EngineBadge() {
  const [status, setStatus] = useState<EngineStatus | null>(null);

  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;

    const load = async () => {
      let delay = 5000;
      try {
        const res = await fetch("/api/engine", { cache: "no-store" });
        if (res.ok) {
          const data = (await res.json()) as EngineStatus;
          if (stopped) return;
          setStatus(data);
          if (data.state === "ready") return;
          delay = 2500;
        }
      } catch {
        /* try again shortly */
      }
      if (!stopped) timer = window.setTimeout(load, delay);
    };

    void load();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, []);

  const state = status?.state ?? "preparing";
  const text =
    state === "ready" ? "Engine ready" : state === "preparing" ? "Preparing engine…" : "Engine unavailable";

  return (
    <p className="engine" data-state={state} role="status">
      <span className="engine-dot" aria-hidden="true" />
      <span>{text}</span>
      {state === "ready" && status?.version ? (
        <span className="engine-ver">
          · yt-dlp {status.version}
          {status.ffmpeg ? ` · ffmpeg ${status.ffmpeg}` : ""}
        </span>
      ) : null}
    </p>
  );
}
