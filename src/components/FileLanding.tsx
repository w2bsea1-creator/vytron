"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { DownloadIcon } from "./icons";
import MediaPlayer from "./MediaPlayer";
import { copyText, fileUrl, PLAYABLE, saveFile } from "@/lib/client-file";
import { formatBytes, minutesLeft } from "@/lib/format";
import { isActiveStatus, type JobDTO } from "@/lib/types";

type View =
  | { state: "loading" }
  | { state: "gone" }
  | { state: "job"; job: JobDTO; left: number | null };

/**
 * One file on its own page. Opened in a normal browser tab it starts the download
 * by itself; this is where a copied link leads.
 */
export default function FileLanding({ id, ttlMinutes }: { id: string; ttlMinutes: number }) {
  const [view, setView] = useState<View>({ state: "loading" });
  const [playing, setPlaying] = useState(false);
  const [copy, setCopy] = useState<"idle" | "done" | "failed">("idle");
  const started = useRef(false);

  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;

    const load = async () => {
      try {
        const res = await fetch(`/api/jobs/${encodeURIComponent(id)}`, { cache: "no-store" });
        if (stopped) return;
        if (res.status === 404) {
          setView({ state: "gone" });
          return;
        }
        if (res.ok) {
          const data = (await res.json()) as { job: JobDTO; now?: number };
          if (stopped) return;
          const left = minutesLeft(data.job.expiresAt, data.now ?? Date.now());
          setView({ state: "job", job: data.job, left });
          if (data.job.status === "ready" && left !== 0 && !started.current) {
            started.current = true;
            saveFile(data.job.id);
          }
          if (!isActiveStatus(data.job.status)) return; // settled: nothing more to wait for
        }
      } catch {
        /* try again below */
      }
      if (!stopped) timer = window.setTimeout(load, 2000);
    };

    void load();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [id]);

  if (view.state === "loading") {
    return (
      <div aria-busy="true" aria-label="Looking for the file">
        <div className="skel" style={{ height: 34, width: "70%" }} />
        <div className="skel" style={{ height: 16, width: "40%", marginTop: 14 }} />
        <div className="skel" style={{ height: 48, width: 190, marginTop: 24 }} />
      </div>
    );
  }

  const job = view.state === "job" ? view.job : null;
  const ready = job?.status === "ready" && view.state === "job" && view.left !== 0;

  if (!job || (!ready && !isActiveStatus(job.status))) {
    return (
      <>
        <h1>This file isn’t here any more.</h1>
        <p className="landing-note">
          Finished files are deleted from the server after {ttlMinutes} minutes. Fetch the video again and
          it will be ready in a moment.
        </p>
        <div className="landing-actions">
          <Link className="btn btn-dye" href="/">
            Back to Sluice
          </Link>
        </div>
      </>
    );
  }

  if (!ready) {
    return (
      <>
        <h1>{job.title}</h1>
        <p className="landing-meta">
          {job.label} <span aria-hidden="true">→</span> .{job.container}
        </p>
        <p className="landing-note" role="status">
          Still being prepared — {Math.round(job.progress * 100)}%. The download starts on this page as soon
          as the file is ready.
        </p>
      </>
    );
  }

  const left = view.state === "job" ? view.left : null;

  return (
    <>
      <div className="landing-grid">
        {job.thumbnail ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img className="landing-thumb" src={job.thumbnail} alt="" width={640} height={360} referrerPolicy="no-referrer" />
        ) : null}
        <div>
          <h1>{job.title}</h1>
          <p className="landing-meta">
            {job.label} <span aria-hidden="true">→</span> .{job.container} · {formatBytes(job.fileSize)} · kept
            for {left ?? ttlMinutes} more min
          </p>
          <div className="landing-actions">
            <a className="btn btn-dye" href={fileUrl(job.id)} download>
              <DownloadIcon />
              Download file
            </a>
            {PLAYABLE.has(job.container) ? (
              <button
                type="button"
                className="btn btn-line"
                aria-expanded={playing}
                onClick={() => setPlaying((on) => !on)}
              >
                {playing ? "Close player" : "Play here"}
              </button>
            ) : null}
          </div>
          <p className="landing-note">
            The download should start by itself. If it doesn’t, press Download file. Still nothing? This
            window may be restricted —{" "}
            <button
              type="button"
              onClick={async () => setCopy((await copyText(window.location.href)) ? "done" : "failed")}
            >
              {copy === "done" ? "address copied" : "copy this page’s address"}
            </button>{" "}
            and paste it into a new browser tab.
            {copy === "failed" ? " (Copying was blocked — copy it from the address bar instead.)" : ""}
          </p>
        </div>
      </div>

      {playing ? <MediaPlayer id={job.id} kind={job.kind} poster={job.thumbnail} title={job.title} /> : null}

      <Link className="landing-back" href="/">
        ← Download another video
      </Link>
    </>
  );
}
