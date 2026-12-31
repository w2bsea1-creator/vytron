"use client";

import { useEffect, useRef, useState } from "react";
import { AlertIcon, DownloadIcon } from "./icons";
import MediaPlayer from "./MediaPlayer";
import { copyText, fileUrl, landingPath, PLAYABLE } from "@/lib/client-file";
import { formatBytes, formatClock, formatPair, formatSpeed, minutesLeft } from "@/lib/format";
import { isActiveStatus, type JobDTO, type StreamProgress } from "@/lib/types";

type Props = {
  job: JobDTO;
  ttlMinutes: number;
  /** Server clock minus device clock, in ms. */
  clockOffset: number;
  busy: boolean;
  onDiscard: (job: JobDTO) => void;
  onRetry: (job: JobDTO) => void;
  /** The person went for the file, so the "ready" bar can stand down. */
  onSaved: (job: JobDTO) => void;
};

function fraction(stream: StreamProgress | null, settled: boolean): number {
  if (settled) return 1;
  if (!stream) return 0;
  if (stream.finished) return 1;
  return stream.total && stream.total > 0 ? Math.min(1, stream.done / stream.total) : 0;
}

function streamText(stream: StreamProgress | null, settled: boolean, queued: boolean): string {
  if (settled || stream?.finished) return stream?.total ? formatBytes(stream.total) : "done";
  if (!stream) return queued ? "in line" : "waiting";
  return formatPair(stream.done, stream.total);
}

/**
 * The transfer drawn as what it is: a picture stream and a sound stream running
 * into a join, and one file running out. Each line fills as its bytes arrive.
 */
function Confluence({ job }: { job: JobDTO }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      const next = Math.round(entries[0]?.contentRect.width ?? 0);
      setWidth((prev) => (prev === next ? prev : next));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const settled = job.status === "processing" || job.status === "ready";
  const queued = job.status === "queued";
  const dual = job.kind === "video" && job.dual;
  const lead = job.kind === "audio" ? job.audio : job.video;
  const leadPct = Math.round(fraction(lead, settled) * 100);
  const soundPct = Math.round(fraction(job.audio, settled) * 100);
  const ready = job.status === "ready";
  const pulling = job.status === "downloading";

  const top = 12;
  const mid = 28;
  const bottom = 44;
  const join = Math.min(Math.max(width * 0.7, 120), Math.max(width - 72, 120));
  const bend = Math.min(60, join * 0.3);
  const end = width - 3;
  const curve = (y: number) =>
    `M0 ${y} H${join - bend} C${join - bend / 2} ${y} ${join - bend / 2} ${mid} ${join} ${mid}`;
  const leadPath = dual ? curve(top) : `M0 ${mid} H${join}`;
  const soundPath = curve(bottom);
  const outPath = `M${join} ${mid} H${end - 2}`;
  const leadClass = job.kind === "audio" ? "snd" : "pic";

  const fileText = ready
    ? formatBytes(job.fileSize)
    : job.status === "processing"
      ? job.phase === "convert"
        ? "converting"
        : job.phase === "join"
          ? "joining"
          : "finishing"
      : `.${job.container}`;

  return (
    <div
      className="conf"
      role={isActiveStatus(job.status) ? "progressbar" : undefined}
      aria-label={isActiveStatus(job.status) ? `Progress of ${job.title}` : undefined}
      aria-valuemin={isActiveStatus(job.status) ? 0 : undefined}
      aria-valuemax={isActiveStatus(job.status) ? 100 : undefined}
      aria-valuenow={isActiveStatus(job.status) ? Math.round(job.progress * 100) : undefined}
    >
      <div className="conf-row">
        <span>
          <span className={`conf-tag ${leadClass}`}>{job.kind === "audio" ? "Sound" : "Picture"}</span>
          {streamText(lead, settled, queued)}
        </span>
      </div>

      <div ref={box}>
        <svg viewBox={`0 0 ${Math.max(width, 1)} 56`} aria-hidden="true">
          {width > 0 ? (
            <>
              <path className="track" d={leadPath} />
              {dual ? <path className="track" d={soundPath} /> : null}
              <path className="track" d={outPath} />

              <path className={`fill ${leadClass}`} d={leadPath} pathLength={100} strokeDasharray={`${leadPct} 100`} />
              {dual ? (
                <path className="fill snd" d={soundPath} pathLength={100} strokeDasharray={`${soundPct} 100`} />
              ) : null}
              <path className="fill out" d={outPath} pathLength={100} strokeDasharray={`${ready ? 100 : 0} 100`} />

              {pulling && (job.phase === "picture" || !dual) ? <path className="ripple" d={leadPath} /> : null}
              {pulling && dual && job.phase === "sound" ? <path className="ripple" d={soundPath} /> : null}
              {job.status === "processing" ? <path className="ripple is-out" d={outPath} /> : null}

              <path
                className={`arrow${ready ? " is-done" : ""}`}
                d={`M${end - 8} ${mid - 6} L${end} ${mid} L${end - 8} ${mid + 6}`}
              />
              <circle
                className={`node${job.status === "processing" ? " is-busy" : ready ? " is-done" : ""}`}
                cx={join}
                cy={mid}
                r={6.5}
              />
            </>
          ) : null}
        </svg>
      </div>

      <div className="conf-row">
        <span>
          {dual ? (
            <>
              <span className="conf-tag snd">Sound</span>
              {streamText(job.audio, settled, queued)}
            </>
          ) : null}
        </span>
        <span>
          <span className="conf-tag out">File</span>
          {fileText}
        </span>
      </div>
    </div>
  );
}

export default function JobCard({ job, ttlMinutes, clockOffset, busy, onDiscard, onRetry, onSaved }: Props) {
  const [now, setNow] = useState(() => Date.now());
  const [playing, setPlaying] = useState(false);
  const [copied, setCopied] = useState(false);
  const [manualUrl, setManualUrl] = useState<string | null>(null);

  useEffect(() => {
    if (job.status !== "ready") return;
    const timer = window.setInterval(() => setNow(Date.now()), 20_000);
    return () => window.clearInterval(timer);
  }, [job.status]);

  // Server time, and never earlier than the moment the transfer finished — so a
  // card that has just settled reads the full hold time rather than a minute over.
  const reference = Math.max(now + clockOffset, job.finishedAt ?? 0);
  const remaining = minutesLeft(job.expiresAt, reference);
  const left = remaining === null ? null : Math.min(remaining, ttlMinutes);
  // A file whose hold has run out is treated as gone even before the server confirms it.
  const status = job.status === "ready" && left === 0 ? "expired" : job.status;
  const active = isActiveStatus(status);
  const pct = Math.round(job.progress * 100);

  const playable = PLAYABLE.has(job.container);

  // The address of this file's own page: it starts the download when opened in a
  // normal browser tab, which works even when this frame refuses downloads.
  const copyLink = async () => {
    const url = new URL(landingPath(job.id), window.location.href).toString();
    if (await copyText(url)) {
      setCopied(true);
      setManualUrl(null);
    } else {
      setManualUrl(url); // copying is blocked too: show the address to copy by hand
    }
  };

  let state: string;
  let stats: string;
  switch (status) {
    case "queued":
      state = job.queuePosition ? `In line · ${job.queuePosition}` : "In line";
      stats = "Waiting for a free slot.";
      break;
    case "downloading":
      state = `${pct}%`;
      stats = [
        job.kind === "audio" || job.phase === "sound" ? "Pulling sound" : "Pulling picture",
        formatSpeed(job.speed),
        job.eta != null && job.eta > 0 ? `${formatClock(job.eta)} left` : null,
      ]
        .filter(Boolean)
        .join(" · ");
      break;
    case "processing":
      state = job.phase === "convert" ? "Converting" : job.phase === "join" ? "Joining" : "Finishing";
      stats =
        job.phase === "join"
          ? "Joining picture and sound into one file. Nothing is re-encoded."
          : job.phase === "convert"
            ? "Converting the sound to MP3."
            : "Writing the finished file.";
      break;
    case "ready":
      state = "Ready";
      stats = `${formatBytes(job.fileSize)} · kept for ${left ?? ttlMinutes} more min`;
      break;
    case "failed":
      state = "Failed";
      stats = job.error ?? "The transfer failed. Try again.";
      break;
    case "canceled":
      state = "Cancelled";
      stats = "Cancelled. Nothing was kept.";
      break;
    default:
      state = "Removed";
      stats = `The file was deleted from the server after ${ttlMinutes} minutes.`;
  }

  return (
    <li className="job" data-status={status}>
      <div className="job-head">
        {job.thumbnail ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            className="job-thumb"
            src={job.thumbnail}
            alt=""
            width={96}
            height={54}
            loading="lazy"
            referrerPolicy="no-referrer"
          />
        ) : (
          <div className="job-thumb" />
        )}
        <div>
          <p className="job-title">{job.title}</p>
          <p className="job-spec">
            {job.label} <span aria-hidden="true">→</span> .{job.container}
          </p>
        </div>
        <p className="job-state">{state}</p>
      </div>

      {active || status === "ready" ? <Confluence job={job} /> : null}

      {status === "ready" && playing ? (
        <MediaPlayer id={job.id} kind={job.kind} poster={job.thumbnail} title={job.title} />
      ) : null}

      <div className="job-foot">
        <p className={`job-stats${status === "failed" ? " is-error" : ""}`}>
          {status === "failed" ? <AlertIcon /> : null}
          <span>{stats}</span>
        </p>
        <div className="job-actions">
          {status === "ready" ? (
            <a className="btn btn-dye" href={fileUrl(job.id)} download onClick={() => onSaved(job)}>
              <DownloadIcon />
              Download file
            </a>
          ) : null}
          {status === "ready" && playable ? (
            <button
              type="button"
              className="btn btn-line"
              aria-expanded={playing}
              onClick={() => setPlaying((on) => !on)}
            >
              {playing ? "Close player" : "Play here"}
            </button>
          ) : null}
          {status === "failed" || status === "canceled" || status === "expired" ? (
            <button type="button" className="btn btn-line" disabled={busy} onClick={() => onRetry(job)}>
              {status === "failed" ? "Try again" : "Fetch again"}
            </button>
          ) : null}
          <button type="button" className="btn btn-line" disabled={busy} onClick={() => onDiscard(job)}>
            {active ? "Cancel" : "Remove"}
          </button>
        </div>
      </div>

      {status === "ready" ? (
        <>
          <p className="job-help">
            Didn’t download?{" "}
            <button type="button" onClick={() => void copyLink()}>
              Copy the link
            </button>{" "}
            and paste it into a new browser tab, or{" "}
            <a href={landingPath(job.id)} target="_blank" rel="noopener noreferrer" onClick={() => onSaved(job)}>
              open it in a new tab
            </a>
            .{copied ? <span role="status"> Link copied.</span> : null}
          </p>
          {manualUrl ? (
            <label className="job-link">
              <span>Copying is blocked here. Select this address and open it in a new browser tab:</span>
              <input readOnly value={manualUrl} onFocus={(event) => event.currentTarget.select()} />
            </label>
          ) : null}
        </>
      ) : null}
    </li>
  );
}
