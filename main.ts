// png-squeeze-01 entry: lossless PNG re-encoder.
// Strategy: decode the stored RGBA input, reduce colour type (palette <=256 colours,
// grey, RGB, tRNS-key for a single transparent value), choose per-row PNG filters by
// minimum-sum / fewest-pairs / per-row brute-force (zlib level 4 with 32 KiB dictionary
// context, as the kit's scale screen does), screen every candidate at zlib level 6,
// then write the winner with the best of several zlib level-9 settings.
// Deterministic: fixed work only, no clock, no environment, no randomness.
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280, H = 720;
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---- CRC32 + PNG writing ----
const CRC = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(b, s = 0, e = b.length) { let c = -1; for (let i = s; i < e; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; }
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
function pngOf(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size), v = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    v.setUint32(at, data.length); out.set(ascii(type), at + 4); out.set(data, at + 8);
    v.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(ct) {
  const d = new Uint8Array(13), v = new DataView(d.buffer);
  v.setUint32(0, W); v.setUint32(4, H); d[8] = 8; d[9] = ct; return d;
}

// ---- PNG decoding (input is stored RGBA, but unfilter generically) ----
function paeth(a, b, c) {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}
function decodePng(buf) {
  let at = 8, w = 0, h = 0, ct = 6, plte = null, trns = null;
  const idat = [];
  while (at < buf.length) {
    const len = new DataView(buf.buffer, buf.byteOffset + at, 4).getUint32(0);
    const type = String.fromCharCode(...buf.subarray(at + 4, at + 8));
    const data = buf.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') { const v = new DataView(data.buffer, data.byteOffset, 13); w = v.getUint32(0); h = v.getUint32(4); ct = data[9]; }
    else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat.map((d) => Buffer.from(d))));
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct];
  const stride = w * ch, rgba = new Uint8Array(w * h * 4);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[x - ch] : 0, b = prev[x], c = x >= ch ? prev[x - ch] : 0;
      let v = row[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1; else if (f === 4) v += paeth(a, b, c);
      cur[x] = v & 0xff;
    }
    prev.set(cur);
    for (let x = 0; x < w; x++) {
      const s = x * ch, d = (y * w + x) * 4;
      if (ct === 6) { rgba[d] = cur[s]; rgba[d + 1] = cur[s + 1]; rgba[d + 2] = cur[s + 2]; rgba[d + 3] = cur[s + 3]; }
      else if (ct === 2) { rgba[d] = cur[s]; rgba[d + 1] = cur[s + 1]; rgba[d + 2] = cur[s + 2]; rgba[d + 3] = 255; }
      else if (ct === 0) { rgba[d] = rgba[d + 1] = rgba[d + 2] = cur[s]; rgba[d + 3] = 255; }
      else if (ct === 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = cur[s]; rgba[d + 3] = cur[s + 1]; }
      else if (ct === 3) {
        const i = cur[s] * 3; rgba[d] = plte[i]; rgba[d + 1] = plte[i + 1]; rgba[d + 2] = plte[i + 2];
        rgba[d + 3] = trns && i / 3 < trns.length ? trns[i / 3] : 255;
      }
    }
  }
  return rgba;
}

// ---- analysis ----
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map(); let many = false;
  const first = new Map();
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      if (!counts.has(c)) {
        if (counts.size === 256) many = true;
        else { counts.set(c, 1); first.set(c, i); }
      } else counts.set(c, counts.get(c) + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c), first: first.get(c) };
    });
  }
  return { opaque, grey, colours };
}
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v; else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2, u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// ---- filtering ----
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0, b = prev === null ? 0 : prev[i], c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    let v;
    if (type === 1) v = cur[i] - a;
    else if (type === 2) v = cur[i] - b;
    else if (type === 3) v = cur[i] - ((a + b) >> 1);
    else v = cur[i] - paeth(a, b, c);
    out[i] = v;
  }
}
function signedSum(row) { let s = 0; for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; } return s; }

// Build candidate filtered raws for one form: fixed 0..4, minsum, pairs, brute.
// Returns [{name, raw}] — 8 candidates.
function buildCandidates(samples, bpp) {
  const stride = W * bpp, rowLen = stride + 1, total = H * rowLen;
  const names = ['f0', 'f1', 'f2', 'f3', 'f4', 'minsum', 'pairs', 'brute'];
  const raws = names.map(() => new Uint8Array(total));
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  const trialRow = new Uint8Array(rowLen); // filter byte + row, reused for brute deflates
  for (let y = 0; y < H; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * rowLen;
    let bestMin = Infinity, typeMin = 0, bestPairs = Infinity, typePairs = 0, bestBrute = Infinity, typeBrute = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t]);
      const s = signedSum(trials[t]);
      if (s < bestMin) { bestMin = s; typeMin = t; }
      stamp++;
      let np = 0;
      const row = trials[t];
      for (let i = 1; i < row.length; i++) {
        const pair = (row[i - 1] << 8) | row[i];
        if (seen[pair] !== stamp) { seen[pair] = stamp; np++; }
      }
      if (np < bestPairs) { bestPairs = np; typePairs = t; }
      // brute: deflate this single row at level 4 with the 32 KiB of brute raw written so far as dictionary
      trialRow[0] = t; trialRow.set(row, 1);
      const dict = raws[7].subarray(Math.max(0, at - 32768), at);
      const blen = deflateSync(trialRow, dict.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: dict }).length;
      if (blen < bestBrute) { bestBrute = blen; typeBrute = t; }
    }
    for (let t = 0; t < 5; t++) { raws[t][at] = t; raws[t].set(trials[t], at + 1); }
    raws[5][at] = typeMin; raws[5].set(trials[typeMin], at + 1);
    raws[6][at] = typePairs; raws[6].set(trials[typePairs], at + 1);
    raws[7][at] = typeBrute; raws[7].set(trials[typeBrute], at + 1);
  }
  return names.map((name, i) => ({ name, raw: raws[i] }));
}

const Z9 = [
  { level: 9, memLevel: 9 },
  { level: 9, memLevel: 8 },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
];
// (Z_RLE was measured far worse on every theme and is dropped; a custom optimal-parse
// deflate prototype was also tried in-session and rejected: it beat zlib level 9 by ~1%
// on one RGB raw but lost ~3% on the RGBA brute raw, so the pipeline stays on Node zlib.)

function encodeImage(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null && !grey) {
    // Flat (non-grey) images: palette forms only (the kit's screen does the same).
    // Grey images skip palette forms: grey samples keep value adjacency that filters
    // exploit, and the palette form never won on grey in the practice screen.
    for (const order of ['count', 'luminance', 'first']) forms.push(paletteForm(rgba, colours, order));
  }
  if (colours === null || grey) {
    const key = opaque ? null : transparentKey(rgba, grey);
    let ct, trns = null;
    if (grey) {
      ct = opaque || key !== null ? 0 : 4;
      if (key !== null) trns = Uint8Array.of(0, key);
    } else {
      ct = opaque || key !== null ? 2 : 6;
      if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
    const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
    forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  }
  // Screen every form x candidate at zlib level 6 (plus chunk overhead).
  let screened = [];
  for (const form of forms) {
    const chunks = (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
    for (const cand of buildCandidates(form.samples, form.bpp)) {
      const z = deflateSync(cand.raw, { level: 6, memLevel: 8 });
      screened.push({ form, cand, bytes: z.length + chunks + 45 });
    }
  }
  screened.sort((a, b) => a.bytes - b.bytes);
  // Re-deflate the best few (within 2%) at level 9 under several settings; keep the smallest.
  const bestBytes = screened[0].bytes;
  const finalists = screened.filter((s) => s.bytes <= bestBytes * 1.02);
  let best = null;
  for (const s of finalists) {
    for (const opt of Z9) {
      const z = deflateSync(s.cand.raw, opt);
      const chunks = [['IHDR', ihdrOf(s.form.colourType)]];
      if (s.form.plte) chunks.push(['PLTE', s.form.plte]);
      if (s.form.trns) chunks.push(['tRNS', s.form.trns]);
      chunks.push(['IDAT', new Uint8Array(z)]);
      chunks.push(['IEND', new Uint8Array(0)]);
      const png = pngOf(chunks);
      if (best === null || png.length < best.length) best = png;
    }
  }
  return best;
}

for (const id of readdirSync(I).sort()) {
  const rgba = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeImage(rgba));
}
