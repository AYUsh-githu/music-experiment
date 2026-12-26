import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyCorsHeaders,
  classifyApiRateBucket,
  clampNumericParam,
  consumeRateLimit,
  createRateLimiterStore,
  evaluateApiRequest,
  isAllowedAuthority,
  isAllowedCorsOrigin,
  loadApiGuardConfig,
  parseAuthority,
  parseRequiredTextParam,
  parseVideoIdParam,
} from "@/lib/server/apiGuard";

describe("apiGuard Host / Origin / Sec-Fetch-Site validation", () => {
  it("allows localhost, 127.0.0.1, and [::1] on any port, rejecting missing/evil hosts", () => {
    const cfg = loadApiGuardConfig({});

    for (const host of [
      "localhost",
      "LOCALHOST:3000",
      "127.0.0.1:3000",
      "127.0.0.1:8080",
      "[::1]",
      "[::1]:3000",
    ]) {
      const res = evaluateApiRequest({ path: "/api/health", host }, cfg);
      assert.equal(res.allow, true, `Expected allowed for Host=${host}`);
    }

    for (const badHost of [
      undefined,
      null,
      "",
      "   ",
      "evil.example",
      "127.0.0.1.evil.example",
      "localhost.:3000",
      "user@localhost:3000",
      "localhost:99999",
      "localhost:",
    ]) {
      const res = evaluateApiRequest({ path: "/api/health", host: badHost }, cfg);
      assert.deepEqual(res, { allow: false, status: 403, code: "FORBIDDEN_ORIGIN" });
    }
  });

  it("parses SONIC_ALLOWED_HOSTS with optional ports and IPv6 literals", () => {
    const cfg = loadApiGuardConfig({
      SONIC_ALLOWED_HOSTS: "192.168.1.42, phone.local:3000, [fe80::1]:3000, *.evil",
    });
    // Wildcards must be ignored by parseAuthority.
    assert.equal(parseAuthority("*.evil"), null);

    assert.equal(
      evaluateApiRequest({ path: "/api/search", host: "192.168.1.42:3000" }, cfg).allow,
      true
    );
    assert.equal(
      evaluateApiRequest({ path: "/api/search", host: "192.168.1.42:8080" }, cfg).allow,
      true
    );
    assert.equal(
      evaluateApiRequest({ path: "/api/search", host: "phone.local:3000" }, cfg).allow,
      true
    );
    assert.equal(
      evaluateApiRequest({ path: "/api/search", host: "phone.local:4000" }, cfg).allow,
      false
    );
    assert.equal(
      evaluateApiRequest({ path: "/api/search", host: "[FE80::1]:3000" }, cfg).allow,
      true
    );
  });

  it("auto-allows Vercel production, deployment, and branch hosts only when VERCEL=1", () => {
    const localCfg = loadApiGuardConfig({
      VERCEL_PROJECT_PRODUCTION_URL: "music-experiment.vercel.app",
      VERCEL_URL: "music-experiment-abc123.vercel.app",
      VERCEL_BRANCH_URL: "music-experiment-git-main.vercel.app",
    });
    assert.equal(
      evaluateApiRequest({ path: "/api/search", host: "music-experiment.vercel.app" }, localCfg)
        .allow,
      false,
    );

    const vercelCfg = loadApiGuardConfig({
      VERCEL: "1",
      VERCEL_PROJECT_PRODUCTION_URL: "music-experiment.vercel.app",
      VERCEL_URL: "music-experiment-abc123.vercel.app",
      VERCEL_BRANCH_URL: "music-experiment-git-main.vercel.app",
      SONIC_ALLOWED_HOSTS: "custom.example",
    });

    for (const host of [
      "music-experiment.vercel.app",
      "music-experiment-abc123.vercel.app",
      "music-experiment-git-main.vercel.app",
      "custom.example",
      "localhost:3000",
    ]) {
      assert.equal(
        evaluateApiRequest(
          {
            path: "/api/stream",
            host,
            origin: `https://${host}`,
            secFetchSite: "same-origin",
          },
          vercelCfg,
        ).allow,
        true,
        `Expected allowed on Vercel for host=${host}`,
      );
    }

    assert.equal(
      evaluateApiRequest({ path: "/api/stream", host: "evil.vercel.app" }, vercelCfg).allow,
      false,
    );

    const normalizedCfg = loadApiGuardConfig({
      VERCEL: "1",
      VERCEL_PROJECT_PRODUCTION_URL: "https://music-experiment.vercel.app/",
      VERCEL_URL: "https://preview-abc.vercel.app/some/path",
    });
    assert.equal(isAllowedAuthority("music-experiment.vercel.app", normalizedCfg), true);
    assert.equal(isAllowedAuthority("preview-abc.vercel.app", normalizedCfg), true);
    assert.equal(isAllowedAuthority("evil.example.com", normalizedCfg), false);
  });

  it("checks Origin and Sec-Fetch-Site headers strictly when present", () => {
    const cfg = loadApiGuardConfig({});

    assert.equal(
      evaluateApiRequest(
        {
          path: "/api/stream",
          host: "127.0.0.1:3000",
          origin: "http://localhost:3000",
          secFetchSite: "same-origin",
        },
        cfg
      ).allow,
      true
    );
    assert.equal(
      evaluateApiRequest(
        {
          path: "/api/stream",
          host: "localhost:3000",
          secFetchSite: "none",
        },
        cfg
      ).allow,
      true
    );

    for (const badOrigin of [
      "null",
      "",
      "https://evil.example",
      "http://127.0.0.1.evil.example",
      "http://user@localhost:3000",
      "ftp://localhost:3000",
      "http://localhost:3000/path",
    ]) {
      const r = evaluateApiRequest(
        { path: "/api/stream", host: "localhost:3000", origin: badOrigin },
        cfg
      );
      assert.equal(r.allow, false, `Expected rejected Origin=${badOrigin}`);
    }

    for (const badSite of ["cross-site", "same-site", "bogus"]) {
      const r = evaluateApiRequest(
        { path: "/api/stream", host: "localhost:3000", secFetchSite: badSite },
        cfg
      );
      assert.equal(r.allow, false, `Expected rejected Sec-Fetch-Site=${badSite}`);
    }
  });

  it("allows split-deployment Vercel -> Render CORS requests and Range headers cleanly", () => {
    const renderCfg = loadApiGuardConfig({
      RENDER_EXTERNAL_HOSTNAME: "sonic-backend.onrender.com",
    });

    assert.equal(isAllowedCorsOrigin("https://music-experiment.vercel.app", renderCfg), true);
    assert.equal(isAllowedCorsOrigin("http://localhost:3000", renderCfg), true);
    assert.equal(isAllowedCorsOrigin("https://evil.example", renderCfg), false);

    assert.equal(
      evaluateApiRequest(
        {
          path: "/api/search",
          host: "sonic-backend.onrender.com",
          origin: "https://music-experiment.vercel.app",
          secFetchSite: "cross-site",
        },
        renderCfg,
      ).allow,
      true,
    );

    assert.equal(
      evaluateApiRequest(
        {
          path: "/api/proxy",
          host: "sonic-backend.onrender.com",
          secFetchSite: "cross-site",
        },
        renderCfg,
      ).allow,
      true,
    );

    assert.equal(
      evaluateApiRequest(
        {
          path: "/api/proxy",
          host: "sonic-backend.onrender.com",
          origin: "https://evil.example",
          secFetchSite: "cross-site",
        },
        renderCfg,
      ).allow,
      false,
    );

    const headers = new Headers({ "Cross-Origin-Resource-Policy": "same-origin" });
    applyCorsHeaders(headers, "https://music-experiment.vercel.app", renderCfg, "/api/proxy");
    assert.equal(headers.get("Access-Control-Allow-Origin"), "https://music-experiment.vercel.app");
    assert.equal(headers.get("Access-Control-Allow-Methods"), "GET, POST, OPTIONS");
    assert.equal(headers.get("Access-Control-Allow-Headers"), "Content-Type, Range");
    assert.equal(
      headers.get("Access-Control-Expose-Headers"),
      "Content-Range, Accept-Ranges, Content-Length, Content-Type",
    );
    assert.equal(headers.get("Cross-Origin-Resource-Policy"), "cross-origin");
    assert.equal(headers.get("Vary"), "Origin");

    const proxyNoOrigin = new Headers({ "Cross-Origin-Resource-Policy": "same-origin" });
    applyCorsHeaders(proxyNoOrigin, null, renderCfg, "/api/proxy");
    assert.equal(proxyNoOrigin.get("Cross-Origin-Resource-Policy"), "cross-origin");
    assert.equal(proxyNoOrigin.get("Access-Control-Allow-Origin"), null);
  });
});

describe("apiGuard token-bucket rate limiter & R3 input validators", () => {
  it("classifies routes cleanly and exempts /api/proxy and shallow /api/health", () => {
    assert.equal(classifyApiRateBucket("/api/proxy", ""), null);
    assert.equal(classifyApiRateBucket("/api/health", ""), null);
    assert.equal(classifyApiRateBucket("/api/health", "deep=0"), null);
    assert.equal(classifyApiRateBucket("/api/health", "deep=1"), "healthDeep");
    assert.equal(classifyApiRateBucket("/api/stream"), "stream");
    assert.equal(classifyApiRateBucket("/api/search"), "browse");
    assert.equal(classifyApiRateBucket("/api/related"), "browse");
    assert.equal(classifyApiRateBucket("/api/lyrics"), "browse");
    assert.equal(classifyApiRateBucket("/api/trending"), "browse");
  });

  it("enforces token capacity, Retry-After, and refill using injected clock", () => {
    const store = createRateLimiterStore();
    let clock = 1_000_000;

    // /api/stream: capacity 20, refill 1/s.
    for (let i = 0; i < 20; i += 1) {
      const d = consumeRateLimit("stream", { store, now: clock });
      assert.equal(d.limited, false);
    }
    const denied = consumeRateLimit("stream", { store, now: clock });
    assert.deepEqual(denied, {
      limited: true,
      status: 429,
      code: "RATE_LIMITED",
      retryAfterSec: 1,
    });

    // Advance 999 ms -> still short of 1 full token.
    clock += 999;
    assert.equal(consumeRateLimit("stream", { store, now: clock }).limited, true);

    // Advance 2 ms (total +1001ms) -> 1 token refilled cleanly.
    clock += 2;
    assert.equal(consumeRateLimit("stream", { store, now: clock }).limited, false);

    // Exempt paths stay unlimited regardless of store state.
    for (let i = 0; i < 100; i += 1) {
      assert.equal(consumeRateLimit(null, { store, now: clock }).limited, false);
    }

    // /api/health?deep=1: capacity 3, refill 1 per 20s.
    assert.equal(consumeRateLimit("healthDeep", { store, now: clock }).limited, false);
    assert.equal(consumeRateLimit("healthDeep", { store, now: clock }).limited, false);
    assert.equal(consumeRateLimit("healthDeep", { store, now: clock }).limited, false);
    const deepDenied = consumeRateLimit("healthDeep", { store, now: clock });
    assert.equal(deepDenied.limited, true);
    if (deepDenied.limited) {
      assert.equal(deepDenied.retryAfterSec, 20);
    }
    clock += 20_000;
    assert.equal(consumeRateLimit("healthDeep", { store, now: clock }).limited, false);
  });

  it("isolates rate buckets per client IP and bounds map size", () => {
    const store = createRateLimiterStore();
    const now = 5_000_000;

    for (let i = 0; i < 20; i += 1) {
      assert.equal(
        consumeRateLimit("stream", { store, now, clientKey: "1.1.1.1" }).limited,
        false,
      );
    }
    assert.equal(
      consumeRateLimit("stream", { store, now, clientKey: "1.1.1.1" }).limited,
      true,
    );
    // Different visitor IP gets its own independent bucket.
    assert.equal(
      consumeRateLimit("stream", { store, now, clientKey: "2.2.2.2" }).limited,
      false,
    );

    // Bounded map evicts oldest entry once maxBuckets is reached.
    const smallStore = createRateLimiterStore();
    for (let i = 0; i < 5; i += 1) {
      consumeRateLimit("browse", {
        store: smallStore,
        now,
        clientKey: `10.0.0.${i}`,
        maxBuckets: 3,
      });
    }
    assert.equal(smallStore.size, 3);
  });

  it("enforces R3 query limits on text params, videoId, and numeric bounds", () => {
    assert.equal(parseRequiredTextParam("   ", "search query").ok, false);
    assert.equal(parseRequiredTextParam("a".repeat(201), "search query").ok, false);
    assert.deepEqual(parseRequiredTextParam(`  ${"a".repeat(200)}  `, "search query"), {
      ok: true,
      value: "a".repeat(200),
    });

    assert.equal(parseVideoIdParam("jNQXAC9IVRw", { required: true }).ok, true);
    assert.equal(parseVideoIdParam("saavn_track-01", { required: true }).ok, true);
    assert.equal(parseVideoIdParam("../etc/passwd", { required: false }).ok, false);
    assert.equal(parseVideoIdParam("bad id spaces", { required: false }).ok, false);
    assert.equal(parseVideoIdParam("a".repeat(65), { required: false }).ok, false);
    assert.equal(parseVideoIdParam("", { required: true }).ok, false);
    assert.equal(parseVideoIdParam("", { required: false }).ok, true);

    assert.equal(clampNumericParam("999", 12, 1, 50), 50);
    assert.equal(clampNumericParam("-5", 12, 1, 50), 1);
    assert.equal(clampNumericParam("abc", 12, 1, 50), 12);
  });
});
