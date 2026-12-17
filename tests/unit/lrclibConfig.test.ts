import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LRCLIB_DEFAULT_BASE, normalizeLrclibBase } from "@/lib/server/lrclibConfig";

describe("lrclibConfig normalizeLrclibBase", () => {
  it("returns default base on undefined, empty, or whitespace", () => {
    assert.equal(normalizeLrclibBase(undefined), LRCLIB_DEFAULT_BASE);
    assert.equal(normalizeLrclibBase(null), LRCLIB_DEFAULT_BASE);
    assert.equal(normalizeLrclibBase(""), LRCLIB_DEFAULT_BASE);
    assert.equal(normalizeLrclibBase("   \t "), LRCLIB_DEFAULT_BASE);
  });

  it("appends /api when missing, strips trailing slashes, and preserves custom prefixes", () => {
    assert.equal(normalizeLrclibBase("https://lrclib.net"), "https://lrclib.net/api");
    assert.equal(normalizeLrclibBase("https://lrclib.net/"), "https://lrclib.net/api");
    assert.equal(normalizeLrclibBase("https://lrclib.net/api"), "https://lrclib.net/api");
    assert.equal(normalizeLrclibBase("https://lrclib.net/api/"), "https://lrclib.net/api");
    assert.equal(normalizeLrclibBase("https://LRCLIB.NET"), "https://lrclib.net/api");
    assert.equal(
      normalizeLrclibBase("https://example.com/lrclib"),
      "https://example.com/lrclib/api"
    );
    assert.equal(
      normalizeLrclibBase("https://example.com/lrclib/api/"),
      "https://example.com/lrclib/api"
    );
  });

  it("allows http only for loopback hosts and rejects non-loopback http or other schemes", () => {
    assert.equal(normalizeLrclibBase("http://127.0.0.1:3300"), "http://127.0.0.1:3300/api");
    assert.equal(normalizeLrclibBase("http://localhost:3300/api/"), "http://localhost:3300/api");
    assert.equal(normalizeLrclibBase("http://[::1]:3300"), "http://[::1]:3300/api");

    const warnings: string[] = [];
    assert.equal(
      normalizeLrclibBase("http://example.com", { warn: (m) => warnings.push(m) }),
      LRCLIB_DEFAULT_BASE
    );
    assert.equal(
      normalizeLrclibBase("ftp://x.example", { warn: (m) => warnings.push(m) }),
      LRCLIB_DEFAULT_BASE
    );
    assert.equal(
      normalizeLrclibBase("not a url", { warn: (m) => warnings.push(m) }),
      LRCLIB_DEFAULT_BASE
    );
    assert.equal(warnings.length, 3);
    assert.equal(warnings.some((w) => w.includes("example.com") || w.includes("ftp://")), false);
  });

  it("rejects userinfo URLs without echoing credentials or URL in warning", () => {
    const warnings: string[] = [];
    const secretUrl = "https://alice:supersecret@lrclib.net/api";
    const res = normalizeLrclibBase(secretUrl, { warn: (m) => warnings.push(m) });
    assert.equal(res, LRCLIB_DEFAULT_BASE);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].includes("alice"), false);
    assert.equal(warnings[0].includes("supersecret"), false);
    assert.equal(warnings[0].includes("lrclib.net"), false);
  });
});
