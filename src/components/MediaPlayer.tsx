import { fileUrl } from "@/lib/client-file";

/**
 * Plays a finished file in the page, straight from the server (the file route
 * supports Range, so seeking works). This is the one route that still works when
 * the surrounding frame refuses downloads.
 */
export default function MediaPlayer({
  id,
  kind,
  poster,
  title,
}: {
  id: string;
  kind: "video" | "audio";
  poster?: string;
  title: string;
}) {
  return (
    <div className="player">
      {kind === "audio" ? (
        <audio controls autoPlay src={fileUrl(id)} aria-label={title} />
      ) : (
        <video controls autoPlay playsInline poster={poster || undefined} src={fileUrl(id)} aria-label={title} />
      )}
    </div>
  );
}
