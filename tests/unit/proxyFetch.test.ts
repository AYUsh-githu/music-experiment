import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { streamCache } from "@/lib/server/cache";
import { loadProxyPolicy } from "@/lib/server/proxyPolicy";
import {
  configureProxyNetworkDefaults,
  fetchWithValidatedRedirects,
  isRetryableNetworkError,
} from "@/lib/server/proxyFetch";
import { GET } from "@/app/api/proxy/route";

function codeError(code: string, message = code): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

describe("proxyFetch", () => {
  it("classifies transient network error codes and rejects AbortError / non-network errors", () => {
    const transientCodes = [
      "UND_ERR_CONNECT_TIMEOUT",
      "ETIMEDOUT",
      "ECONNRESET",
      "ECONNREFUSED",
      "UND_ERR_SOCKET",
      "EAI_AGAIN",
    ];
    for (const code of transientCodes) {
      assert.equal(isRetryableNetworkError(codeError(code)), true);
      const wrapped = new TypeError("fetch failed", { cause: codeError(code) });
      assert.equal(isRetryableNetworkError(wrapped), true);
    }

    const connectNamed = new Error("Connect Timeout Error");
    connectNamed.name = "ConnectTimeoutError";
    assert.equal(isRetryableNetworkError(connectNamed), true);

    const agg = new AggregateError([codeError("ECONNREFUSED")], "All failed");
    assert.equal(isRetryableNetworkError(agg), true);

    const abortErr = new DOMException("The operation was aborted", "AbortError");
    assert.equal(isRetryableNetworkError(abortErr), false);
    assert.equal(
      isRetryableNetworkError(new TypeError("aborted", { cause: abortErr })),
      false,
    );

    assert.equal(isRetryableNetworkError(new Error("Host not allowed")), false);
    assert.equal(isRetryableNetworkError(codeError("ERR_INVALID_URL")), false);
    assert.equal(isRetryableNetworkError(null), false);
  });

  it("retries transient fetch failures with backoff and succeeds once upstream recovers", async () => {
    const policy = loadProxyPolicy({});
    const delays: number[] = [];
    let calls = 0;

    const mockFetch: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) {
        throw new TypeError("fetch failed", {
          cause: codeError("UND_ERR_CONNECT_TIMEOUT"),
        });
      }
      if (calls === 2) {
        throw codeError("ECONNRESET");
      }
      return new Response("audio-ok", { status: 200 });
    };

    const res = await fetchWithValidatedRedirects(
      new URL("https://audio-ssl.itunes.apple.com/preview.m4a"),
      {},
      policy,
      {
        fetchFn: mockFetch,
        sleepFn: async (ms) => {
          delays.push(ms);
        },
      },
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.response.status, 200);
      assert.equal(await res.response.text(), "audio-ok");
    }
    assert.equal(calls, 3);
    assert.deepEqual(delays, [200, 500]);
  });

  it("returns 502 with retryExhausted after max retries and never retries 4xx or disallowed hosts", async () => {
    const policy = loadProxyPolicy({});
    let calls = 0;

    const alwaysTimeout: typeof fetch = async () => {
      calls += 1;
      throw new TypeError("fetch failed", {
        cause: codeError("UND_ERR_CONNECT_TIMEOUT"),
      });
    };

    const exhausted = await fetchWithValidatedRedirects(
      new URL("https://audio-ssl.itunes.apple.com/preview.m4a"),
      {},
      policy,
      {
        fetchFn: alwaysTimeout,
        sleepFn: async () => {},
      },
    );

    assert.deepEqual(exhausted, {
      ok: false,
      kind: "proxy_failed",
      status: 502,
      retryExhausted: true,
    });
    assert.equal(calls, 3);

    let statusCalls = 0;
    const forbiddenHttp = await fetchWithValidatedRedirects(
      new URL("https://audio-ssl.itunes.apple.com/preview.m4a"),
      {},
      policy,
      {
        fetchFn: async () => {
          statusCalls += 1;
          return new Response(null, { status: 403 });
        },
      },
    );
    assert.equal(forbiddenHttp.ok, true);
    if (forbiddenHttp.ok) assert.equal(forbiddenHttp.response.status, 403);
    assert.equal(statusCalls, 1);

    let ssrfCalls = 0;
    const blocked = await fetchWithValidatedRedirects(
      new URL("https://evil.example/payload"),
      {},
      policy,
      {
        fetchFn: async () => {
          ssrfCalls += 1;
          return new Response("nope");
        },
      },
    );
    assert.deepEqual(blocked, { ok: false, kind: "forbidden", status: 400 });
    assert.equal(ssrfCalls, 0);

    let redirCalls = 0;
    const badRedir = await fetchWithValidatedRedirects(
      new URL("https://audio-ssl.itunes.apple.com/start"),
      {},
      policy,
      {
        fetchFn: async () => {
          redirCalls += 1;
          return new Response(null, {
            status: 302,
            headers: { Location: "http://127.0.0.1:9999/internal" },
          });
        },
      },
    );
    assert.deepEqual(badRedir, { ok: false, kind: "forbidden", status: 400 });
    assert.equal(redirCalls, 1);
  });

  it("retries on per-attempt timeout when outerSignal stays live", async () => {
    const policy = loadProxyPolicy({});
    let calls = 0;

    const mockFetch: typeof fetch = (_input, init) => {
      calls += 1;
      if (calls === 1) {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              const err = new Error("Aborted by attempt timeout");
              err.name = "AbortError";
              reject(err);
            },
            { once: true },
          );
        });
      }
      return Promise.resolve(new Response("recovered", { status: 200 }));
    };

    const res = await fetchWithValidatedRedirects(
      new URL("https://audio-ssl.itunes.apple.com/preview.m4a"),
      {},
      policy,
      {
        attemptTimeoutMs: 25,
        fetchFn: mockFetch,
        sleepFn: async () => {},
      },
    );

    assert.equal(res.ok, true);
    assert.equal(calls, 2);
  });

  it("short-circuits immediately on outerSignal abort without retrying", async () => {
    const policy = loadProxyPolicy({});
    const outer = new AbortController();
    let calls = 0;

    const mockFetch: typeof fetch = (_input, init) => {
      calls += 1;
      assert.ok(init?.signal);
      outer.abort(new DOMException("client closed", "AbortError"));
      return Promise.reject(new DOMException("client closed", "AbortError"));
    };

    await assert.rejects(
      () =>
        fetchWithValidatedRedirects(
          new URL("https://audio-ssl.itunes.apple.com/preview.m4a"),
          {},
          policy,
          {
            outerSignal: outer.signal,
            fetchFn: mockFetch,
            sleepFn: async () => {
              throw new Error("sleep should not run after outer abort");
            },
          },
        ),
      (err: unknown) => (err as { name?: string })?.name === "AbortError",
    );
    assert.equal(calls, 1);

    let preCalls = 0;
    await assert.rejects(
      () =>
        fetchWithValidatedRedirects(
          new URL("https://audio-ssl.itunes.apple.com/preview.m4a"),
          {},
          policy,
          {
            outerSignal: outer.signal,
            fetchFn: async () => {
              preCalls += 1;
              return new Response("never");
            },
          },
        ),
      (err: unknown) => (err as { name?: string })?.name === "AbortError",
    );
    assert.equal(preCalls, 0);
  });

  it("invalidates streamCache entry via ck when /api/proxy returns 502 after exhausted retries", async () => {
    configureProxyNetworkDefaults();

    const cacheKey = "stream:yt:proxy_evict_test:best";
    streamCache.set(
      cacheKey,
      JSON.stringify({ url: "/api/proxy?test=1", format: "audio/x-m4a", expiresSec: 600 }),
    );
    assert.ok(streamCache.get(cacheKey));

    const prevOrigins = process.env.SONIC_PROXY_TEST_ORIGINS;
    const prevFetch = globalThis.fetch;
    process.env.SONIC_PROXY_TEST_ORIGINS = "127.0.0.1:4199";

    let attempts = 0;
    globalThis.fetch = (async () => {
      attempts += 1;
      throw new TypeError("fetch failed", {
        cause: codeError("UND_ERR_CONNECT_TIMEOUT"),
      });
    }) as typeof fetch;

    try {
      const reqUrl =
        "http://127.0.0.1:3000/api/proxy" +
        `?host=${encodeURIComponent("http://127.0.0.1:4199")}` +
        `&path=${encodeURIComponent("/stream.m4a")}` +
        "&params=" +
        `&mime=${encodeURIComponent("audio/x-m4a")}` +
        `&ck=${encodeURIComponent(cacheKey)}`;

      const response = await GET(new NextRequest(reqUrl));
      const body = (await response.json()) as { ok: boolean; code: string };

      assert.equal(response.status, 502);
      assert.equal(body.ok, false);
      assert.equal(body.code, "PROXY_FAILED");
      assert.equal(attempts, 3);
      assert.equal(streamCache.get(cacheKey), undefined);
    } finally {
      globalThis.fetch = prevFetch;
      if (prevOrigins === undefined) delete process.env.SONIC_PROXY_TEST_ORIGINS;
      else process.env.SONIC_PROXY_TEST_ORIGINS = prevOrigins;
      streamCache.delete(cacheKey);
    }
  });

  it("clamps open-ended Range: bytes=0- requests to 1.5 MiB 206 Partial Content chunks", async () => {
    const prevOrigins = process.env.SONIC_PROXY_TEST_ORIGINS;
    const prevFetch = globalThis.fetch;
    process.env.SONIC_PROXY_TEST_ORIGINS = "127.0.0.1:4198";

    const totalSize = 5 * 1024 * 1024;
    const chunkSize = Math.floor(1.5 * 1024 * 1024);
    const seenRanges: string[] = [];

    globalThis.fetch = (async (_url, init) => {
      const headers = new Headers(init?.headers);
      const range = headers.get("range") ?? "";
      seenRanges.push(range);
      const m = /^bytes=(\d+)-(\d+)$/.exec(range);
      assert.ok(m, `Expected bounded upstream range, got "${range}"`);
      const start = Number(m[1]);
      const end = Math.min(Number(m[2]), totalSize - 1);
      const len = end - start + 1;
      return new Response(new Uint8Array(Math.min(len, 16)), {
        status: 206,
        headers: {
          "Content-Type": "audio/mp4",
          "Content-Range": `bytes ${start}-${end}/${totalSize}`,
          "Accept-Ranges": "bytes",
          "Content-Length": String(len),
        },
      });
    }) as typeof fetch;

    try {
      const baseReq =
        "http://127.0.0.1:3000/api/proxy" +
        `?host=${encodeURIComponent("http://127.0.0.1:4198")}` +
        `&path=${encodeURIComponent("/preview.m4a")}` +
        "&params=" +
        `&mime=${encodeURIComponent("audio/mp4")}`;

      const res1 = await GET(
        new NextRequest(baseReq, { headers: { Range: "bytes=0-" } }),
      );
      assert.equal(res1.status, 206);
      assert.equal(res1.headers.get("content-range"), `bytes 0-${chunkSize - 1}/${totalSize}`);
      assert.equal(res1.headers.get("accept-ranges"), "bytes");
      assert.equal(res1.headers.get("content-length"), String(chunkSize));
      assert.equal(res1.headers.get("content-type"), "audio/mp4");
      assert.equal(seenRanges[0], `bytes=0-${chunkSize - 1}`);

      const nearEndStart = 5_000_000;
      const res2 = await GET(
        new NextRequest(baseReq, { headers: { Range: `bytes=${nearEndStart}-` } }),
      );
      assert.equal(res2.status, 206);
      assert.equal(
        res2.headers.get("content-range"),
        `bytes ${nearEndStart}-${totalSize - 1}/${totalSize}`,
      );
      assert.equal(
        res2.headers.get("content-length"),
        String(totalSize - nearEndStart),
      );
    } finally {
      globalThis.fetch = prevFetch;
      if (prevOrigins === undefined) delete process.env.SONIC_PROXY_TEST_ORIGINS;
      else process.env.SONIC_PROXY_TEST_ORIGINS = prevOrigins;
    }
  });
});
