# Sluice

A free YouTube downloader with a real pipeline behind it. Paste a link, pick any quality
YouTube publishes for the video (up to 2160p, or 4320p where it exists), and get one file
with picture and sound joined. No account.

Use it for video you made, video in the public domain or under a Creative Commons licence,
or video you have permission to save.

## Run it on your own machine

You need **Node.js 20 or newer**, **npm**, and **PostgreSQL** (14 or newer — or Docker).

```bash
# 1. install dependencies (this also fetches the ffmpeg binary, ~80 MB)
npm install

# 2. a database to talk to — pick one:
#    a) PostgreSQL already running: create a database and put its URL in .env
#    b) Docker shortcut:
docker run -d --name sluice-db -p 5432:5432 \
  -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=sluice postgres:16

cp .env.example .env        # then edit DATABASE_URL if needed

# 3. build and start
npm run build
npm start                   # open http://localhost:3000
```

Notes:

- The tables are created automatically the first time the server starts. No migration
  command is needed.
- The download engine (yt-dlp) is fetched from its official release channel the first time
  you paste a link, and refreshed when it is more than three days old.
- Keep it to video you made, video in the public domain or under a Creative Commons
  licence, or video you have permission to save.

## How a link becomes a file

1. **Read** — `POST /api/analyze` asks the engine (yt-dlp) for the video's manifest and
   reduces ~60 raw formats to a ladder: one row per resolution / frame rate / dynamic range,
   one option per codec, each already paired with the right sound stream and container.
   Results are cached in Postgres for 30 minutes.
2. **Queue** — `POST /api/jobs` validates the choice against the stored analysis (the browser
   never supplies stream ids), writes a row, and puts the transfer in line. A fixed number
   of transfers run at once.
3. **Pull + join** — the engine fetches the picture and sound streams; ffmpeg copies them
   into one container without re-encoding. Progress is tracked per stream.
4. **Serve** — `GET /api/jobs/:id/file` streams the result with Range support, so large
   files can be paused and resumed.
5. **Hold, then delete** — finished files are kept for 60 minutes, then removed by a janitor.

## Backend pieces

| File | Role |
| --- | --- |
| `src/lib/engine.ts` | Finds or downloads yt-dlp on first use, refreshes it when stale, locates ffmpeg |
| `src/lib/analyze.ts` | Manifest → quality ladder; client fallbacks; Postgres cache; in-flight de-duplication |
| `src/lib/queue.ts` | Persistent queue, concurrency slots, live progress, cancel, stall watchdog, expiry janitor, crash recovery |
| `src/lib/errors.ts` | Turns raw engine output into messages a person can act on |
| `src/lib/rate-limit.ts` | Token buckets per client |
| `src/instrumentation.ts` | Warms the engine and settles interrupted transfers at startup |

## API

| Route | Purpose |
| --- | --- |
| `POST /api/analyze` `{ url }` | Video details and every quality on offer |
| `GET /api/jobs` | This browser's transfers (scoped by the `x-sluice-key` header) |
| `POST /api/jobs` `{ videoId, kind, formatId \| audio }` or `{ retryOf }` | Start a transfer |
| `GET /api/jobs/:id` | Snapshot of one transfer |
| `GET /api/jobs/:id/events` | Live progress (Server-Sent Events) |
| `GET /api/jobs/:id/file` | The finished file |
| `GET /get/:id` (page) | One file on its own page; starts the download when opened in a normal tab |
| `DELETE /api/jobs/:id` | Cancel an active transfer, or remove a finished one and its file |
| `GET /api/engine` | Engine versions and queue load |
| `GET /api/health` | Database health |

## Configuration (all optional)

| Variable | Default | Purpose |
| --- | --- | --- |
| `SLUICE_DATA_DIR` | `<tmp>/sluice` | Engine binaries, cache and transfer files |
| `SLUICE_MAX_CONCURRENT` | `2` | Transfers that run at the same time |
| `SLUICE_FILE_TTL_MINUTES` | `60` | How long a finished file is held |
| `SLUICE_MAX_GB` | `12` | Largest single file accepted |
| `YTDLP_PATH`, `FFMPEG_PATH` | — | Use specific binaries instead of the managed ones |
| `YTDLP_PROXY` | — | Route engine traffic through a proxy |
| `YTDLP_COOKIES_FILE` | — | Netscape cookies file for hosts YouTube challenges |

## Getting the file onto the device

- At the top level of a browser tab, a transfer started on the page downloads by itself
  when it is ready; a bar confirms it and offers "Download again".
- Inside an embedded preview, browsers can refuse downloads — silently, if the frame is
  sandboxed without `allow-downloads`. No page can override that, so the app never relies
  on it: the bar says "Your file is ready" and offers every route that still works there —
  **Download file**, **Play here** (plays from the server inside the page), and
  **Copy the link** (`/get/:id`, which starts the download in a normal browser tab).

## When YouTube limits the server

YouTube decides per network address which of its player clients it will answer. From an
address it trusts, the default clients return the whole ladder, 4K and up. From one it
doesn't — common for data-centre addresses — they demand a sign-in ("confirm you're not a
bot"), while a few other clients still hand over H.264 up to 1080p.

`src/lib/analyze.ts` handles this in the open:

1. Ask the default way.
2. If that is refused or comes back thin, try a standalone `web_embedded` request, then
   the other clients that might still answer; keep the **best** ladder, not the first.
3. Mark the result `limited`, show a notice with a "Check again" button, and trust it for
   two minutes only — so the full ladder returns on its own once the limit lifts.

Nothing in the app can restore 4K while the address is refused. A proxy (`YTDLP_PROXY`) or
a cookies file (`YTDLP_COOKIES_FILE`) can, as can running it from a connection YouTube trusts.

## Limits worth knowing

- The queue lives in one server process. Running several instances needs a shared queue.
- One video per link. Playlists, live streams in progress, and age-restricted or
  members-only videos are not handled.
- The tables are created automatically on first start (`src/db/ensure.ts`), matching
  `src/db/schema.ts`; `drizzle-kit push` is not required.
