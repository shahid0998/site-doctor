// Minimal PNG decoder (8-bit RGB/RGBA, non-interlaced: what Chrome produces) and a visual-change score.
import { inflateSync } from 'node:zlib';

export function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let pos = 8, w = 0, h = 0, type = 0, depth = 0; const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos), kind = buf.toString('ascii', pos + 4, pos + 8), data = buf.subarray(pos + 8, pos + 8 + len);
    if (kind === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); depth = data[8]; type = data[9]; if (data[12]) throw new Error('interlaced PNG'); }
    else if (kind === 'IDAT') idat.push(data);
    else if (kind === 'IEND') break;
    pos += 12 + len;
  }
  if (depth !== 8 || (type !== 2 && type !== 6)) throw new Error(`unsupported PNG (type ${type}, depth ${depth})`);
  const bpp = type === 6 ? 4 : 3, stride = w * bpp, raw = inflateSync(Buffer.concat(idat)), px = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), o = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[o + x - bpp] : 0, b = y ? px[o - stride + x] : 0, c = x >= bpp && y ? px[o - stride + x - bpp] : 0;
      let v = line[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[o + x] = v & 255;
    }
  }
  return { w, h, bpp, px };
}

// A small grayscale fingerprint of the screenshot: one byte per pixel of the tiny capture.
export function grid(pngBuf) {
  const { w, h, bpp, px } = decodePng(pngBuf);
  const g = [];
  for (let i = 0; i < w * h; i++) g.push(Math.round(px[i * bpp] * 0.299 + px[i * bpp + 1] * 0.587 + px[i * bpp + 2] * 0.114));
  return { w, h, g };
}

// Percent of the page that looks different (cells whose brightness moved by more than 24 levels).
export function visualChange(a, b) {
  if (!a || !b || a.w !== b.w || a.h !== b.h) return null;
  let changed = 0;
  for (let i = 0; i < a.g.length; i++) if (Math.abs(a.g[i] - b.g[i]) > 24) changed++;
  return Math.round((changed / a.g.length) * 1000) / 10;
}
