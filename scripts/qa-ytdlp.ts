/**
 * qa-ytdlp.ts — offline unit tests for inferAudioMimeFromUrl and format selectors.
 * Run: npx tsx scripts/qa-ytdlp.ts
 */
import assert from "node:assert/strict";
import {
  YTDLP_FORMAT_BEST,
  YTDLP_FORMAT_LOW,
  inferAudioMimeFromUrl,
} from "../src/lib/server/sources/YtDlpSource";

let passed = 0;
function check(name: string, fn: () => void): void {
  fn();
  passed += 1;
}

console.log("Sonic QA — yt-dlp MIME inference & quality format selectors");
console.log("===========================================================\n");

check("inferAudioMimeFromUrl prefers valid audio/* mime query param", () => {
  assert.equal(
    inferAudioMimeFromUrl(
      "https://rr1---sn.googlevideo.com/videoplayback?itag=999&mime=audio/mp4"
    ),
    "audio/mp4"
  );
  assert.equal(
    inferAudioMimeFromUrl(
      "https://rr1---sn.googlevideo.com/videoplayback?mime=audio%2Fmp4%3B+codecs%3D%22mp4a.40.5%22&itag=139"
    ),
    "audio/mp4"
  );
  assert.equal(
    inferAudioMimeFromUrl(
      "https://rr1---sn.googlevideo.com/videoplayback?mime=audio/webm&itag=249"
    ),
    "audio/webm"
  );
});

check("inferAudioMimeFromUrl ignores non-audio mime param and falls back to itag map", () => {
  assert.equal(
    inferAudioMimeFromUrl(
      "https://rr1---sn.googlevideo.com/videoplayback?mime=video/mp4&itag=139"
    ),
    "audio/mp4"
  );
  assert.equal(
    inferAudioMimeFromUrl("https://rr1---sn.googlevideo.com/videoplayback?itag=139"),
    "audio/mp4"
  );
  assert.equal(
    inferAudioMimeFromUrl("https://rr1---sn.googlevideo.com/videoplayback?itag=140"),
    "audio/mp4"
  );
  assert.equal(
    inferAudioMimeFromUrl("https://rr1---sn.googlevideo.com/videoplayback?itag=141"),
    "audio/mp4"
  );
  assert.equal(
    inferAudioMimeFromUrl("https://rr1---sn.googlevideo.com/videoplayback?itag=249"),
    "audio/webm"
  );
  assert.equal(
    inferAudioMimeFromUrl("https://rr1---sn.googlevideo.com/videoplayback?itag=250"),
    "audio/webm"
  );
  assert.equal(
    inferAudioMimeFromUrl("https://rr1---sn.googlevideo.com/videoplayback?itag=251"),
    "audio/webm"
  );
});

check("inferAudioMimeFromUrl falls back cleanly to audio/webm on unknown or malformed URLs", () => {
  assert.equal(
    inferAudioMimeFromUrl("https://rr1---sn.googlevideo.com/videoplayback?foo=bar"),
    "audio/webm"
  );
  assert.equal(inferAudioMimeFromUrl("not-a-url"), "audio/webm");
});

check("YTDLP format selectors prefer lean audio-only formats", () => {
  assert.equal(YTDLP_FORMAT_BEST, "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio");
  assert.ok(YTDLP_FORMAT_LOW.startsWith("worstaudio[protocol=https]"));
});

console.log(`All ${passed} assertions passed.`);
