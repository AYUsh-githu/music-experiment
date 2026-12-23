FROM node:20-slim

# Install ffmpeg, python3 (for standalone yt-dlp zipapp), curl, and CA certs.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg python3 curl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# Download latest standalone yt-dlp executable and verify both binaries at build time.
RUN curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
  && chmod a+rx /usr/local/bin/yt-dlp \
  && yt-dlp --version \
  && ffmpeg -version | head -n 1

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

ENV NODE_ENV=production
ENV PORT=10000
EXPOSE 10000

# Optional YT_COOKIES_B64 is decoded once at container start into /tmp/cookies.txt
# so secrets never enter the image layer or source tree.
CMD ["sh", "-c", "if [ -n \"${YT_COOKIES_B64:-}\" ]; then printf '%s' \"$YT_COOKIES_B64\" | tr -d ' \\t\\r\\n' | base64 -d > /tmp/cookies.txt && chmod 600 /tmp/cookies.txt; fi; exec ./node_modules/.bin/next start -H 0.0.0.0 -p \"${PORT:-10000}\""]
