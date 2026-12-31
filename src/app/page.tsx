import Brand from "@/components/Brand";
import Downloader from "@/components/Downloader";
import EngineBadge from "@/components/EngineBadge";
import { config, ttlMinutes } from "@/lib/config";

// Nested 16:9 frames, drawn to scale (1 unit = 10 px of video), sharing a corner.
const FRAMES = [
  { label: "2160p", w: 384, h: 216, top: true },
  { label: "1440p", w: 256, h: 144, top: false },
  { label: "1080p", w: 192, h: 108, top: false },
  { label: "720p", w: 128, h: 72, top: false },
];

export default function Page() {
  const slots = config.maxConcurrent;

  return (
    <>
      <header className="wrap top">
        <Brand />
        <EngineBadge />
      </header>

      <main>
        <section className="wrap hero">
          <div className="hero-grid">
            <div>
              <h1>
                Save YouTube video in full <em>4K</em>.
              </h1>
              <p className="lede">
                Paste a link. Sluice reads every quality YouTube publishes for it, pulls the picture and
                sound streams at the one you choose — 2160p, or 4320p where it exists — and joins them
                into a single file. <strong>Free, no account.</strong>
              </p>
            </div>

            <figure className="frames">
              <svg viewBox="0 0 384 216" role="img" aria-label="Four video frame sizes drawn to scale: 720p, 1080p, 1440p and 2160p.">
                {FRAMES.map((f) => (
                  <g key={f.label}>
                    <rect className={f.top ? "is-top" : undefined} x="0" y={216 - f.h} width={f.w} height={f.h} />
                    <text className={f.top ? "is-top" : undefined} x={f.w - 9} y={216 - f.h + 18}>
                      {f.label}
                    </text>
                  </g>
                ))}
              </svg>
              <figcaption>
                Drawn to scale. 2160p holds four times the pixels of 1080p, and nine times 720p.
              </figcaption>
            </figure>
          </div>
        </section>

        <Downloader ttlMinutes={ttlMinutes} />

        <section className="wrap notes" aria-labelledby="notes-title">
          <h2 id="notes-title">What happens to a link</h2>
          <ol className="steps">
            <li>
              <h3>Read</h3>
              <p>
                The engine asks YouTube for the video’s manifest: every resolution, codec and frame rate
                on offer, with exact file sizes.
              </p>
            </li>
            <li>
              <h3>Pull</h3>
              <p>
                Beyond 360p, picture and sound are published as two separate streams. The server
                fetches the pair you picked, one after the other.
              </p>
            </li>
            <li>
              <h3>Join</h3>
              <p>
                ffmpeg copies both streams into one container without re-encoding, so nothing is lost.
                MP3 is the one exception: it has to be converted.
              </p>
            </li>
            <li>
              <h3>Hold</h3>
              <p>
                The finished file waits on the server for {ttlMinutes} minutes, then it’s deleted.{" "}
                {slots === 1 ? "One transfer runs" : `${slots} transfers run`} at a time; the rest wait in
                line.
              </p>
            </li>
          </ol>
        </section>
      </main>

      <footer className="wrap foot">
        <p>
          Free to use. Keep it to video you made, video in the public domain or under a Creative Commons
          licence, or video you have permission to save.
        </p>
        <p>Sluice is an independent tool and isn’t affiliated with YouTube.</p>
      </footer>
    </>
  );
}
