<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Project conventions

- **Runtime & tooling:** Windows-first PowerShell/cmd compatibility; Node `>= 20.9.0`. New scripts must be Node (`.mjs` or `.ts` via `tsx`) with zero bash dependencies and zero new npm runtime/dev dependencies.
- **Type safety & lint:** TypeScript `strict` (no `any`) and `eslint` (including `react-hooks` rules — never disable them). Keep existing API shapes additive (optional fields only) and never bump IndexedDB `DB_VERSION = 1`.
- **Server singletons:** Anchor caches, telemetry, in-flight maps, and rate-limiter buckets on `globalThis` under namespaced keys so Next dev route bundles stay unified. Every cache has a bounded size and TTL.
- **Pure logic & deterministic testing:** Keep stateful logic pure with injected time/randomness seeds (`playerReducer.ts`, `libraryBackup.ts`, `match.ts`, `lyricsMatch.ts`, `playbackRecovery.ts`, `apiGuard.ts`, `proxyPolicy.ts`). Tests use `node:test` + `node:assert/strict` in `tests/unit/` and run via `npm test`.
- **Client external stores:** Follow `playState.ts` / `favoritesStore.ts` / `progressStore.ts` using `useSyncExternalStore` with stable snapshots and SSR-safe `getServerSnapshot`.
- **Security & privacy invariants:**
  - `/api/proxy` allows HTTPS `:443` only for listed CDN hosts and allows loopback strictly via `loadProxyPolicy()` (`SAAVN_API_BASE` loopback or non-prod `SONIC_PROXY_TEST_ORIGINS`), using manual redirect validation (`<= 3` hops).
  - `src/proxy.ts` enforces Host/Origin/`Sec-Fetch-Site` (`SONIC_ALLOWED_HOSTS` opt-in for LAN), token-bucket rate limits, security headers (`nosniff`, `same-origin`), and `R3` parameter bounds on `/api/*`.
  - Never log or expose raw upstream stream URLs, cookies, env values, filesystem paths, stack traces, or lyric text.
  - Keep `<audio data-sonic-audio>` free of `AudioContext` / `MediaElementSource` wrappers.
