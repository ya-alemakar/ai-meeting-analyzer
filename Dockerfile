FROM node:24-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg python3 python3-venv ca-certificates \
    && python3 -m venv /opt/media-env \
    && /opt/media-env/bin/pip install --no-cache-dir 'yt-dlp[default]' \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .
RUN mkdir -p data /app/data \
    && ln -s /opt/media-env data/media-env \
    && chown -R node:node /app/data

USER node
EXPOSE 3000
CMD ["node", "server.mjs"]
