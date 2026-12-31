"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertIcon, CloseIcon, DownloadIcon } from "./icons";
import JobCard from "./JobCard";
import { copyText, fileUrl, isEmbedded, landingPath, saveFile } from "@/lib/client-file";
import { formatBytes, formatClock, tierBadge } from "@/lib/format";
import {
  isActiveStatus,
  type Analysis,
  type AudioKey,
  type AudioOption,
  type JobDTO,
  type QualityRow,
} from "@/lib/types";
import { explainBadLink, parseYouTubeId } from "@/lib/youtube-url";

type Stage = "idle" | "reading" | "ready";

const KEY_NAME = "sluice.key";

/** A random workspace key scopes the transfer list to this browser. No account, no cookie. */
function newKey(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function loadKey(): string {
  try {
    const saved = window.localStorage.getItem(KEY_NAME);
    if (saved && /^[A-Za-z0-9_-]{16,80}$/.test(saved)) return saved;
    const fresh = newKey();
    window.localStorage.setItem(KEY_NAME, fresh);
    return fresh;
  } catch {
    return newKey(); // storage blocked (private mode, embedded frame): keep it for this visit
  }
}

async function call<T>(key: string, url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      cache: "no-store",
      headers: { "content-type": "application/json", "x-sluice-key": key },
    });
  } catch {
    throw new Error("Couldn’t reach the server. Check your connection and try again.");
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    /* empty body */
  }
  if (!res.ok) {
    const text = (data as { error?: { message?: string } } | null)?.error?.message;
    throw new Error(text || "The server didn’t answer properly. Try again.");
  }
  return data as T;
}

function upsert(prev: JobDTO[], job: JobDTO): JobDTO[] {
  const index = prev.findIndex((j) => j.id === job.id);
  if (index < 0) return [job, ...prev];
  if (prev[index].updatedAt > job.updatedAt) return prev;
  const next = prev.slice();
  next[index] = job;
  return next;
}

/** The server list wins, except where a live event already told us something newer. */
function mergeJobs(prev: JobDTO[], incoming: JobDTO[]): JobDTO[] {
  const before = new Map(prev.map((j) => [j.id, j]));
  const seen = new Set<string>();
  const merged = incoming.map((job) => {
    seen.add(job.id);
    const old = before.get(job.id);
    return old && old.updatedAt > job.updatedAt ? old : job;
  });
  const cutoff = Date.now() - 6000;
  const justCreated = prev.filter((j) => !seen.has(j.id) && j.createdAt > cutoff);
  return [...justCreated, ...merged];
}

function RowView({
  row,
  maxTier,
  pick,
  onPick,
}: {
  row: QualityRow;
  maxTier: number;
  pick: string | null;
  onPick: (formatId: string) => void;
}) {
  const selected = row.options.some((o) => o.formatId === pick);
  const scale = Math.max(0.14, Math.min(1, row.tier / Math.max(maxTier, 1)));
  const badge = tierBadge(row.tier);

  return (
    <div
      className="row"
      data-selected={selected || undefined}
      onClick={(event) => {
        if (!(event.target as HTMLElement).closest("label")) onPick(row.options[0].formatId);
      }}
    >
      {/* This row's frame against the largest one on offer, to scale. */}
      <svg className="frame" viewBox="0 0 40 22.5" aria-hidden="true">
        <rect className="frame-outer" x="0.5" y="0.5" width="39" height="21.5" />
        <rect className="frame-inner" x="0" y={22.5 - 22.5 * scale} width={40 * scale} height={22.5 * scale} />
      </svg>
      <div className="row-name">
        <span className="tier">
          {row.tier}
          <small>p</small>
        </span>
        {badge ? <span className="badge">{badge}</span> : null}
        <span className="row-facts">
          {row.fps} fps{row.hdr ? " · HDR" : ""}
        </span>
      </div>
      <div className="chips">
        {row.options.map((option) => (
          <label key={option.formatId} className="chip">
            <input
              type="radio"
              name="quality"
              className="sr-only"
              checked={pick === option.formatId}
              onChange={() => onPick(option.formatId)}
            />
            <span className="chip-codec">{option.codecLabel}</span>
            <span className="chip-ext">{option.container.toUpperCase()}</span>
            <span className="chip-size">{formatBytes(option.bytes)}</span>
            <span className="sr-only">
              , {row.tier}p at {row.fps} frames per second{row.hdr ? ", HDR" : ""}
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}

function AudioRowView({
  option,
  pick,
  onPick,
}: {
  option: AudioOption;
  pick: AudioKey | null;
  onPick: (key: AudioKey) => void;
}) {
  const selected = pick === option.key;
  return (
    <div
      className="row is-audio"
      data-selected={selected || undefined}
      onClick={(event) => {
        if (!(event.target as HTMLElement).closest("label")) onPick(option.key);
      }}
    >
      <svg className="levels" viewBox="0 0 40 22.5" aria-hidden="true">
        <rect x="2" y="9" width="5" height="13.5" />
        <rect x="11" y="3" width="5" height="19.5" />
        <rect x="20" y="12" width="5" height="10.5" />
        <rect x="29" y="6" width="5" height="16.5" />
      </svg>
      <div className="row-name">
        <span className="tier">{option.name}</span>
        <span className="row-facts">{option.detail}</span>
      </div>
      <div className="chips">
        <label className="chip">
          <input
            type="radio"
            name="audio"
            className="sr-only"
            checked={selected}
            onChange={() => onPick(option.key)}
          />
          <span className="chip-codec">{option.name}</span>
          <span className="chip-size">
            {option.converted && option.bytes ? "about " : ""}
            {formatBytes(option.bytes)}
          </span>
        </label>
      </div>
    </div>
  );
}

function Skeleton() {
  return (
    <div className="result" aria-hidden="true">
      <div className="video">
        <div className="skel video-thumb" />
        <div>
          <div className="skel" style={{ height: 20, width: "88%" }} />
          <div className="skel" style={{ height: 14, width: "52%", marginTop: 10 }} />
        </div>
      </div>
      <div>
        <div className="skel" style={{ height: 46 }} />
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="skel" style={{ height: 54, marginTop: 10 }} />
        ))}
      </div>
    </div>
  );
}

export default function Downloader({ ttlMinutes }: { ttlMinutes: number }) {
  const keyRef = useRef("");
  const ticket = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const transfersRef = useRef<HTMLElement>(null);
  const sources = useRef(new Map<string, EventSource>());
  const known = useRef(new Map<string, JobDTO["status"]>());
  const lastSse = useRef(0);
  const autoSave = useRef(new Set<string>());

  const [url, setUrl] = useState("");
  const [stage, setStage] = useState<Stage>("idle");
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [mode, setMode] = useState<"video" | "audio">("video");
  const [pick, setPick] = useState<string | null>(null);
  const [audioPick, setAudioPick] = useState<AudioKey | null>(null);
  const [jobs, setJobs] = useState<JobDTO[]>([]);
  const [starting, setStarting] = useState(false);
  const [startProblem, setStartProblem] = useState<string | null>(null);
  const [listProblem, setListProblem] = useState<string | null>(null);
  const [busyJob, setBusyJob] = useState<string | null>(null);
  const [announce, setAnnounce] = useState("");
  const [thumbFallback, setThumbFallback] = useState(false);
  const [clockOffset, setClockOffset] = useState(0);
  const [readyQueue, setReadyQueue] = useState<Array<{ id: string; auto: boolean }>>([]);
  const [dockCopy, setDockCopy] = useState<{ id: string; ok: boolean; url: string } | null>(null);
  const dockTimers = useRef(new Map<string, number>());

  const dismissReady = useCallback((id: string) => {
    window.clearTimeout(dockTimers.current.get(id));
    dockTimers.current.delete(id);
    setReadyQueue((prev) => prev.filter((entry) => entry.id !== id));
  }, []);

  // A transfer started on this page has its file. At the top level the browser is
  // simply handed the download. Inside a preview frame that can be refused without a
  // click (or refused outright), so the file is offered in a bar that can't be missed,
  // with routes that still work there.
  const deliver = useCallback(
    (job: JobDTO) => {
      const framed = isEmbedded();
      saveFile(job.id);
      setReadyQueue((prev) => [{ id: job.id, auto: !framed }, ...prev.filter((entry) => entry.id !== job.id)]);
      if (!framed) {
        window.clearTimeout(dockTimers.current.get(job.id));
        dockTimers.current.set(
          job.id,
          window.setTimeout(() => dismissReady(job.id), 12_000),
        );
      }
      setAnnounce(
        framed
          ? `${job.title} is ready. Press Download file.`
          : `${job.title} is ready. Downloading it to your device.`,
      );
    },
    [dismissReady],
  );

  // Called wherever fresh transfer data arrives (events, polls, our own requests):
  // announces transfers that settle and saves the ones started on this page.
  const noteTransitions = useCallback((incoming: JobDTO[]) => {
    for (const job of incoming) {
      const before = known.current.get(job.id);
      // A late poll can describe a transfer that an event already settled; ignore it.
      if (before && !isActiveStatus(before) && isActiveStatus(job.status)) continue;
      if (before && before !== job.status) {
        if (job.status === "ready") {
          if (autoSave.current.delete(job.id)) deliver(job);
          else setAnnounce(`${job.title} is ready to download.`);
        } else if (job.status === "failed") {
          autoSave.current.delete(job.id);
          setAnnounce(`${job.title} failed. ${job.error ?? ""}`);
        } else if (!isActiveStatus(job.status)) {
          autoSave.current.delete(job.id);
        }
      }
      known.current.set(job.id, job.status);
    }
  }, [deliver]);

  const refreshJobs = useCallback(async () => {
    if (!keyRef.current) return;
    try {
      const data = await call<{ jobs: JobDTO[]; now?: number }>(keyRef.current, "/api/jobs");
      setJobs((prev) => mergeJobs(prev, data.jobs));
      noteTransitions(data.jobs);
      if (typeof data.now === "number") {
        // Hold times are judged against the server's clock, not this device's.
        const offset = data.now - Date.now();
        setClockOffset((prev) => (Math.abs(prev - offset) > 5000 ? offset : prev));
      }
    } catch {
      /* the next poll will try again */
    }
  }, [noteTransitions]);

  useEffect(() => {
    keyRef.current = loadKey();
    void refreshJobs();
  }, [refreshJobs]);

  const activeIds = useMemo(
    () =>
      jobs
        .filter((j) => isActiveStatus(j.status))
        .map((j) => j.id)
        .sort()
        .join(","),
    [jobs],
  );
  const hasReady = useMemo(() => jobs.some((j) => j.status === "ready"), [jobs]);

  // Live progress: one event stream per transfer that is under way.
  useEffect(() => {
    const wanted = new Set(activeIds ? activeIds.split(",") : []);
    for (const [id, source] of sources.current) {
      if (!wanted.has(id)) {
        source.close();
        sources.current.delete(id);
      }
    }
    if (typeof EventSource === "undefined") return;
    for (const id of wanted) {
      if (sources.current.has(id)) continue;
      const source = new EventSource(`/api/jobs/${id}/events`);
      sources.current.set(id, source);
      source.onmessage = (event) => {
        try {
          const job = JSON.parse(String(event.data)) as JobDTO;
          lastSse.current = Date.now();
          setJobs((prev) => upsert(prev, job));
          noteTransitions([job]);
          if (!isActiveStatus(job.status)) {
            source.close();
            sources.current.delete(id);
          }
        } catch {
          /* ignore a malformed frame */
        }
      };
      source.onerror = () => {
        // Polling below carries on if the stream can't be held open.
        source.close();
        sources.current.delete(id);
      };
    }
  }, [activeIds, noteTransitions]);

  useEffect(() => {
    const map = sources.current;
    const timers = dockTimers.current;
    return () => {
      for (const source of map.values()) source.close();
      map.clear();
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);

  // Safety net under the event streams, and a slow check so expired files disappear.
  useEffect(() => {
    if (!activeIds && !hasReady) return;
    let tick = 0;
    const timer = window.setInterval(
      () => {
        tick += 1;
        // While events are arriving, a full refresh is only needed now and then.
        const streaming = Boolean(activeIds) && Date.now() - lastSse.current < 1500;
        if (streaming && tick % 4 !== 0) return;
        void refreshJobs();
      },
      activeIds ? 1500 : 30_000,
    );
    return () => window.clearInterval(timer);
  }, [activeIds, hasReady, refreshJobs]);

  const read = useCallback(async (raw: string, fresh = false) => {
    const value = raw.trim();
    if (!value) {
      setProblem("Paste a YouTube link first.");
      inputRef.current?.focus();
      return;
    }
    if (!parseYouTubeId(value)) {
      setProblem(explainBadLink(value));
      return;
    }
    const mine = ++ticket.current;
    setStage("reading");
    setAnnounce("Reading the link.");
    setProblem(null);
    setStartProblem(null);
    setAnalysis(null);
    setThumbFallback(false);
    try {
      const data = await call<{ analysis: Analysis }>(keyRef.current, "/api/analyze", {
        method: "POST",
        body: JSON.stringify({ url: value, fresh }),
      });
      if (mine !== ticket.current) return;
      const next = data.analysis;
      setAnalysis(next);
      setPick(next.rows[0]?.options[0]?.formatId ?? null);
      setAudioPick(next.audio[0]?.key ?? null);
      setMode(next.rows.length > 0 ? "video" : "audio");
      setStage("ready");
      setAnnounce(
        next.rows.length > 0
          ? `${next.title}. ${next.rows.length} video qualities found, up to ${next.maxTier}p.`
          : `${next.title}. Audio only.`,
      );
    } catch (err) {
      if (mine !== ticket.current) return;
      setStage("idle");
      setProblem(err instanceof Error ? err.message : "The link couldn’t be read. Try again.");
    }
  }, []);

  const pasteFromClipboard = useCallback(async () => {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (text) {
        setUrl(text);
        void read(text);
        return;
      }
    } catch {
      /* permission denied or unsupported */
    }
    inputRef.current?.focus();
    setProblem("Your browser didn’t share the clipboard. Click the field and paste with Ctrl or ⌘ + V.");
  }, [read]);

  const selectedRow = analysis?.rows.find((row) => row.options.some((o) => o.formatId === pick)) ?? null;
  const selectedOption = selectedRow?.options.find((o) => o.formatId === pick) ?? null;
  const selected = selectedRow && selectedOption ? { row: selectedRow, option: selectedOption } : null;
  const selectedAudio = analysis?.audio.find((a) => a.key === audioPick) ?? null;

  const start = async () => {
    if (!analysis || starting) return;
    const body =
      mode === "video"
        ? { videoId: analysis.id, kind: "video", formatId: pick }
        : { videoId: analysis.id, kind: "audio", audio: audioPick };
    setStarting(true);
    setStartProblem(null);
    try {
      const data = await call<{ job: JobDTO }>(keyRef.current, "/api/jobs", {
        method: "POST",
        body: JSON.stringify(body),
      });
      setJobs((prev) => upsert(prev, data.job));
      known.current.set(data.job.id, data.job.status);
      setListProblem(null);
      if (data.job.status === "ready") {
        deliver(data.job); // already on the server from an earlier request
      } else {
        autoSave.current.add(data.job.id);
        setAnnounce(`${data.job.label} added to transfers.`);
      }
      window.setTimeout(() => {
        const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        transfersRef.current?.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
      }, 80);
    } catch (err) {
      setStartProblem(err instanceof Error ? err.message : "The transfer couldn’t be started. Try again.");
    } finally {
      setStarting(false);
    }
  };

  const discard = useCallback(
    async (job: JobDTO) => {
      setBusyJob(job.id);
      setListProblem(null);
      try {
        const data = await call<{ result: "cancelled" | "removed" }>(keyRef.current, `/api/jobs/${job.id}`, {
          method: "DELETE",
        });
        if (data.result === "removed") setJobs((prev) => prev.filter((j) => j.id !== job.id));
        else void refreshJobs();
      } catch {
        void refreshJobs();
      } finally {
        setBusyJob(null);
      }
    },
    [refreshJobs],
  );

  const retry = useCallback(async (job: JobDTO) => {
    setBusyJob(job.id);
    setListProblem(null);
    try {
      const data = await call<{ job: JobDTO }>(keyRef.current, "/api/jobs", {
        method: "POST",
        body: JSON.stringify({ retryOf: job.id }),
      });
      known.current.set(data.job.id, data.job.status);
      if (data.job.status !== "ready") autoSave.current.add(data.job.id);
      await call(keyRef.current, `/api/jobs/${job.id}`, { method: "DELETE" }).catch(() => undefined);
      setJobs((prev) => upsert(prev.filter((j) => j.id !== job.id), data.job));
    } catch (err) {
      setListProblem(err instanceof Error ? err.message : "That transfer couldn’t be restarted.");
    } finally {
      setBusyJob(null);
    }
  }, []);

  // The newest file that became ready on this page and hasn't been collected yet.
  const dockEntry = readyQueue.find((entry) => jobs.some((j) => j.id === entry.id && j.status === "ready")) ?? null;
  const dockJob = dockEntry ? (jobs.find((j) => j.id === dockEntry.id) ?? null) : null;
  const markSaved = useCallback((job: JobDTO) => dismissReady(job.id), [dismissReady]);

  const copyDockLink = async (id: string) => {
    const url = new URL(landingPath(id), window.location.href).toString();
    setDockCopy({ id, ok: await copyText(url), url });
  };

  const canStart = mode === "video" ? Boolean(selected) : Boolean(selectedAudio);
  const summary =
    mode === "video" && selected
      ? {
          head: `${selected.row.tier}p${selected.row.fps > 40 ? selected.row.fps : ""}${selected.row.hdr ? " HDR" : ""} · ${selected.option.codecLabel} in ${selected.option.container.toUpperCase()}`,
          sub: formatBytes(selected.option.bytes),
          extra: selected.option.audioLabel ? ` · sound: ${selected.option.audioLabel}` : "",
        }
      : mode === "audio" && selectedAudio
        ? {
            head: `${selectedAudio.name} audio`,
            sub: `${selectedAudio.converted && selectedAudio.bytes ? "about " : ""}${formatBytes(selectedAudio.bytes)}`,
            extra: selectedAudio.converted ? " · converted on the server" : " · no re-encoding",
          }
        : null;

  return (
    <>
      <div className="channel" data-stage={stage}>
        <svg className="flow" viewBox="0 0 100 60" preserveAspectRatio="none" aria-hidden="true">
          <path className="pic" d="M0 14 C55 14 45 24 100 24" />
          <path className="snd" d="M0 46 C55 46 45 36 100 36" />
        </svg>

        <form
          className="gate"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void read(url);
          }}
        >
          <label htmlFor="link" className="sr-only">
            YouTube link
          </label>
          <input
            id="link"
            ref={inputRef}
            className="gate-input"
            type="url"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="https://youtube.com/watch?v=…"
            value={url}
            aria-invalid={problem ? true : undefined}
            aria-describedby={problem ? "link-problem" : "link-hint"}
            onChange={(event) => {
              setUrl(event.target.value);
              if (problem) setProblem(null);
            }}
            onPaste={(event) => {
              const text = event.clipboardData.getData("text").trim();
              if (parseYouTubeId(text)) {
                event.preventDefault();
                setUrl(text);
                void read(text);
              }
            }}
          />
          <button
            type="button"
            className="gate-aux"
            onClick={() => {
              if (url) {
                setUrl("");
                setProblem(null);
                inputRef.current?.focus();
              } else {
                void pasteFromClipboard();
              }
            }}
          >
            {url ? "Clear" : "Paste"}
          </button>
          <button type="submit" className="gate-go" disabled={stage === "reading"} aria-busy={stage === "reading"}>
            {stage === "reading" ? (
              <>
                <span className="spin" aria-hidden="true" />
                Reading…
              </>
            ) : (
              <>
                Show qualities
                <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                  <path d="M4 10h12m0 0-5-5m5 5-5 5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </>
            )}
          </button>
        </form>

        <svg className="flow" viewBox="0 0 100 60" preserveAspectRatio="none" aria-hidden="true">
          <path className="out" d="M0 30 H100" />
        </svg>
      </div>

      <div className="wrap" data-dock={dockJob ? "" : undefined}>
        {problem ? (
          <p id="link-problem" className="problem" role="alert">
            <AlertIcon />
            <span>{problem}</span>
          </p>
        ) : (
          <p id="link-hint" className="hint">
            {stage === "reading"
              ? "Reading the manifest — listing every format YouTube publishes for this video."
              : "Watch links, youtu.be, Shorts and embeds all work. One video at a time; playlists aren’t expanded."}
          </p>
        )}

        {stage === "reading" ? <Skeleton /> : null}

        {analysis && stage === "ready" ? (
          <section className="result" aria-labelledby="result-title">
            <article className="video">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                className="video-thumb"
                src={thumbFallback ? `https://i.ytimg.com/vi/${analysis.id}/hqdefault.jpg` : analysis.thumbnail}
                alt=""
                width={640}
                height={360}
                referrerPolicy="no-referrer"
                onError={() => setThumbFallback(true)}
              />
              <div>
                <h2 id="result-title" className="video-title">
                  {analysis.title}
                </h2>
                <p className="video-meta">
                  {[analysis.channel, formatClock(analysis.durationSec), analysis.year].filter(Boolean).join(" · ")}
                </p>
                {analysis.maxTier > 0 ? (
                  <p className="video-top">
                    {analysis.limited ? "Offered here right now up to " : "Published up to "}
                    <b>{analysis.maxTier}p</b>
                    {tierBadge(analysis.maxTier) ? ` (${tierBadge(analysis.maxTier)})` : ""}.
                  </p>
                ) : null}
              </div>
            </article>

            <div className="picker">
              <div className="picker-head">
                <h3>Choose what to keep</h3>
                <div className="seg" role="group" aria-label="Kind of file">
                  <button
                    type="button"
                    aria-pressed={mode === "video"}
                    disabled={analysis.rows.length === 0}
                    onClick={() => setMode("video")}
                  >
                    Video
                  </button>
                  <button
                    type="button"
                    aria-pressed={mode === "audio"}
                    disabled={analysis.audio.length === 0}
                    onClick={() => setMode("audio")}
                  >
                    Audio only
                  </button>
                </div>
              </div>

              {analysis.limited ? (
                <div className="limited" role="status">
                  <AlertIcon />
                  <div>
                    <p>
                      <b>YouTube is limiting this server right now.</b> It’s only handing over this video up to{" "}
                      {analysis.maxTier}p here — higher qualities, 4K included, come back when the limit lifts.
                      Everything listed below downloads normally.
                    </p>
                    <button
                      type="button"
                      className="btn btn-line"
                      onClick={() => void read(`https://youtu.be/${analysis.id}`, true)}
                    >
                      Check again
                    </button>
                  </div>
                </div>
              ) : null}

              {mode === "video" ? (
                <>
                  <fieldset className="rows">
                    <legend className="sr-only">Video quality</legend>
                    {analysis.rows.map((row) => (
                      <RowView key={row.key} row={row} maxTier={analysis.maxTier} pick={pick} onPick={setPick} />
                    ))}
                  </fieldset>
                  {analysis.maxTier > 1080 ? (
                    <p className="rows-note">
                      Above 1080p, YouTube publishes only VP9 and AV1 — so 4K arrives as WebM, or as AV1 in
                      MP4, never H.264. Both play in VLC, mpv and current browsers; AV1 is the smaller file.
                    </p>
                  ) : null}
                </>
              ) : (
                <fieldset className="rows">
                  <legend className="sr-only">Audio format</legend>
                  {analysis.audio.map((option) => (
                    <AudioRowView key={option.key} option={option} pick={audioPick} onPick={setAudioPick} />
                  ))}
                </fieldset>
              )}

              <div className="actionbar">
                <p className="actionbar-sum">
                  {summary ? (
                    <>
                      {summary.head}
                      <span>
                        {summary.sub}
                        <i className="sum-extra">{summary.extra}</i>
                      </span>
                    </>
                  ) : (
                    "Pick a quality above."
                  )}
                </p>
                <button type="button" className="btn btn-dye" disabled={!canStart || starting} onClick={() => void start()}>
                  {starting ? (
                    <>
                      <span className="spin" aria-hidden="true" />
                      Starting…
                    </>
                  ) : (
                    "Download"
                  )}
                </button>
              </div>
              {startProblem ? (
                <p className="problem" role="alert">
                  <AlertIcon />
                  <span>{startProblem}</span>
                </p>
              ) : null}
            </div>
          </section>
        ) : null}

        {jobs.length > 0 ? (
          <section className="transfers" ref={transfersRef} aria-labelledby="transfers-title">
            <div className="section-head">
              <h2 id="transfers-title">Transfers</h2>
              <p>finished files are kept {ttlMinutes} min</p>
            </div>
            {listProblem ? (
              <p className="problem" role="alert" style={{ marginBottom: 14, marginTop: 0 }}>
                <AlertIcon />
                <span>{listProblem}</span>
              </p>
            ) : null}
            <ul className="jobs">
              {jobs.map((job) => (
                <JobCard
                  key={job.id}
                  job={job}
                  ttlMinutes={ttlMinutes}
                  clockOffset={clockOffset}
                  busy={busyJob === job.id}
                  onDiscard={discard}
                  onRetry={retry}
                  onSaved={markSaved}
                />
              ))}
            </ul>
          </section>
        ) : null}

        <p className="sr-only" role="status" aria-live="polite">
          {announce}
        </p>
      </div>

      {dockEntry && dockJob ? (
        <div className="dock">
          <span className="dock-mark" aria-hidden="true" />
          <div className="dock-text">
            <p className="dock-head">{dockEntry.auto ? "Downloading to your device" : "Your file is ready"}</p>
            <p className="dock-sub">
              {dockJob.label} · {formatBytes(dockJob.fileSize)} — {dockJob.title}
            </p>
          </div>
          <a
            className="btn btn-dye"
            href={fileUrl(dockJob.id)}
            download
            onClick={() => {
              if (dockEntry.auto) dismissReady(dockJob.id);
            }}
          >
            <DownloadIcon />
            {dockEntry.auto ? "Download again" : "Download file"}
          </a>
          <button type="button" className="dock-close" aria-label="Dismiss" onClick={() => dismissReady(dockJob.id)}>
            <CloseIcon />
          </button>
          {!dockEntry.auto ? (
            <p className="dock-help">
              Nothing happens? This preview may block downloads.{" "}
              <button type="button" onClick={() => void copyDockLink(dockJob.id)}>
                Copy the link
              </button>{" "}
              and paste it into a new browser tab, or{" "}
              <a href={landingPath(dockJob.id)} target="_blank" rel="noopener noreferrer">
                open it in a new tab
              </a>
              .
              {dockCopy?.id === dockJob.id ? (
                dockCopy.ok ? (
                  <span role="status"> Link copied.</span>
                ) : (
                  <span className="dock-url">{dockCopy.url}</span>
                )
              ) : null}
            </p>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
