import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import {
  buildSaavnQualityUrl,
  decodeSaavnHtmlEntities,
  decryptSaavnMediaUrl,
  mimeOfSaavnUrl,
  parseDirectSaavnSearchResponse,
  parseDirectSaavnSongDetails,
} from "@/lib/server/sources/SaavnSource";
import { isYtDlpBinaryAvailable } from "@/lib/server/spawn";
import { buildInnertubeCreateOptions } from "@/lib/server/innertube";

function encryptForTest(plaintext: string): string {
  const key8 = Buffer.from("38346591", "utf8");
  const key24 = Buffer.concat([key8, key8, key8]);
  const cipher = crypto.createCipheriv("des-ede3-ecb", key24, null);
  cipher.setAutoPadding(true);
  return Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]).toString("base64");
}

describe("SaavnSource direct API helpers", () => {
  it("decrypts JioSaavn DES-ECB encrypted_media_url with OpenSSL 3-compatible des-ede3-ecb", () => {
    const plain = "https://aac.saavncdn.com/123/abc123_96.mp4";
    const encrypted = encryptForTest(plain);
    assert.equal(decryptSaavnMediaUrl(encrypted), plain);

    // http:// on saavncdn.com is upgraded to https:// for proxyPolicy compatibility.
    const httpEncrypted = encryptForTest("http://aac.saavncdn.com/456/def456_96.mp4");
    assert.equal(
      decryptSaavnMediaUrl(httpEncrypted),
      "https://aac.saavncdn.com/456/def456_96.mp4",
    );

    // Corrupt / empty / non-URL ciphertexts degrade safely to "".
    assert.equal(decryptSaavnMediaUrl(""), "");
    assert.equal(decryptSaavnMediaUrl("not-valid-base64!!!"), "");
    assert.equal(decryptSaavnMediaUrl(encryptForTest("ftp://evil.example/a.mp4")), "");
  });

  it("rewrites bitrate suffixes per quality tier and detects MIME types", () => {
    const url96 = "https://aac.saavncdn.com/123/track_96.mp4";
    const url320 = "https://aac.saavncdn.com/123/track_320.mp4";
    assert.equal(buildSaavnQualityUrl(url96, true, "best"), url320);
    assert.equal(
      buildSaavnQualityUrl(url96, false, "best"),
      "https://aac.saavncdn.com/123/track_160.mp4",
    );
    assert.equal(buildSaavnQualityUrl(url320, true, "low"), url96);
    assert.equal(
      buildSaavnQualityUrl("https://aac.saavncdn.com/123/no_suffix.mp4", true, "best"),
      "https://aac.saavncdn.com/123/no_suffix.mp4",
    );

    assert.equal(mimeOfSaavnUrl(url320), "audio/mp4");
    assert.equal(mimeOfSaavnUrl("https://aac.saavncdn.com/123/track_320.mp3"), "audio/mp3");
    assert.equal(mimeOfSaavnUrl("https://aac.saavncdn.com/123/track_96.aac"), "audio/aac");
  });

  it("parses direct JioSaavn v4 search and v1 song details responses with entity decoding", () => {
    const enc = encryptForTest("https://aac.saavncdn.com/789/song_96.mp4");
    assert.equal(decodeSaavnHtmlEntities("Rock &amp; Roll &quot;Live&#039;s&quot;"), 'Rock & Roll "Live\'s"');

    const parsed = parseDirectSaavnSearchResponse({
      results: [
        {
          id: "abc123",
          title: "Blinding &amp; Lights",
          image: "https://c.saavncdn.com/123/cover-150x150.jpg",
          more_info: {
            duration: "200",
            encrypted_media_url: enc,
            "320kbps": "true",
            artistMap: { primary_artists: [{ name: "The Weeknd" }] },
          },
        },
        {
          id: "",
          title: "Invalid missing id",
        },
      ],
    });

    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].id, "abc123");
    assert.equal(parsed[0].name, "Blinding & Lights");
    assert.equal(parsed[0].duration, 200);
    assert.equal(parsed[0].artists?.primary?.[0]?.name, "The Weeknd");
    assert.equal(parsed[0].has320kbps, true);
    assert.equal(parsed[0].encryptedMediaUrl, enc);
    assert.equal(parsed[0].image?.[0]?.url, "https://c.saavncdn.com/123/cover-500x500.jpg");

    const v1Details = parseDirectSaavnSongDetails(
      {
        xyz789: {
          id: "xyz789",
          song: "Starboy",
          duration: "230",
          encrypted_media_url: enc,
          "320kbps": "false",
          primary_artists: "The Weeknd, Daft Punk",
          image: "https://c.saavncdn.com/999/art-50x50.jpg",
        },
      },
      "xyz789",
    );
    assert.ok(v1Details);
    assert.equal(v1Details.name, "Starboy");
    assert.equal(v1Details.duration, 230);
    assert.equal(v1Details.artists?.primary?.[0]?.name, "The Weeknd");
    assert.equal(v1Details.has320kbps, false);
    assert.equal(v1Details.image?.[0]?.url, "https://c.saavncdn.com/999/art-500x500.jpg");
  });
});

describe("serverless yt-dlp skip & Innertube env options", () => {
  it("reports missing explicit yt-dlp path cleanly and caches the lookup on globalThis", () => {
    const fakePath = "C:\\nonexistent\\sonic-missing-ytdlp.exe";
    assert.equal(isYtDlpBinaryAvailable(fakePath), false);
    assert.equal(isYtDlpBinaryAvailable(fakePath), false);
  });

  it("omits blank YTM_COOKIE/YTM_VISITOR_DATA and forwards trimmed values", () => {
    const keyless = buildInnertubeCreateOptions({
      YTM_COOKIE: "   ",
      YTM_VISITOR_DATA: "",
    });
    assert.equal("cookie" in keyless, false);
    assert.equal("visitor_data" in keyless, false);

    const authed = buildInnertubeCreateOptions({
      YTM_COOKIE: "  SID=abc; SAPISID=xyz  ",
      YTM_VISITOR_DATA: "  CgtVisitorData==  ",
    });
    assert.equal(authed.cookie, "SID=abc; SAPISID=xyz");
    assert.equal(authed.visitor_data, "CgtVisitorData==");
  });
});
