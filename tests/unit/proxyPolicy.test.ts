import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  isProxyTargetAllowed,
  loadProxyPolicy,
  validateProxyUrl,
} from "@/lib/server/proxyPolicy";

describe("proxyPolicy", () => {
  it("grants zero loopback access when SONIC_PROXY_TEST_ORIGINS is absent", () => {
    const empty = loadProxyPolicy({});
    assert.equal(empty.allowedLoopbackOrigins.size, 0);
    assert.equal(isProxyTargetAllowed("http://127.0.0.1:3001/song.mp3", empty), false);
    assert.equal(isProxyTargetAllowed("http://localhost:3001/song.mp3", empty), false);
    assert.equal(isProxyTargetAllowed("http://[::1]:3001/song.mp3", empty), false);
    assert.equal(isProxyTargetAllowed("https://localhost/song.mp3", empty), false);
  });

  it("handles IPv6 loopback forms uniformly and rejects non-canonical IPv4-mapped IPv6", () => {
    const policy = loadProxyPolicy({
      NODE_ENV: "development",
      SONIC_PROXY_TEST_ORIGINS: "[::1]:4101",
    });
    assert.equal(isProxyTargetAllowed("http://[::1]:4101/audio.aac", policy), true);
    const expanded = new URL("http://[0:0:0:0:0:0:0:1]:4101/audio.aac");
    assert.equal(expanded.hostname, "[::1]");
    assert.equal(isProxyTargetAllowed(expanded, policy), true);

    const mapped = new URL("http://[::ffff:127.0.0.1]:4101/audio.aac");
    assert.equal(mapped.hostname, "[::ffff:7f00:1]");
    assert.equal(isProxyTargetAllowed(mapped, policy), false);
    assert.equal(isProxyTargetAllowed("http://[::1]:4102/audio.aac", policy), false);
  });

  it("honours SONIC_PROXY_TEST_ORIGINS only outside production", () => {
    const devPolicy = loadProxyPolicy({
      NODE_ENV: "test",
      SONIC_PROXY_TEST_ORIGINS: "127.0.0.1:4101, localhost:4102",
    });
    assert.equal(isProxyTargetAllowed("http://127.0.0.1:4101/a", devPolicy), true);
    assert.equal(isProxyTargetAllowed("http://localhost:4102/b", devPolicy), true);

    const prodPolicy = loadProxyPolicy({
      NODE_ENV: "production",
      SONIC_PROXY_TEST_ORIGINS: "127.0.0.1:4101, localhost:4102",
    });
    assert.equal(prodPolicy.allowedLoopbackOrigins.size, 0);
    assert.equal(isProxyTargetAllowed("http://127.0.0.1:4101/a", prodPolicy), false);
  });

  it("allows only public iTunes preview CDN hosts over HTTPS:443", () => {
    const policy = loadProxyPolicy({});
    assert.equal(
      isProxyTargetAllowed("https://AUDIO-SSL.ITUNES.APPLE.COM/clip.m4a", policy),
      true,
    );
    assert.equal(isProxyTargetAllowed("https://cdn.mzstatic.com/a.m4a", policy), true);
    assert.equal(
      isProxyTargetAllowed("https://audio-ssl.itunes.apple.com:443/clip.m4a", policy),
      true,
    );

    // Non-public / removed streaming hosts must be rejected.
    assert.equal(
      isProxyTargetAllowed("https://rr1---sn.googlevideo.com/videoplayback", policy),
      false,
    );
    assert.equal(isProxyTargetAllowed("https://saavn.dev/song.mp3", policy), false);
    assert.equal(isProxyTargetAllowed("https://aac.saavncdn.com/123/a_320.mp4", policy), false);
    assert.equal(isProxyTargetAllowed("https://www.jiosaavn.com/api.php", policy), false);
    assert.equal(isProxyTargetAllowed("https://sklktecdnems01.cdnsrv.jio.com/a.mp4", policy), false);

    // Trailing dots, userinfo, custom ports, and plain HTTP must fail.
    assert.equal(isProxyTargetAllowed("https://audio-ssl.itunes.apple.com./x", policy), false);
    assert.equal(
      isProxyTargetAllowed("https://audio-ssl.itunes.apple.com@evil.example/x", policy),
      false,
    );
    assert.equal(isProxyTargetAllowed("https://127.0.0.1.evil.example/x", policy), false);
    assert.equal(isProxyTargetAllowed("https://mzstatic.com/x", policy), false);
    assert.equal(isProxyTargetAllowed("https://audio-ssl.itunes.apple.com:8443/x", policy), false);
    assert.equal(isProxyTargetAllowed("http://audio-ssl.itunes.apple.com/x", policy), false);
    assert.equal(validateProxyUrl("not a url", policy), null);
  });

  it("canonicalizes decimal and hex IPv4 through Node URL against policy", () => {
    const empty = loadProxyPolicy({});
    const allowed = loadProxyPolicy({
      NODE_ENV: "test",
      SONIC_PROXY_TEST_ORIGINS: "127.0.0.1:4101",
    });

    const decUrl = new URL("http://2130706433:4101/a");
    const hexUrl = new URL("http://0x7f000001:4101/a");
    assert.equal(decUrl.hostname, "127.0.0.1");
    assert.equal(hexUrl.hostname, "127.0.0.1");

    assert.equal(isProxyTargetAllowed(decUrl, empty), false);
    assert.equal(isProxyTargetAllowed(hexUrl, empty), false);
    assert.equal(isProxyTargetAllowed(decUrl, allowed), true);
    assert.equal(isProxyTargetAllowed(hexUrl, allowed), true);
  });
});
