// Shapes shared by the server and the browser. No server-only imports here.

export type Codec = "h264" | "vp9" | "av1" | "hevc" | "other";
export type Container = "mp4" | "webm" | "mkv";
export type AudioKey = "m4a" | "opus" | "mp3";

export type VideoOption = {
  formatId: string;
  codec: Codec;
  codecLabel: string;
  container: Container;
  audioFormatId: string | null;
  /** e.g. "AAC 129 kbps"; empty when the picture stream already carries sound. */
  audioLabel: string;
  bytes: number | null;
  kbps: number | null;
  width: number;
  height: number;
};

export type QualityRow = {
  key: string;
  tier: number;
  fps: number;
  hdr: boolean;
  options: VideoOption[];
};

export type AudioOption = {
  key: AudioKey;
  name: string;
  detail: string;
  formatId: string;
  bytes: number | null;
  converted: boolean;
};

export type Analysis = {
  id: string;
  title: string;
  channel: string;
  durationSec: number;
  thumbnail: string;
  year: number | null;
  rows: QualityRow[];
  audio: AudioOption[];
  maxTier: number;
  fetchedAt: number;
  /**
   * YouTube refused the usual route from this server's address, so this ladder came
   * through fallback clients and is probably missing the higher qualities.
   */
  limited: boolean;
};

export type JobStatus =
  | "queued"
  | "downloading"
  | "processing"
  | "ready"
  | "failed"
  | "canceled"
  | "expired";

export type JobPhase = "picture" | "sound" | "join" | "convert" | "finish" | null;

export type StreamProgress = { done: number; total: number | null; finished: boolean };

export type JobDTO = {
  id: string;
  videoId: string;
  title: string;
  channel: string;
  thumbnail: string;
  durationSec: number;
  kind: "video" | "audio";
  /** True when picture and sound are fetched separately and joined. */
  dual: boolean;
  audioTarget: AudioKey | null;
  label: string;
  container: string;
  status: JobStatus;
  phase: JobPhase;
  /** 0..1 across the whole transfer. */
  progress: number;
  video: StreamProgress | null;
  audio: StreamProgress | null;
  estBytes: number | null;
  speed: number | null;
  eta: number | null;
  queuePosition: number | null;
  error: string | null;
  fileSize: number | null;
  createdAt: number;
  finishedAt: number | null;
  expiresAt: number | null;
  updatedAt: number;
};

export type EngineStatus = {
  state: "ready" | "preparing" | "unavailable";
  version: string | null;
  ffmpeg: string | null;
  running: number;
  queued: number;
  slots: number;
  ttlMinutes: number;
  detail: string | null;
};

export const ACTIVE_STATUSES: readonly JobStatus[] = ["queued", "downloading", "processing"];

export function isActiveStatus(status: JobStatus): boolean {
  return ACTIVE_STATUSES.includes(status);
}
