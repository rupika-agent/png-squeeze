// png-squeeze: re-encode 1280x720 RGBA screenshots as the smallest lossless PNG.
//
// Approach, written from the PNG spec for this competition:
//  1. Decode the input PNG to raw RGBA (own decoder: all 8-bit colour types,
//     all five row filters).
//  2. Survey the pixels (opacity, greyness, colour counts, and whether every
//     transparent pixel shares one value no opaque pixel uses) and shrink the
//     sample format before filtering: palette (at most 256 distinct RGBA
//     colours, entries ordered by count or by luminance, transparent entries
//     first so tRNS stays short), grey (type 0), grey+alpha (type 4), plain
//     RGB (type 2) when opaque, RGB with a tRNS key when transparency is a
//     single value, otherwise full RGBA. Fully transparent pixels keep their
//     exact RGB values.
//  3. For each form, try several per-row filter selections and keep the one
//     whose zlib stream is smallest: minimum-sum (the PNG spec's section
//     12.8 heuristic), fewest-distinct-byte-pairs, and the single fixed
//     filter with the lowest total minimum-sum score; grey forms also try
//     brute force (each row weighed by real compression against the bytes
//     already written). Every candidate is weighed by real deflate runs at
//     level 9, default and filtered strategies, so the choice is by bytes,
//     not by a proxy.
//  4. Emit exactly IHDR, PLTE (palette only), tRNS (when needed), one IDAT,
//     IEND, each with a correct CRC-32. No other chunks, bit depth 8, no
//     interlacing. The work per image is fixed (no clock, no randomness),
//     so two runs write identical bytes.

import { deflateSync, inflateSync, constants as zlibConstants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// ---- CRC-32 (PNG's ISO 3309 polynomial) ----
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---- PNG decoding ----

function paethPredictor(left, up, upLeft) {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return up;
  return upLeft;
}

// Decode any 8-bit, non-interlaced PNG into RGBA bytes.
function decodePng(bytes) {
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error('not a PNG file');
  }
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette = null;
  let trns = null;
  const idatParts = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let sawIend = false;
  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = view.getUint32(offset + 8, false);
      height = view.getUint32(offset + 12, false);
      if (data[8] !== 8) throw new Error('only bit depth 8 is supported');
      colourType = data[9];
      if (!(colourType in CHANNELS)) throw new Error('unsupported colour type ' + colourType);
      if (data[12] !== 0) throw new Error('interlaced PNGs are not supported');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
    offset += 12 + length;
  }
  if (!sawIend || width === 0 || height === 0) throw new Error('incomplete PNG');
  const channels = CHANNELS[colourType];
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(idatParts));
  if (raw.length !== height * (stride + 1)) throw new Error('inflated size mismatch');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const rowIn = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const rowOut = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? rowOut[x - channels] : 0;
      const up = prev !== null ? prev[x] : 0;
      const upLeft = x >= channels && prev !== null ? prev[x - channels] : 0;
      let value = rowIn[x];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) value += paethPredictor(left, up, upLeft);
      else if (filter !== 0) throw new Error('unknown row filter ' + filter);
      rowOut[x] = value & 0xff;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, p = 0; i < samples.length; i += channels, p += 4) {
    if (colourType === 6) {
      rgba[p] = samples[i];
      rgba[p + 1] = samples[i + 1];
      rgba[p + 2] = samples[i + 2];
      rgba[p + 3] = samples[i + 3];
    } else if (colourType === 2) {
      rgba[p] = samples[i];
      rgba[p + 1] = samples[i + 1];
      rgba[p + 2] = samples[i + 2];
      rgba[p + 3] = 255;
    } else if (colourType === 0) {
      rgba[p] = samples[i];
      rgba[p + 1] = samples[i];
      rgba[p + 2] = samples[i];
      rgba[p + 3] = 255;
    } else if (colourType === 4) {
      rgba[p] = samples[i];
      rgba[p + 1] = samples[i];
      rgba[p + 2] = samples[i];
      rgba[p + 3] = samples[i + 1];
    } else {
      // Palette: samples hold indices into PLTE, alpha from tRNS (default 255).
      const index = samples[i] * 3;
      rgba[p] = palette[index];
      rgba[p + 1] = palette[index + 1];
      rgba[p + 2] = palette[index + 2];
      rgba[p + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { width, height, rgba };
}

// ---- Image survey ----

// What an image holds: opacity, greyness, its colours when at most 256, and
// the one fully transparent value (grey sample, or RGB triple packed as an
// integer) that no opaque pixel uses, when transparency is exactly that.
function analyse(rgba) {
  const pixels = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let p = 0, d = 0; p < pixels; p++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d + 1] !== rgba[d + 2]) grey = false;
    if (!many) {
      const key = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else {
        counts.set(key, k + 1);
      }
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => ({
      r: (word >>> 24) & 0xff,
      g: (word >>> 16) & 0xff,
      b: (word >>> 8) & 0xff,
      a: word & 0xff,
      word,
      count,
    }));
  }
  // The single transparent value, if every non-opaque pixel is alpha 0 with
  // that value and no opaque pixel carries it.
  let key = null;
  if (!opaque) {
    let single = -1;
    let mixed = false;
    for (let d = 0; d < rgba.length; d += 4) {
      const a = rgba[d + 3];
      if (a === 255) continue;
      if (a !== 0) {
        mixed = true;
        break;
      }
      const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
      if (single === -1) single = v;
      else if (single !== v) {
        mixed = true;
        break;
      }
    }
    if (!mixed && single !== -1) {
      let clash = false;
      for (let d = 0; d < rgba.length; d += 4) {
        if (rgba[d + 3] !== 255) continue;
        const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
        if (v === single) {
          clash = true;
          break;
        }
      }
      if (!clash) key = single;
    }
  }
  return { opaque, grey, colours, key };
}

// ---- Palette forms ----

function luminanceOf(c) {
  return 299 * c.r + 587 * c.g + 114 * c.b;
}

// Order palette entries: transparent ones first (by alpha), then by count
// (most used first) or by luminance (darkest first).
function orderPalette(colours, order) {
  return [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return luminanceOf(x) - luminanceOf(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = orderPalette(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  const alphas = new Uint8Array(entries.length);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    alphas[i] = c.a;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : alphas.subarray(0, transparent);
  const pixels = rgba.length >>> 2;
  const indices = new Uint8Array(pixels);
  for (let p = 0, d = 0; p < pixels; p++, d += 4) {
    const key = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
    indices[p] = index.get(key);
  }
  return { plte, trns, indices };
}

// ---- Row filtering ----

// Filter one image's sample rows. `mode` is a fixed filter (0-4), 'minsum'
// (each row the filter with the smallest sum of absolute signed bytes),
// 'pairs' (each row the filter with the fewest distinct neighbouring byte
// pairs) or 'brute' (each row the filter whose trial row compresses
// smallest by zlib at level 4, given the 32 KiB written before it).
// Returns the filtered data and, for the 'minsum' mode, each fixed filter's
// total minimum-sum score over all rows (used to pick a fixed filter worth
// trying on its own).
function filterRows(samples, width, height, channels, mode) {
  const stride = width * channels;
  const out = new Uint8Array(height * (stride + 1));
  if (typeof mode === 'number') {
    for (let y = 0; y < height; y++) {
      const row = samples.subarray(y * stride, (y + 1) * stride);
      const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
      const at = y * (stride + 1);
      out[at] = mode;
      const dst = out.subarray(at + 1, at + 1 + stride);
      for (let x = 0; x < stride; x++) {
        const left = x >= channels ? row[x - channels] : 0;
        const up = prev !== null ? prev[x] : 0;
        const upLeft = x >= channels && prev !== null ? prev[x - channels] : 0;
        let value = row[x];
        if (mode === 1) value -= left;
        else if (mode === 2) value -= up;
        else if (mode === 3) value -= (left + up) >> 1;
        else if (mode === 4) value -= paethPredictor(left, up, upLeft);
        dst[x] = value & 0xff;
      }
    }
    return { data: out, sums: null };
  }
  const scratch = [];
  for (let f = 0; f < 5; f++) scratch.push(new Uint8Array(stride));
  const sums = new Float64Array(5);
  const seen = new Uint32Array(65536);
  const trial = new Uint8Array(stride + 1);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const row = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const costs = [0, 0, 0, 0, 0];
    const stamps = [++stamp, ++stamp, ++stamp, ++stamp, ++stamp];
    const previous = [0, 1, 2, 3, 4];
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? row[x - channels] : 0;
      const up = prev !== null ? prev[x] : 0;
      const upLeft = x >= channels && prev !== null ? prev[x - channels] : 0;
      const value = row[x];
      const filtered = [
        value,
        (value - left) & 0xff,
        (value - up) & 0xff,
        (value - ((left + up) >> 1)) & 0xff,
        (value - paethPredictor(left, up, upLeft)) & 0xff,
      ];
      for (let f = 0; f < 5; f++) {
        const v = filtered[f];
        scratch[f][x] = v;
        // costs[f] holds this row's score for filter f: the sum of absolute
        // signed bytes for 'minsum', the distinct-pair count for 'pairs'.
        // 'brute' scores rows after the loop, by real compression.
        if (mode === 'minsum') costs[f] += v >= 128 ? 256 - v : v;
        else if (mode === 'pairs') {
          const pair = (previous[f] << 8) | v;
          if (seen[pair] !== stamps[f]) {
            seen[pair] = stamps[f];
            costs[f]++;
          }
          previous[f] = v;
        }
      }
    }
    for (let f = 0; f < 5; f++) sums[f] += mode === 'minsum' ? costs[f] : 0;
    if (mode === 'brute') {
      // Weigh each trial row by compressing it after the bytes already
      // chosen, at level 4; keep the filter whose trial is smallest.
      const at = y * (stride + 1);
      const context = out.subarray(Math.max(0, at - 32768), at);
      for (let f = 0; f < 5; f++) {
        trial[0] = f;
        trial.set(scratch[f], 1);
        const opts = context.length === 0
          ? { level: 4 }
          : { level: 4, dictionary: context };
        costs[f] = deflateSync(trial, opts).length;
      }
    }
    let best = 0;
    for (let f = 1; f < 5; f++) {
      if (costs[f] < costs[best]) best = f;
    }
    const at = y * (stride + 1);
    out[at] = best;
    out.set(scratch[best], at + 1);
  }
  return { data: out, sums };
}

// ---- PNG assembly ----

function assemblePng(width, height, colourType, plte, trns, zlibStream) {
  const chunks = [];
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  chunks.push(['IHDR', ihdr]);
  if (plte !== null) chunks.push(['PLTE', plte]);
  if (trns !== null) chunks.push(['tRNS', trns]);
  chunks.push(['IDAT', zlibStream]);
  chunks.push(['IEND', new Uint8Array(0)]);
  let size = PNG_SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  out.set(PNG_SIGNATURE, 0);
  const outView = new DataView(out.buffer);
  let at = PNG_SIGNATURE.length;
  for (const [type, data] of chunks) {
    outView.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    outView.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

// ---- Encoding: weigh every applicable form by real deflate runs ----

function samplesOf(rgba, colourType) {
  const pixels = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const channels = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(pixels * channels);
  for (let p = 0, d = 0, s = 0; p < pixels; p++, d += 4, s += channels) {
    if (colourType === 0) {
      out[s] = rgba[d];
    } else if (colourType === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function encodeImage(image) {
  const { width, height, rgba } = image;
  const pixels = width * height;
  const info = analyse(rgba);

  // The best finished PNG seen so far: its total file size and its parts.
  let best = null;
  const evaluate = (colourType, samples, channels, plte, trns, mode) => {
    const { data, sums } = filterRows(samples, width, height, channels, mode);
    const overhead = (plte !== null ? 12 + plte.length : 0) + (trns !== null ? 12 + trns.length : 0);
    const plain = deflateSync(data, { level: 9 });
    const filtered = deflateSync(data, { level: 9, strategy: zlibConstants.Z_FILTERED });
    const zlib = plain.length <= filtered.length ? plain : filtered;
    const total = zlib.length + overhead;
    if (best === null || total < best.total) {
      best = { total, colourType, plte, trns, zlib };
    }
    return sums;
  };
  // Try a channel form with the adaptive modes, then its best fixed filter.
  // Brute force is weighed only for grey forms, where it wins clearly; on
  // colour forms it costs seconds for bytes.
  const evaluateChannels = (colourType, samples, channels, plte, trns) => {
    const sums = evaluate(colourType, samples, channels, plte, trns, 'minsum');
    evaluate(colourType, samples, channels, plte, trns, 'pairs');
    let fixed = 0;
    for (let f = 1; f < 5; f++) {
      if (sums[f] < sums[fixed]) fixed = f;
    }
    evaluate(colourType, samples, channels, plte, trns, fixed);
    if (colourType === 0 || colourType === 4) {
      evaluate(colourType, samples, channels, plte, trns, 'brute');
    }
  };

  // Palette forms, in count order and in luminance order.
  if (info.colours !== null) {
    for (const order of ['count', 'luminance']) {
      const form = paletteForm(rgba, info.colours, order);
      evaluate(3, form.indices, 1, form.plte, form.trns, 0);
      evaluate(3, form.indices, 1, form.plte, form.trns, 'minsum');
    }
    if (info.grey) {
      // A grey image with few colours is also tried as plain grey.
      evaluateChannels(0, samplesOf(rgba, 0), 1, null, null);
    }
  } else if (info.grey) {
    if (info.opaque || info.key !== null) {
      // Grey, opaque (or transparent by a single key value): type 0.
      const trns = info.key === null ? null : Uint8Array.of(0, info.key);
      evaluateChannels(0, samplesOf(rgba, 0), 1, null, trns);
    } else {
      evaluateChannels(4, samplesOf(rgba, 4), 2, null, null);
    }
  } else if (info.opaque || info.key !== null) {
    // Colour, opaque (or transparent by a single key value): type 2.
    let trns = null;
    if (info.key !== null) {
      trns = Uint8Array.of(0, info.key >>> 16, 0, (info.key >>> 8) & 0xff, 0, info.key & 0xff);
    }
    evaluateChannels(2, samplesOf(rgba, 2), 3, null, trns);
  } else {
    evaluateChannels(6, rgba, 4, null, null);
  }

  return assemblePng(width, height, best.colourType, best.plte, best.trns, best.zlib);
}

// ---- Entry point ----

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const png = encodeImage(image);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}
