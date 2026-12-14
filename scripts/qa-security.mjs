/**
 * qa-security.mjs — Live verification for Task 2 (Host/Origin/Sec-Fetch-Site
 * checks, rate limits, security headers, and R3 query bounds).
 *
 * Usage:
 *   node scripts/qa-security.mjs [baseUrl]
 */
import * as http from "node:http";

const BASE = (process.argv[2] ?? "http://127.0.0.1:3000").replace(/\/+$/, "");
const parsedBase = new URL(BASE);

function rawRequest(pathAndQuery, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsedBase.hostname,
        port: parsedBase.port || 80,
        path: pathAndQuery,
        method: "GET",
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (d) => chunks.push(d));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // ignore non-json
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function main() {
  // 1. Disallowed Host header -> 403 FORBIDDEN_ORIGIN.
  const evilHost = await rawRequest("/api/health", { Host: "evil.example:3000" });
  assert(
    evilHost.status === 403 && evilHost.json?.code === "FORBIDDEN_ORIGIN",
    `expected 403 FORBIDDEN_ORIGIN for evil Host, got ${evilHost.status} ${evilHost.text}`,
  );
  console.log("PASS (1): Host evil.example rejected with 403 FORBIDDEN_ORIGIN");

  // 2. Cross-site Origin -> 403 FORBIDDEN_ORIGIN.
  const evilOrigin = await rawRequest("/api/health", {
    Host: parsedBase.host,
    Origin: "https://evil.example",
  });
  assert(
    evilOrigin.status === 403 && evilOrigin.json?.code === "FORBIDDEN_ORIGIN",
    `expected 403 FORBIDDEN_ORIGIN for evil Origin, got ${evilOrigin.status} ${evilOrigin.text}`,
  );
  console.log("PASS (2): cross-site Origin rejected with 403 FORBIDDEN_ORIGIN");

  // 3. Sec-Fetch-Site cross-site and same-site -> 403 FORBIDDEN_ORIGIN.
  for (const sfs of ["cross-site", "same-site"]) {
    const res = await rawRequest("/api/health", {
      Host: parsedBase.host,
      "Sec-Fetch-Site": sfs,
    });
    assert(
      res.status === 403 && res.json?.code === "FORBIDDEN_ORIGIN",
      `expected 403 FORBIDDEN_ORIGIN for Sec-Fetch-Site=${sfs}, got ${res.status} ${res.text}`,
    );
  }
  console.log("PASS (3): Sec-Fetch-Site cross-site & same-site rejected with 403");

  // 4. Absent headers + same-origin allowed, with required security headers & zero CORS.
  const absentRes = await rawRequest("/api/health", { Host: parsedBase.host });
  assert(absentRes.status === 200, `expected 200 for /api/health, got ${absentRes.status}`);
  assert(
    absentRes.headers["x-content-type-options"] === "nosniff",
    `missing X-Content-Type-Options: nosniff`,
  );
  assert(
    absentRes.headers["cross-origin-resource-policy"] === "same-origin",
    `missing Cross-Origin-Resource-Policy: same-origin`,
  );
  for (const h of Object.keys(absentRes.headers)) {
    assert(!h.toLowerCase().startsWith("access-control-allow-"), `unexpected CORS header ${h}`);
  }

  const sameOriginRes = await rawRequest("/api/health", {
    Host: parsedBase.host,
    Origin: BASE,
    "Sec-Fetch-Site": "same-origin",
  });
  assert(
    sameOriginRes.status === 200,
    `expected 200 for same-origin /api/health, got ${sameOriginRes.status}`,
  );
  console.log("PASS (4): same-origin & curl-style requests succeed with nosniff + same-origin CORP");

  // 5. R3 input limits: 201-char q & whitespace-only q -> 400 BAD_REQUEST.
  const tooLongQ = await rawRequest(`/api/search?q=${"x".repeat(201)}`, { Host: parsedBase.host });
  assert(
    tooLongQ.status === 400 && tooLongQ.json?.code === "BAD_REQUEST",
    `expected 400 BAD_REQUEST for 201-char q, got ${tooLongQ.status}`,
  );
  const wsQ = await rawRequest("/api/search?q=%20%20%20", { Host: parsedBase.host });
  assert(
    wsQ.status === 400 && wsQ.json?.code === "BAD_REQUEST",
    `expected 400 BAD_REQUEST for whitespace-only q, got ${wsQ.status}`,
  );
  const badVid = await rawRequest("/api/stream?videoId=bad%2F..id", { Host: parsedBase.host });
  assert(
    badVid.status === 400 && badVid.json?.code === "BAD_REQUEST",
    `expected 400 BAD_REQUEST for invalid videoId, got ${badVid.status}`,
  );
  console.log("PASS (5): 201-char q, whitespace q, and invalid videoId return 400 BAD_REQUEST");

  // 6. Burst of 40 /api/proxy requests (missing host -> fast 400) is NEVER rate-limited.
  const proxyStatuses = await Promise.all(
    Array.from({ length: 40 }, () => rawRequest("/api/proxy", { Host: parsedBase.host })),
  );
  const proxyLimited = proxyStatuses.filter((r) => r.status === 429).length;
  assert(proxyLimited === 0, `expected 0 rate-limited /api/proxy calls, got ${proxyLimited}`);
  console.log("PASS (6): /api/proxy is exempt from rate limiting (0/40 limited)");

  // 7. Burst of 40 /api/stream requests (empty query hits fast 400 validation) hits 429 + recovers.
  const burstResults = await Promise.all(
    Array.from({ length: 40 }, () => rawRequest("/api/stream", { Host: parsedBase.host })),
  );
  const limited = burstResults.filter((r) => r.status === 429);
  assert(limited.length >= 15, `expected >=15 429 responses in 40-req /api/stream burst, got ${limited.length}`);
  assert(
    limited.every((r) => r.json?.code === "RATE_LIMITED" && Number(r.headers["retry-after"]) >= 1),
    "429 responses must have code=RATE_LIMITED and Retry-After >= 1",
  );

  // Wait > 2s for 1+ /api/stream tokens to refill cleanly.
  await new Promise((r) => setTimeout(r, 2_200));
  const recovered = await rawRequest("/api/stream", { Host: parsedBase.host });
  assert(
    recovered.status !== 429,
    `expected /api/stream bucket recovery after 2.2s, still got ${recovered.status}`,
  );
  console.log(`PASS (7): /api/stream burst triggered ${limited.length}/40 429s with Retry-After and recovered`);
}

main().catch((err) => {
  console.error("FAIL:", err?.message ?? err);
  process.exitCode = 1;
});
