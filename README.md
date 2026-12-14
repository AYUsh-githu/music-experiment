# Sonic

A personal, keyless music-streaming web application built with **Next.js 16 (App Router)**, **React 19**, and strict **TypeScript**.

## Features

- **Keyless streaming failover:** Resolves audio server-side across YouTube (`youtubei.js`), `yt-dlp`, JioSaavn (optional remote or local instance), and iTunes 30-second previews, piped through a same-origin range-aware proxy (`/api/proxy`).
- **Local-first library:** Favourites, play history (last 100 entries), and custom playlists live in browser IndexedDB (`sonic-library`), with atomic JSON backup export and merge/replace import under **Settings → Backup**.
- **Installable PWA:** Ships a Web App Manifest (`/manifest.webmanifest`) and PNG icons (`192x192`, `512x512`, maskable `512x512`, `180x180` Apple touch icon) without an offline service worker.
- **Hardened local server:** Binds `127.0.0.1` by default, enforces `Host` / `Origin` / `Sec-Fetch-Site` origin checks and token-bucket rate limits via `src/proxy.ts`, and denies unlisted loopback targets and untrusted redirects in `/api/proxy`.

## Prerequisites

- **Node.js `>= 20.9.0`**
- **Windows / cross-platform:** `bin/yt-dlp.exe` is fetched locally on demand rather than stored in Git.

## Getting Started

```powershell
npm install
npm run ytdlp:update
npm run dev
```

Open `http://127.0.0.1:3000` (or `http://localhost:3000`) in your browser.

For production builds:

```powershell
npm run build
npm start
```

### Optional LAN / Mobile Access

`npm run dev` and `npm start` bind `127.0.0.1`. To serve across your local network, bind `0.0.0.0` and explicitly list the allowed host/port in `SONIC_ALLOWED_HOSTS`:

```powershell
$env:SONIC_ALLOWED_HOSTS="192.168.1.50:3000"
npm run dev:lan
```

## Scripts

| Script | Purpose |
| --- | --- |
| `npm run dev` | Start Next.js dev server on `127.0.0.1` |
| `npm run dev:lan` | Start dev server on `0.0.0.0` (requires `SONIC_ALLOWED_HOSTS`) |
| `npm run dev:qa` | Start dev server on `127.0.0.1` with QA loopback origins enabled |
| `npm run build` | Production Next.js build |
| `npm start` | Start production server on `127.0.0.1` |
| `npm run start:lan` | Start production server on `0.0.0.0` |
| `npm run lint` | Run ESLint across app and unit tests |
| `npm test` | Run offline unit tests (`tests/unit/`) and QA scripts (`scripts/qa-*.ts`) |
| `npm run test:live` | Run offline tests + live `.mjs` verification against a running `dev:qa` server |
| `npm run check` | Run `tsc --noEmit`, `npm run lint`, and `npm test` |
| `npm run ytdlp:doctor` | Inspect Node, yt-dlp binary, JS runtime, and YouTube extraction status |
| `npm run ytdlp:update` | Download latest official yt-dlp release, verify SHA-256, and update `bin/yt-dlp.exe` |

## Environment Variables

All environment variables are optional; see [`.env.example`](.env.example) for the full documented list (`STREAM_STRATEGY`, `YTDLP_PATH`, `YTDLP_JS_RUNTIMES`, `SAAVN_API_BASE`, `SONIC_ALLOWED_HOSTS`, `PROXY_HEADER_TIMEOUT_MS`, `LRCLIB_API_BASE`, and `SEARCH_ENRICH_BUDGET_MS`).
