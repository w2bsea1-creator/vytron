# Vytron — aria2c + yt-dlp download manager
FROM node:22-bookworm-slim

# Native engines: aria2 (multi-connection + BitTorrent), ffmpeg (mux/extract), python for yt-dlp
RUN apt-get update \
 && apt-get install -y --no-install-recommends aria2 ffmpeg python3 python3-pip ca-certificates curl tini \
 && pip3 install --no-cache-dir --break-system-packages -U yt-dlp \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
COPY server ./server
COPY public ./public
COPY scripts ./scripts

RUN mkdir -p /app/data /app/downloads
ENV NODE_ENV=production \
    PORT=3000 \
    VYTRON_DOWNLOAD_DIR=/app/downloads \
    VYTRON_NO_INSTALL=1

EXPOSE 3000
VOLUME ["/app/downloads", "/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/status').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server/index.js"]
