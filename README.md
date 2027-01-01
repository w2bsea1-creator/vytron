# Vytron

A self-hosted download manager that puts **aria2c** and **yt-dlp** behind one clean web UI.

Paste a link, Vytron picks the right engine, and you get live progress, pause/resume,
BitTorrent support and a searchable catalogue of **1,800+ supported sites**.

![engines](https://img.shields.io/badge/engines-aria2c%20%2B%20yt--dlp-7c5cff) ![deps](https://img.shields.io/badge/npm%20dependencies-0-22d3ee)

---

## What it actually does

| You paste | Engine | Notes |
| --- | --- | --- |
| A video/audio page (YouTube, Vimeo, TikTok, SoundCloud, Twitch, Bilibili, …) | **yt-dlp** | Format picking, playlist mode, MP3/M4A/Opus/FLAC extraction, subtitle & metadata embedding, SponsorBlock |
| A `magnet:` link or a `.torrent` URL | **aria2c** | BitTorrent/DHT, peer & seeder counters, stops seeding when done |
| A direct file URL (`.zip`, `.iso`, `.mp4`, `.pdf`, …) | **aria2c** | Up to 32 parallel connections per file, resumable, `.aria2` control files |
| Anything else with an embedded media stream | **yt-dlp** | The *generic* extractor handles most unknown sites |

**Turbo mode** hands yt-dlp's downloads to aria2c as an external downloader
(`--downloader aria2c --downloader-args "-x16 -s16 -k1M"`), so even DASH/HLS media
gets multi-connection acceleration before ffmpeg muxes the final file.

### The "1,800+ websites" part

The site catalogue is **generated at boot from the installed binary**
(`yt-dlp --list-extractors`), not hard-coded. On the bundled version that is
**1,754 extractors across ~1,390 site families**; yt-dlp's own supported-sites list
enumerates 1,800+ individual sites because one extractor often covers several
domains, and the generic extractor adds any site with a plain media embed.

Open **Supported sites** in the sidebar to search the live list, or:

```bash
curl -s localhost:3000/api/sites?q=youtube | jq '.count, .extracted'
```

---

## Features

- **One queue for everything** — videos, audio, torrents and plain files, with per-job concurrency limits.
- **Live progress over SSE** — percentage, bytes, speed, ETA, connection count, peer count, current stage (metadata → download → mux → embed).
- **Real pause/resume** — aria2 jobs are paused through JSON-RPC; yt-dlp jobs are checkpointed via `.part` files and continue where they stopped.
- **Cancel / retry / clear** — retries reuse the partial file instead of starting over.
- **Library view** — every finished file with size and date, browser playback (HTTP range streaming), download-to-device and delete.
- **Settings** — parallel jobs, connections per file, global speed cap (KB/s), live tool re-detection.
- **Zero npm dependencies** — plain Node `http` server + vanilla ES-module frontend. Nothing to compile, nothing to audit.

---

## Quick start

```bash
git clone <your-repo> vytron && cd vytron

npm run bootstrap      # downloads aria2c + ffmpeg + yt-dlp into ~/.local/bin
npm start              # http://localhost:3000
```

`npm run bootstrap` never needs root. It tries, in order:

1. the system package manager (`apt`, `dnf`, `pacman`, `apk`, `brew`, `zypper`),
2. the npm-hosted static builds (`@naria2/*`, `@ffmpeg-installer/*`),
3. the official GitHub static releases.

Already have the tools? Skip bootstrap — Vytron finds binaries in `./bin`,
`~/.local/bin` and `PATH` automatically. Verify with:

```bash
npm run doctor      # checks binaries, prints versions + extractor count
```

### Requirements

- **Node.js 18+** (no npm packages are installed at runtime)
- **aria2c** with `HTTPS` + `BitTorrent` features
- **yt-dlp** (recent version — extractors break over time)
- **ffmpeg** — optional but strongly recommended (muxing video+audio, MP3 extraction, thumbnails)

### Configuration

| Env var | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port (binds `0.0.0.0`) |
| `VYTRON_DOWNLOAD_DIR` | `./downloads` | Where finished files land |
| `VYTRON_NO_INSTALL` | unset | Set to `1` to disable auto-install at boot |
| `VYTRON_TOKEN` | unset | Shared secret for remote dashboards; clients send `x-vytron-token` or `?token=` |

---

## Docker

```bash
docker build -t vytron .
docker run -p 3000:3000 \
  -v "$PWD/downloads:/app/downloads" \
  -v "$PWD/data:/app/data" \
  vytron
```

or `docker compose up -d`.

> **Hosting note:** Vytron needs a long-running process plus native `aria2c`/`ffmpeg`
> binaries and a writable disk. Serverless platforms (Vercel, Netlify Functions,
> Cloudflare Workers) cannot run the engine itself — but they **can** host the
> dashboard, which then talks to an engine running anywhere. See below.

---

## Deploy the dashboard on Vercel (engine stays on your VPS)

The repo ships a Vercel target: `public/` is served statically and `api/*` are
serverless functions that proxy every call to a real engine.

1. Deploy the engine somewhere that has a disk and can run processes:

   ```bash
   docker run -d --name vytron -p 3000:3000 \
     -v /srv/vytron/downloads:/app/downloads \
     -v /srv/vytron/data:/app/data \
     -e VYTRON_TOKEN=super-secret-token \
     <your-image>
   ```

   Put it behind HTTPS (Caddy/Cloudflare tunnel) — e.g. `https://dl.example.com`.

2. Import this repo into Vercel (framework preset **Other**, no build command,
   output directory `public`) and set two environment variables:

   | Variable | Value |
   | --- | --- |
   | `VYTRON_ENGINE_URL` | `https://dl.example.com` (no trailing slash) |
   | `VYTRON_ENGINE_TOKEN` | same secret you gave the engine (optional) |

3. Redeploy. The dashboard now drives your engine from anywhere; file downloads
   are redirected straight to the engine so Range requests and big files work.

Without `VYTRON_ENGINE_URL` the deployment still works as a **live dashboard
demo** — it shows a banner explaining that an engine needs to be connected, and
the Supported-sites page stays empty because the catalogue comes from the engine.

> Serverless limitations baked in: `/api/events` returns `204`, `/api/status`
> reports `realtime: false`, and the UI falls back to polling every 2 seconds.
> Long-running jobs are fine — they run on the engine, not in the lambda.

---

## HTTP API

Everything the UI does is a small JSON API — scriptable as-is.

```bash
# create jobs (one URL per line, or an array)
curl -X POST localhost:3000/api/jobs -H 'content-type: application/json' -d '{
  "urls": ["https://www.youtube.com/watch?v=…", "magnet:?xt=urn:btih:…"],
  "mode": "video", "quality": "1080", "container": "mp4",
  "turbo": true, "playlist": false
}'

curl localhost:3000/api/jobs                       # queue state
curl -X POST localhost:3000/api/jobs/<id>/pause    # pause | resume | cancel | retry
curl -X DELETE localhost:3000/api/jobs/<id>        # forget job
curl -X POST localhost:3000/api/analyze -d '{"url":"…"}' -H 'content-type: application/json'
curl localhost:3000/api/files                      # library
curl 'localhost:3000/api/files/raw?path=file.mp4'  # stream (range requests supported)
curl -X POST localhost:3000/api/settings -d '{"connections":32,"rateLimit":2048}' \
  -H 'content-type: application/json'
curl -N localhost:3000/api/events                  # SSE progress stream
```

### Job options

| Option | Values | Default |
| --- | --- | --- |
| `kind` | `auto`, `media`, `torrent`, `direct` | `auto` |
| `mode` | `video`, `audio` | `video` |
| `quality` | `best`, `2160`, `1440`, `1080`, `720`, `480`, `360` | `best` |
| `audioFormat` | `mp3`, `m4a`, `opus`, `flac`, `wav`, `best` | `mp3` |
| `container` | `auto`, `mp4`, `mkv`, `webm` | `auto` |
| `playlist` | boolean — download the whole playlist | `false` |
| `turbo` | boolean — use aria2c as yt-dlp's downloader | `true` |
| `embedThumbnail` / `embedMetadata` / `embedSubs` / `sponsorblock` | boolean | metadata on |
| `filename` | override the output name (direct downloads) | auto |

---

## How it works

```
public/            dashboard (vanilla JS, no build step)
server/index.js    HTTP API, SSE, range-capable file streaming
server/jobs.js     queue, yt-dlp supervision, progress parsing
server/aria2.js    aria2 JSON-RPC client (one daemon, per-job gids)
server/sites.js    extractor catalogue generated from yt-dlp
server/tools.js    binary discovery + first-run bootstrap
scripts/           installer + doctor
data/              state.json, sites cache, aria2 session   (gitignored)
downloads/         output folder                            (gitignored)
```

- **aria2** runs as a single RPC daemon on a random localhost port with a
  per-process secret token. Jobs are added as gids and polled in one
  `system.multicall` round trip every 800 ms — that's where the exact byte
  counters, speeds, ETA and connection/peer counts come from.
- **yt-dlp** runs one process per job with a machine-readable progress template
  (`--progress-template "download:VYTPRG|…"`), so nothing is screen-scraped.
  The final path arrives through `--print after_move:VYTFILE|%(filepath)s`.
- Processes and shells are never involved: every command is `spawn()`ed with an
  argv array, and file paths are validated against the downloads directory.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `aria2c and/or yt-dlp missing` at boot | `npm run bootstrap` (or install `aria2` + `yt-dlp` with your package manager) |
| A site suddenly fails | `yt-dlp` is behind — `pip install -U yt-dlp` (extractors change constantly) |
| Audio extraction fails | ffmpeg missing — `npm run bootstrap`, then **Settings → Re-detect tools** |
| `EADDRINUSE` | another process owns the port: `PORT=3001 npm start` |
| Corporate TLS proxy blocks a link | set `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` for the metadata probe |
| Downloads folder full / elsewhere | start with `VYTRON_DOWNLOAD_DIR=/mnt/media` |

## Legal

Download only what you have the right to download. Vytron is a thin front-end over
aria2 and yt-dlp; respecting each site's terms of service and local copyright law is
the operator's responsibility.

MIT licensed.
