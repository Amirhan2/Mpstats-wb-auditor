/**
 * tools/make_icons.mjs — генератор PNG-иконок без внешних зависимостей.
 * Запуск: node tools/make_icons.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OUT = path.join(ROOT, 'icons');
fs.mkdirSync(OUT, { recursive: true });

/* ------------------------------------------------------------- rasterizer */

const lerp = (a, b, t) => a + (b - a) * t;

function roundRect(x, y, x0, y0, x1, y1, r) {
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  const dx = x < x0 + r ? x0 + r - x : x > x1 - r ? x - (x1 - r) : 0;
  const dy = y < y0 + r ? y0 + r - y : y > y1 - r ? y - (y1 - r) : 0;
  if (dx * dx + dy * dy > r * r) return false;
  return x >= x0 && x <= x1 && y >= y0 && y <= y1;
}

function inTrapezoid(x, y, yTop, yBot, halfTop, halfBot, cx) {
  if (y < yTop || y > yBot) return false;
  const t = (y - yTop) / (yBot - yTop);
  const half = lerp(halfTop, halfBot, t);
  return Math.abs(x - cx) <= half;
}

function draw(size) {
  const S = size;
  const px = new Float64Array(S * S * 4);
  const AA = size <= 24 ? 4 : 6;
  const step = 1 / AA;

  const teal = [34, 211, 238];
  const indigo = [129, 140, 248];
  const white = [236, 244, 255];

  for (let py = 0; py < S; py++) {
    for (let px_ = 0; px_ < S; px_++) {
      let cov = 0;
      for (let sy = 0; sy < AA; sy++) {
        for (let sx = 0; sx < AA; sx++) {
          const x = (px_ + (sx + 0.5) * step) / S;
          const y = (py + (sy + 0.5) * step) / S;
          if (roundRect(x, y, 0.02, 0.02, 0.98, 0.98, 0.24)) cov++;
        }
      }
      const a = cov / (AA * AA);
      const i = (py * S + px_) * 4;
      px[i] = 0; px[i + 1] = 0; px[i + 2] = 0; px[i + 3] = a * 255;
    }
  }

  const put = (x, y, alpha, rgb) => {
    if (alpha <= 0) return;
    const ix = Math.floor(x * S);
    const iy = Math.floor(y * S);
    if (ix < 0 || iy < 0 || ix >= S || iy >= S) return;
    const i = (iy * S + ix) * 4;
    const da = px[i + 3] / 255;
    const oa = alpha + da * (1 - alpha);
    if (oa <= 0) return;
    for (let c = 0; c < 3; c++) px[i + c] = ((rgb[c] * alpha + px[i + c] * da * (1 - alpha)) / oa);
    px[i + 3] = oa * 255;
  };

  for (let py = 0; py < S; py++) {
    for (let px_ = 0; px_ < S; px_++) {
      const i = (py * S + px_) * 4;
      if (px[i + 3] <= 0) continue;
      const x = (px_ + 0.5) / S;
      const y = (py + 0.5) / S;

      // фон: тёмный сине-графитовый градиент
      const bg = [Math.round(lerp(9, 20, y)), Math.round(lerp(14, 27, y)), Math.round(lerp(28, 48, y))];
      px[i] = bg[0]; px[i + 1] = bg[1]; px[i + 2] = bg[2];

      const t = clamp01((x - 0.15) / 0.7 + (1 - y) * 0.25);
      let col = null;

      // стрелка вниз (экспорт)
      if (x > 0.43 && x < 0.57 && y > 0.16 && y < 0.52) col = mix(teal, indigo, t);
      else if (inTrapezoid(x, y, 0.44, 0.68, 0.28, 0.02, 0.5)) col = mix(teal, indigo, t);
      // поддон / таблица
      else if (roundRect(x, y, 0.16, 0.76, 0.84, 0.88, 0.05)) col = mix(white, teal, 0.35 * (1 - t));

      if (col) {
        px[i] = col[0]; px[i + 1] = col[1]; px[i + 2] = col[2];
      }
      px[i + 3] = 255;
    }
  }

  // столбики-диаграмма поверх поддона
  const bars = [
    { x0: 0.2, h: 0.1 },
    { x0: 0.38, h: 0.16 },
    { x0: 0.56, h: 0.22 },
    { x0: 0.74, h: 0.13 }
  ];
  for (let py = 0; py < S; py++) {
    for (let px_ = 0; px_ < S; px_++) {
      const x = (px_ + 0.5) / S;
      const y = (py + 0.5) / S;
      for (const b of bars) {
        if (roundRect(x, y, b.x0, 0.76 - b.h, b.x0 + 0.09, 0.76, 0.02)) {
          put(x, y, 1, mix(teal, indigo, clamp01((x - 0.2) / 0.63)));
        }
      }
    }
  }

  const buf = Buffer.alloc(S * S * 4);
  for (let i = 0; i < S * S * 4; i++) buf[i] = Math.round(clamp01(px[i] / 255) * 255);
  return buf;
}

function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
function mix(a, b, t) { return [Math.round(lerp(a[0], b[0], t)), Math.round(lerp(a[1], b[1], t)), Math.round(lerp(a[2], b[2], t))]; }

/* -------------------------------------------------------------- png writer */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(size, rgba) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#22d3ee"/><stop offset="1" stop-color="#818cf8"/>
    </linearGradient>
  </defs>
  <rect x="2" y="2" width="124" height="124" rx="30" fill="#111b30"/>
  <rect x="55" y="20" width="18" height="42" rx="4" fill="url(#g)"/>
  <path d="M35 56 L93 56 L64 87 Z" fill="url(#g)"/>
  <rect x="20" y="97" width="88" height="16" rx="8" fill="#e7f0ff"/>
  <rect x="26" y="78" width="12" height="18" rx="3" fill="url(#g)"/>
  <rect x="48" y="68" width="12" height="28" rx="3" fill="url(#g)"/>
  <rect x="70" y="58" width="12" height="38" rx="3" fill="url(#g)"/>
  <rect x="92" y="73" width="12" height="23" rx="3" fill="url(#g)"/>
</svg>
`;

for (const size of [16, 48, 128]) {
  const file = path.join(OUT, `icon${size}.png`);
  fs.writeFileSync(file, encodePng(size, draw(size)));
  console.log('write', path.relative(ROOT, file), fs.statSync(file).size, 'bytes');
}
fs.writeFileSync(path.join(OUT, 'icon.svg'), svg);
console.log('write icons/icon.svg');
