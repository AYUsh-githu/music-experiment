/**
 * Optional, explicit-only proxy helper for YouTube InnerTube extraction.
 *
 * SAFETY CONTRACT:
 *   - NEVER fetches, scrapes, or hard-codes public proxy lists.
 *   - When `YT_SAFE_PROXIES` is empty or unset, returns `[]` and zero proxy
 *     code paths execute (pure direct client-based behaviour).
 *   - When configured by the operator (comma-separated `http://` or `https://`
 *     proxy URLs), prefers `https://` entries first, caps attempts at 3 per
 *     request, applies a short timeout (4s), and never logs credentials.
 */
import * as http from "node:http";
import * as https from "node:https";
import * as tls from "node:tls";
import * as zlib from "node:zlib";

export const YT_SAFE_PROXY_TIMEOUT_MS = 4_000;
export const YT_SAFE_MAX_PROXIES = 3;

export interface SafeProxyEntry {
  readonly url: URL;
  /** Effective numeric port (defaults to 443 for https, 80 for http). */
  readonly port: number;
  /** Redacted `${protocol}//${host}` label safe for logs (zero credentials). */
  readonly label: string;
  readonly isHttps: boolean;
  readonly authHeader?: string;
}

/** Formats a proxy URL without exposing any embedded `user:pass@` credentials. */
export function safeProxyLabel(url: URL): string {
  const effectivePort = url.port || (url.protocol === "https:" ? "443" : "80");
  const hasPortInHost = /:\d+$/.test(url.host);
  return hasPortInHost
    ? `${url.protocol}//${url.host}`
    : `${url.protocol}//${url.host}:${effectivePort}`;
}

/**
 * Parses `YT_SAFE_PROXIES` (comma-separated `http://` or `https://` host:port
 * entries). Invalid entries, non-HTTP(S) schemes, and entries missing an
 * explicit port are silently dropped. Returns HTTPS proxies first, deduped,
 * capped at `maxProxies` (default 3).
 */
export function parseSafeProxyList(
  raw?: string | null,
  maxProxies: number = YT_SAFE_MAX_PROXIES,
): SafeProxyEntry[] {
  if (!raw || !raw.trim()) return [];

  const entries: SafeProxyEntry[] = [];
  const seen = new Set<string>();

  for (const token of raw.split(",")) {
    const trimmed = token.trim();
    if (!trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) continue;

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      continue;
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    // Require an explicit `:port` in the input (WHATWG URL clears `.port` for default 80/443).
    const hasExplicitPort = /:\d+(?:\/|$)/.test(trimmed);
    if (!parsed.hostname || !hasExplicitPort) continue;
    const portNum = parsed.port
      ? Number(parsed.port)
      : parsed.protocol === "https:"
        ? 443
        : 80;
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) continue;

    const label = safeProxyLabel(parsed);
    if (seen.has(label)) continue;
    seen.add(label);

    let authHeader: string | undefined;
    if (parsed.username || parsed.password) {
      const creds = `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`;
      authHeader = `Basic ${Buffer.from(creds, "utf8").toString("base64")}`;
    }

    entries.push({
      url: parsed,
      port: portNum,
      label,
      isHttps: parsed.protocol === "https:",
      ...(authHeader ? { authHeader } : {}),
    });
  }

  // Prefer HTTPS proxies first while preserving operator order within each tier.
  entries.sort((a, b) => Number(b.isHttps) - Number(a.isHttps));
  return entries.slice(0, Math.max(0, maxProxies));
}

/** Reads explicit safe proxies from env (`YT_SAFE_PROXIES`). Empty when unset. */
export function getYoutubeSafeProxies(
  env: Readonly<Record<string, string | undefined>> = process.env,
): SafeProxyEntry[] {
  return parseSafeProxyList(env.YT_SAFE_PROXIES, YT_SAFE_MAX_PROXIES);
}

function decompressBody(buf: Buffer, encodingHeader: string | string[] | undefined): Buffer {
  const enc = (Array.isArray(encodingHeader) ? encodingHeader[0] : encodingHeader ?? "")
    .trim()
    .toLowerCase();
  if (!enc || enc === "identity" || buf.length === 0) return buf;
  try {
    if (enc === "gzip") return zlib.gunzipSync(buf);
    if (enc === "deflate") return zlib.inflateSync(buf);
    if (enc === "br") return zlib.brotliDecompressSync(buf);
  } catch {
    return buf;
  }
  return buf;
}

function normalizeResponseHeaders(raw: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    // Node zlib already decoded content-encoding; strip headers that would mismatch body length.
    if (lower === "content-encoding" || lower === "content-length" || lower === "transfer-encoding") {
      continue;
    }
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else {
      headers.set(k, v);
    }
  }
  return headers;
}

function normalizeRequestHeaders(
  input: RequestInfo | URL,
  init?: RequestInit,
): Record<string, string> {
  const merged = new Headers();
  if (input instanceof Request) {
    input.headers.forEach((v, k) => merged.set(k, v));
  }
  if (init?.headers) {
    new Headers(init.headers).forEach((v, k) => merged.set(k, v));
  }
  const out: Record<string, string> = {};
  merged.forEach((v, k) => {
    out[k] = v;
  });
  return out;
}

async function normalizeBodyBuffer(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Buffer | undefined> {
  const rawBody = init?.body;
  if (rawBody !== undefined && rawBody !== null) {
    if (typeof rawBody === "string") return Buffer.from(rawBody, "utf8");
    if (rawBody instanceof ArrayBuffer) return Buffer.from(rawBody);
    if (ArrayBuffer.isView(rawBody)) {
      return Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
    }
    const text = await new Response(rawBody).arrayBuffer();
    return Buffer.from(text);
  }
  if (input instanceof Request && input.body !== null) {
    const ab = await input.clone().arrayBuffer();
    return ab.byteLength > 0 ? Buffer.from(ab) : undefined;
  }
  return undefined;
}

function openConnectTunnel(
  proxy: SafeProxyEntry,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<import("node:net").Socket> {
  return new Promise((resolve, reject) => {
    const transport = proxy.isHttps ? https : http;
    const req = transport.request({
      hostname: proxy.url.hostname,
      port: proxy.port,
      method: "CONNECT",
      path: `${targetHost}:${targetPort}`,
      headers: {
        Host: `${targetHost}:${targetPort}`,
        ...(proxy.authHeader ? { "Proxy-Authorization": proxy.authHeader } : {}),
      },
      timeout: timeoutMs,
    });

    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(err);
    };

    req.on("connect", (res, socket) => {
      if (settled) {
        socket.destroy();
        return;
      }
      if (res.statusCode !== 200) {
        socket.destroy();
        fail(new Error(`Proxy CONNECT failed (${res.statusCode ?? "no status"})`));
        return;
      }
      settled = true;
      resolve(socket);
    });
    req.on("timeout", () => fail(new Error("Proxy CONNECT timed out")));
    req.on("error", (err) => fail(err));
    req.end();
  });
}

/**
 * Builds a Web-`fetch`-compatible function that routes requests through a
 * single explicit proxy entry using Node built-ins (`http`/`https`/`tls`) with
 * short timeouts and zero external dependencies.
 */
export function createProxyTunnelFetch(
  proxy: SafeProxyEntry,
  timeoutMs: number = YT_SAFE_PROXY_TIMEOUT_MS,
): typeof fetch {
  const proxiedFetch = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const target =
      input instanceof URL
        ? input
        : typeof input === "string"
          ? new URL(input)
          : new URL(input.url);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const headers = normalizeRequestHeaders(input, init);
    const body = await normalizeBodyBuffer(input, init);
    if (body && !headers["content-length"] && !headers["Content-Length"]) {
      headers["Content-Length"] = String(body.byteLength);
    }

    const isTargetHttps = target.protocol === "https:";
    const targetPort = target.port ? Number(target.port) : isTargetHttps ? 443 : 80;

    if (isTargetHttps) {
      const tunnelSocket = await openConnectTunnel(
        proxy,
        target.hostname,
        targetPort,
        timeoutMs,
      );
      const tlsSocket = tls.connect({
        socket: tunnelSocket,
        servername: target.hostname,
      });

      return new Promise<Response>((resolve, reject) => {
        let settled = false;
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          tlsSocket.destroy();
          tunnelSocket.destroy();
          reject(err);
        };

        const timer = setTimeout(() => fail(new Error("Proxied request timed out")), timeoutMs);
        const req = https.request(
          {
            hostname: target.hostname,
            port: targetPort,
            path: `${target.pathname}${target.search}`,
            method,
            headers: { ...headers, Host: target.host },
            createConnection: () => tlsSocket,
            agent: false,
            timeout: timeoutMs,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
              clearTimeout(timer);
              if (settled) return;
              settled = true;
              const rawBuf = Buffer.concat(chunks);
              const decoded = decompressBody(rawBuf, res.headers["content-encoding"]);
              const status = res.statusCode ?? 502;
              const bodyInit =
                status === 204 || status === 304 ? null : new Uint8Array(decoded);
              resolve(
                new Response(bodyInit, {
                  status,
                  statusText: res.statusMessage ?? "",
                  headers: normalizeResponseHeaders(res.headers),
                }),
              );
            });
            res.on("error", (err) => {
              clearTimeout(timer);
              fail(err);
            });
          },
        );
        req.on("timeout", () => {
          clearTimeout(timer);
          fail(new Error("Proxied HTTPS request timed out"));
        });
        req.on("error", (err) => {
          clearTimeout(timer);
          fail(err);
        });
        if (body) req.write(body);
        req.end();
      });
    }

    // Plain http:// target forwarded directly via proxy.
    const transport = proxy.isHttps ? https : http;
    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      const timer = setTimeout(() => fail(new Error("Proxied HTTP request timed out")), timeoutMs);
      const req = transport.request(
        {
          hostname: proxy.url.hostname,
          port: proxy.port,
          method,
          path: target.toString(),
          headers: {
            ...headers,
            Host: target.host,
            ...(proxy.authHeader ? { "Proxy-Authorization": proxy.authHeader } : {}),
          },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            clearTimeout(timer);
            if (settled) return;
            settled = true;
            const rawBuf = Buffer.concat(chunks);
            const decoded = decompressBody(rawBuf, res.headers["content-encoding"]);
            const status = res.statusCode ?? 502;
            const bodyInit =
              status === 204 || status === 304 ? null : new Uint8Array(decoded);
            resolve(
              new Response(bodyInit, {
                status,
                statusText: res.statusMessage ?? "",
                headers: normalizeResponseHeaders(res.headers),
              }),
            );
          });
          res.on("error", (err) => {
            clearTimeout(timer);
            fail(err);
          });
        },
      );
      req.on("timeout", () => {
        clearTimeout(timer);
        fail(new Error("Proxied HTTP request timed out"));
      });
      req.on("error", (err) => {
        clearTimeout(timer);
        fail(err);
      });
      if (body) req.write(body);
      req.end();
    });
  };

  return proxiedFetch as typeof fetch;
}
