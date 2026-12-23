import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import {
  createProxyTunnelFetch,
  getYoutubeSafeProxies,
  parseSafeProxyList,
  safeProxyLabel,
} from "@/lib/server/ytSafeProxy";

describe("ytSafeProxy", () => {
  it("returns empty array when YT_SAFE_PROXIES is unset or empty", () => {
    assert.deepEqual(parseSafeProxyList(undefined), []);
    assert.deepEqual(parseSafeProxyList(""), []);
    assert.deepEqual(parseSafeProxyList("   ,  "), []);
    assert.deepEqual(getYoutubeSafeProxies({}), []);
  });

  it("validates entries, prefers HTTPS proxies first, deduplicates, caps at 3, and redacts credentials", () => {
    const raw = [
      "http://10.0.0.1:8080",
      "ftp://10.0.0.2:21",
      "http://no-port.example",
      "https://user:secret@proxy1.example:8443",
      "https://proxy1.example:8443",
      "http://proxy2.example:3128",
      "https://proxy3.example:443",
      "http://proxy4.example:9090",
      "not a url",
    ].join(", ");

    const list = parseSafeProxyList(raw);
    assert.equal(list.length, 3);
    assert.deepEqual(
      list.map((p) => p.label),
      [
        "https://proxy1.example:8443",
        "https://proxy3.example:443",
        "http://10.0.0.1:8080",
      ],
    );
    assert.equal(list[0].isHttps, true);
    assert.equal(list[0].label.includes("secret"), false);
    assert.equal(list[0].label.includes("user"), false);
    assert.ok(list[0].authHeader?.startsWith("Basic "));
    assert.equal(
      safeProxyLabel(new URL("https://admin:pw123@p.example:8443")),
      "https://p.example:8443",
    );
  });

  it("fails fast on rejected CONNECT tunnel without exposing credentials", async () => {
    const server = http.createServer();
    server.on("connect", (_req, socket) => {
      socket.write("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      socket.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    try {
      const [proxy] = parseSafeProxyList(`http://user:topsecret@127.0.0.1:${addr.port}`);
      assert.ok(proxy);
      const proxiedFetch = createProxyTunnelFetch(proxy, 1_500);
      await assert.rejects(
        () => proxiedFetch("https://www.youtube.com/youtubei/v1/player"),
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          return msg.includes("407") && !msg.includes("topsecret");
        },
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
