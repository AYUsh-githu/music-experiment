/**
 * qa-proxy.mjs — verifies /api/proxy streaming & SSRF redirect rules against
 * local 127.0.0.1 HTTP origin servers on fixed QA ports.
 *
 * Usage:
 *   node scripts/qa-proxy.mjs [baseUrl] [--case=a|b|c|d|e|f|g]
 *
 * Loopback is restricted by default unless SONIC_PROXY_TEST_ORIGINS lists
 * the exact host:port test origins (127.0.0.1:4101,127.0.0.1:4102). Start the
 * dev server with `npm run dev:qa` before running this script.
 */
import * as http from "node:http";

const PRIMARY_PORT = 4101;
const SECONDARY_PORT = 4102;
const UNLISTED_PORT = 4103;

const args = process.argv.slice(2);
const baseArg = args.find((a) => !a.startsWith("--"));
const caseArg = args.find((a) => a.startsWith("--case="))?.split("=")[1];
const BASE = (baseArg ?? "http://127.0.0.1:3000").replace(/\/+$/, "");

function proxyUrlFor(port, pathStr = "/audio.bin") {
  const host = `http://127.0.0.1:${port}`;
  return (
    `${BASE}/api/proxy` +
    `?host=${encodeURIComponent(host)}` +
    `&path=${encodeURIComponent(pathStr)}` +
    `&params=` +
    `&mime=${encodeURIComponent("audio/mpeg")}`
  );
}

function startOriginOnPort(port, handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => {
      resolve({ server, port });
    });
  });
}

function closeOrigin(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

/** (a) Headers immediately, drip bytes > 25s — must stream past 20s without cutoff. */
async function caseA() {
  let interval;
  const { server, port } = await startOriginOnPort(PRIMARY_PORT, (_req, res) => {
    res.writeHead(200, { "Content-Type": "audio/mpeg", "Accept-Ranges": "bytes" });
    let count = 0;
    interval = setInterval(() => {
      count += 1;
      if (!res.destroyed) {
        res.write(Buffer.from(`chunk-${String(count).padStart(2, "0")}\n`));
      }
      if (count >= 26) {
        clearInterval(interval);
        res.end();
      }
    }, 1000);
    res.on("close", () => clearInterval(interval));
  });

  const t0 = Date.now();
  try {
    const res = await fetch(proxyUrlFor(port));
    if (res.status !== 200 || !res.body) {
      throw new Error(`expected 200 with body, got ${res.status}`);
    }
    const reader = res.body.getReader();
    let totalBytes = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
    }
    const elapsedMs = Date.now() - t0;
    if (elapsedMs < 24_000 || totalBytes < 26 * 9) {
      throw new Error(
        `stream cut early: elapsed=${elapsedMs}ms bytes=${totalBytes} (expected >=24000ms and >=234 bytes)`,
      );
    }
    console.log(`PASS (a): streamed ${totalBytes} bytes over ${elapsedMs}ms (>25s)`);
  } finally {
    clearInterval(interval);
    await closeOrigin(server);
  }
}

/** (b) Never send headers — must return 504 PROXY_TIMEOUT within header timeout. */
async function caseB() {
  const openRes = [];
  const { server, port } = await startOriginOnPort(PRIMARY_PORT, (_req, res) => {
    openRes.push(res);
  });

  const expectedTimeoutMs = Number(process.env.PROXY_HEADER_TIMEOUT_MS || "2000");
  const maxAllowedMs = expectedTimeoutMs + 4000;
  const t0 = Date.now();
  try {
    const res = await fetch(proxyUrlFor(port));
    const elapsedMs = Date.now() - t0;
    const body = await res.json().catch(() => null);
    if (res.status !== 504 || body?.code !== "PROXY_TIMEOUT") {
      throw new Error(
        `expected 504 PROXY_TIMEOUT, got ${res.status} ${JSON.stringify(body)} in ${elapsedMs}ms`,
      );
    }
    if (elapsedMs > maxAllowedMs) {
      throw new Error(`504 took too long: ${elapsedMs}ms > ${maxAllowedMs}ms`);
    }
    console.log(`PASS (b): returned 504 PROXY_TIMEOUT in ${elapsedMs}ms`);
  } finally {
    for (const r of openRes) {
      try { r.destroy(); } catch {}
    }
    await closeOrigin(server);
  }
}

/** (c) Client aborts mid-stream — origin socket must close promptly. */
async function caseC() {
  let originClosed = false;
  let resolveClosed;
  const closedPromise = new Promise((r) => {
    resolveClosed = r;
  });
  let interval;

  const { server, port } = await startOriginOnPort(PRIMARY_PORT, (req, res) => {
    res.writeHead(200, { "Content-Type": "audio/mpeg" });
    res.write(Buffer.alloc(1024, 0x41));
    interval = setInterval(() => {
      if (!res.destroyed) res.write(Buffer.alloc(1024, 0x42));
    }, 250);
    const markClosed = () => {
      if (!originClosed) {
        originClosed = true;
        clearInterval(interval);
        resolveClosed();
      }
    };
    req.on("close", markClosed);
    res.on("close", markClosed);
  });

  try {
    const ac = new AbortController();
    const res = await fetch(proxyUrlFor(port), { signal: ac.signal });
    if (res.status !== 200 || !res.body) {
      throw new Error(`expected 200, got ${res.status}`);
    }
    const reader = res.body.getReader();
    await reader.read();
    ac.abort();
    await reader.cancel().catch(() => {});

    await Promise.race([
      closedPromise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("origin socket did not close within 4000ms after client abort")), 4000),
      ),
    ]);
    console.log("PASS (c): client abort closed origin socket promptly");
  } finally {
    clearInterval(interval);
    await closeOrigin(server);
  }
}

/** (d) Range request returns 206 Partial Content with Content-Range and exact slice. */
async function caseD() {
  const payload = Buffer.from(Array.from({ length: 100 }, (_, i) => i));
  const { server, port } = await startOriginOnPort(PRIMARY_PORT, (req, res) => {
    const range = req.headers.range;
    if (range === "bytes=10-19") {
      const slice = payload.subarray(10, 20);
      res.writeHead(206, {
        "Content-Type": "audio/mpeg",
        "Accept-Ranges": "bytes",
        "Content-Range": "bytes 10-19/100",
        "Content-Length": String(slice.length),
      });
      res.end(slice);
    } else {
      res.writeHead(200, {
        "Content-Type": "audio/mpeg",
        "Accept-Ranges": "bytes",
        "Content-Length": String(payload.length),
      });
      res.end(payload);
    }
  });

  try {
    const res = await fetch(proxyUrlFor(port), {
      headers: { Range: "bytes=10-19" },
    });
    const bytes = Buffer.from(await res.arrayBuffer());
    const cr = res.headers.get("content-range");
    if (res.status !== 206 || cr !== "bytes 10-19/100" || bytes.length !== 10) {
      throw new Error(
        `expected 206 bytes 10-19/100 (10 bytes), got ${res.status} cr=${cr} len=${bytes.length}`,
      );
    }
    if (!bytes.equals(payload.subarray(10, 20))) {
      throw new Error("206 payload slice bytes mismatch");
    }
    console.log("PASS (d): Range request returned 206 with Content-Range: bytes 10-19/100");
  } finally {
    await closeOrigin(server);
  }
}

/** (e) Loopback target on an unlisted port gets 400 FORBIDDEN_HOST without connecting. */
async function caseE() {
  let hit = false;
  const { server, port } = await startOriginOnPort(UNLISTED_PORT, (_req, res) => {
    hit = true;
    res.writeHead(200);
    res.end("secret");
  });

  try {
    const res = await fetch(proxyUrlFor(port));
    const body = await res.json().catch(() => null);
    if (res.status !== 400 || body?.code !== "FORBIDDEN_HOST") {
      throw new Error(`expected 400 FORBIDDEN_HOST, got ${res.status} ${JSON.stringify(body)}`);
    }
    if (hit) {
      throw new Error("unlisted loopback origin was unexpectedly contacted");
    }
    console.log(`PASS (e): unlisted loopback port ${port} blocked with 400 FORBIDDEN_HOST`);
  } finally {
    await closeOrigin(server);
  }
}

/** (f) 302 from an allowed origin to a disallowed host is NOT followed. */
async function caseF() {
  let disallowedHit = false;
  const target = await startOriginOnPort(UNLISTED_PORT, (_req, res) => {
    disallowedHit = true;
    res.writeHead(200);
    res.end("should never reach");
  });
  const origin = await startOriginOnPort(PRIMARY_PORT, (_req, res) => {
    res.writeHead(302, {
      Location: `http://127.0.0.1:${UNLISTED_PORT}/forbidden`,
    });
    res.end();
  });

  try {
    const res = await fetch(proxyUrlFor(PRIMARY_PORT));
    const body = await res.json().catch(() => null);
    if (res.status !== 400 || body?.code !== "FORBIDDEN_HOST") {
      throw new Error(`expected 400 FORBIDDEN_HOST, got ${res.status} ${JSON.stringify(body)}`);
    }
    if (disallowedHit) {
      throw new Error("proxy followed 302 to disallowed target");
    }
    console.log("PASS (f): 302 to disallowed host blocked with 400 FORBIDDEN_HOST");
  } finally {
    await closeOrigin(origin.server);
    await closeOrigin(target.server);
  }
}

/** (g) 302 from an allowed origin to another allowed test origin is followed once. */
async function caseG() {
  let targetHits = 0;
  const expected = Buffer.from("redirected-audio-bytes");
  const target = await startOriginOnPort(SECONDARY_PORT, (_req, res) => {
    targetHits += 1;
    res.writeHead(200, {
      "Content-Type": "audio/mpeg",
      "Content-Length": String(expected.length),
    });
    res.end(expected);
  });
  const origin = await startOriginOnPort(PRIMARY_PORT, (_req, res) => {
    res.writeHead(302, {
      Location: `http://127.0.0.1:${SECONDARY_PORT}/final.mp3`,
    });
    res.end();
  });

  try {
    const res = await fetch(proxyUrlFor(PRIMARY_PORT));
    const bytes = Buffer.from(await res.arrayBuffer());
    if (res.status !== 200 || !bytes.equals(expected) || targetHits !== 1) {
      throw new Error(
        `expected 200 with redirected payload (hits=${targetHits}), got ${res.status} bytes=${bytes.toString()}`,
      );
    }
    console.log("PASS (g): 302 to allowed test origin followed once cleanly");
  } finally {
    await closeOrigin(origin.server);
    await closeOrigin(target.server);
  }
}

const CASES = { a: caseA, b: caseB, c: caseC, d: caseD, e: caseE, f: caseF, g: caseG };

async function main() {
  const toRun = caseArg ? [caseArg] : ["a", "b", "c", "d", "e", "f", "g"];
  for (const key of toRun) {
    const fn = CASES[key];
    if (!fn) throw new Error(`Unknown case: ${key}`);
    await fn();
  }
  console.log(`\nqa-proxy: ${toRun.length}/${toRun.length} passed`);
}

main().catch((err) => {
  console.error("FAIL:", err?.message ?? err);
  process.exitCode = 1;
});
