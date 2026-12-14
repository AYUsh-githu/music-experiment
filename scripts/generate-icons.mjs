/**
 * Deterministic PNG app-icon generator using only Node's built-in `node:zlib`.
 * Renders crisp anti-aliased Sonic waveform icons onto `#06111a` (`THEME_COLOR.dark`).
 *
 * Outputs:
 *   - public/icons/icon-192.png          (192x192, any)
 *   - public/icons/icon-512.png          (512x512, any)
 *   - public/icons/icon-maskable-512.png (512x512, maskable — mark inside center 40% circle)
 *   - public/icons/apple-touch-icon.png  (180x180, iOS home screen)
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  const body = Buffer.concat([typeBuf, data]);
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([lenBuf, body, crcBuf]);
}

function encodeRgbaPng(width, height, rgba) {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0; // filter type None
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 9 });
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    sig,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", idat),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function mix(a, b, t) {
  return a + (b - a) * t;
}

/** Signed distance to an axis-aligned capsule / rounded vertical bar. */
function sdRoundedBox(px, py, cx, cy, halfW, halfH, radius) {
  const dx = Math.abs(px - cx) - (halfW - radius);
  const dy = Math.abs(py - cy) - (halfH - radius);
  const out = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
  const inside = Math.min(Math.max(dx, dy), 0);
  return out + inside - radius;
}

function renderSonicIcon(size, options = { maskable: false }) {
  const buf = Buffer.alloc(size * size * 4);
  // Safe emblem radius: maskable keeps entire mark strictly within center 40% circle (r <= 0.20 * size).
  const scale = options.maskable ? 0.36 : 0.62;
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const halfSpan = (size * scale) / 2;

  // 5-bar stylized Sonic waveform symmetric mark
  const bars = [
    { x: -0.68, h: 0.34, w: 0.13 },
    { x: -0.34, h: 0.64, w: 0.13 },
    { x: 0.0, h: 0.88, w: 0.14 },
    { x: 0.34, h: 0.56, w: 0.13 },
    { x: 0.68, h: 0.3, w: 0.13 },
  ];

  // Background ground: THEME_COLOR.dark (#06111a -> 6, 17, 26)
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const nx = (x - cx) / (size / 2);
      const ny = (y - cy) / (size / 2);
      const distFromCenter = Math.hypot(nx, ny);
      const glow = clamp01(1 - distFromCenter * (options.maskable ? 1.7 : 1.15)) * 0.28;

      let r = mix(6, 22, glow);
      let g = mix(17, 68, glow);
      let b = mix(26, 112, glow);

      // Anti-aliased waveform bars
      let minSd = Infinity;
      let activeBarX = 0;
      for (const bar of bars) {
        const bx = cx + bar.x * halfSpan;
        const bw = bar.w * halfSpan;
        const bh = bar.h * halfSpan;
        const d = sdRoundedBox(x, y, bx, cy, bw, bh, bw * 0.92);
        if (d < minSd) {
          minSd = d;
          activeBarX = bar.x;
        }
      }

      const aa = clamp01(0.75 - minSd);
      if (aa > 0) {
        const grad = (activeBarX + 0.7) / 1.4;
        const fgR = mix(56, 165, grad); // cyan #38bdf8 -> sky #a5f3fc
        const fgG = mix(189, 243, grad);
        const fgB = mix(248, 252, grad);
        r = mix(r, fgR, aa);
        g = mix(g, fgG, aa);
        b = mix(b, fgB, aa);
      }

      const off = (y * size + x) * 4;
      buf[off] = Math.round(r);
      buf[off + 1] = Math.round(g);
      buf[off + 2] = Math.round(b);
      buf[off + 3] = 255;
    }
  }

  return encodeRgbaPng(size, size, buf);
}

const outDir = path.join(process.cwd(), "public", "icons");
fs.mkdirSync(outDir, { recursive: true });

const specs = [
  { file: "icon-192.png", size: 192, maskable: false },
  { file: "icon-512.png", size: 512, maskable: false },
  { file: "icon-maskable-512.png", size: 512, maskable: true },
  { file: "apple-touch-icon.png", size: 180, maskable: false },
];

for (const spec of specs) {
  const png = renderSonicIcon(spec.size, { maskable: spec.maskable });
  const target = path.join(outDir, spec.file);
  fs.writeFileSync(target, png);
  console.log(`Generated ${path.relative(process.cwd(), target)} (${png.length} bytes)`);
}
