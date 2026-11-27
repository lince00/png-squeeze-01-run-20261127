// Squeeze screenshots into the smallest PNG, 27 November 2026.
//
// A fresh, self-contained Node 22 program (stdlib only, no network, no clock):
// it decodes each 1280x720 RGBA screenshot, picks the smallest exact
// representation it can find (palette / grey / grey+alpha / RGB / RGBA, with a
// tRNS key when a single fully-transparent value allows it), chooses the
// per-row PNG filters (fixed, minimum-sum, or per-row brute force weighed by
// real deflate), then writes the winner with zlib level 9. Every decision is
// a deterministic function of the input pixels, so two runs write identical
// bytes. MIT.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const W = 1280;
const H = 720;

// ---------------------------------------------------------------------------
// CRC-32 (PNG's polynomial) and chunk assembly.
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function assemblePng(chunks) {
  let total = 8;
  for (const [, data] of chunks) total += 12 + data.length;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdr(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// PNG decoding: signature, chunks, inflate, unfilter, expand to RGBA.
// ---------------------------------------------------------------------------
function paethPredict(left, up, upLeft) {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  return pb <= pc ? up : upLeft;
}

function decodePng(bytes) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idatParts = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(`bad CRC in ${type}`);
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error(`unsupported chunk ${type}`);
    }
  }
  if (!header || !ended || idatParts.length === 0) throw new Error('incomplete PNG');
  if (header.depth !== 8 || header.interlace !== 0) throw new Error('unsupported PNG form');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[header.colourType];
  if (channels === undefined) throw new Error('unsupported colour type');
  const stride = header.width * channels;
  const expected = header.height * (stride + 1);
  const raw = inflateSync(idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to the wrong length');
  const samples = new Uint8Array(header.height * stride);
  const bpp = channels;
  for (let y = 0; y < header.height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`row ${y} has filter ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    for (let i = 0; i < stride; i++) {
      let v = raw[src + i];
      if (ft === 1) v += i >= bpp ? samples[o + i - bpp] : 0;
      else if (ft === 2) v += y > 0 ? samples[p + i] : 0;
      else if (ft === 3) v += (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      else if (ft === 4) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        v += paethPredict(a, b, c);
      }
      samples[o + i] = v;
    }
  }
  const n = header.width * header.height;
  const rgba = new Uint8Array(n * 4);
  const ct = header.colourType;
  if (ct === 6) {
    rgba.set(samples);
  } else if (ct === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (ct === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (ct === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width: header.width, height: header.height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis: opaque? grey? distinct colours (cap 257)? tRNS key?
// ---------------------------------------------------------------------------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let tooMany = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!tooMany) {
      const key = ((r * 256 + g) * 256 + b) * 256 + a;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) tooMany = true;
        else counts.set(key, 1);
      } else counts.set(key, k + 1);
    }
  }
  return { opaque, grey, colours: tooMany ? null : counts };
}

// One fully-transparent value the image may key by tRNS instead of an alpha
// channel: every non-opaque pixel is alpha 0 with that same value, and no
// opaque pixel uses the value. Returns the value (grey sample, or 24-bit RGB)
// or null.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// ---------------------------------------------------------------------------
// Candidate forms: palette (by count / by luminance), grey, grey+alpha,
// RGB (+tRNS key), RGBA. Each form: { colourType, bpp, samples, plte, trns }.
// ---------------------------------------------------------------------------
function paletteForm(rgba, counts, order) {
  const list = [...counts.entries()].map(([key, count]) => ({
    key,
    count,
    r: (key >>> 24) & 0xff,
    g: (key >>> 16) & 0xff,
    b: (key >>> 8) & 0xff,
    a: key & 0xff,
  }));
  const luminance = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  list.sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return luminance(x) - luminance(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
  const index = new Map(list.map((c, i) => [c.key, i]));
  const plte = new Uint8Array(list.length * 3);
  let transparent = 0;
  list.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(list.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = ((rgba[d] * 256 + rgba[d + 1]) * 256 + rgba[d + 2]) * 256 + rgba[d + 3];
    indices[i] = index.get(key);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function channelSamples(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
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

function formsOf(rgba, info) {
  const forms = [];
  if (info.colours !== null) {
    forms.push({ form: paletteForm(rgba, info.colours, 'count'), filters: [0, 'minsum'] });
    forms.push({ form: paletteForm(rgba, info.colours, 'luminance'), filters: [0, 'minsum', 'brute'] });
    if (!info.grey) return forms;
  }
  const key = info.opaque ? null : transparentKey(rgba, info.grey);
  let ct;
  let trns = null;
  if (info.grey) {
    ct = info.opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = info.opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  forms.push({
    form: { colourType: ct, bpp: { 0: 1, 2: 3, 4: 2, 6: 4 }[ct], samples: channelSamples(rgba, ct), plte: null, trns },
    filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// ---------------------------------------------------------------------------
// Filtering: the five PNG filters, minimum-sum choice, distinct-pairs cost,
// and per-row brute force weighed by real deflate against the 32 KiB written
// before the row (the same context a real zlib stream would see).
// ---------------------------------------------------------------------------
function filterOne(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? cur[i - bpp] : 0;
    const up = prev === null ? 0 : prev[i];
    let v;
    if (type === 1) v = cur[i] - left;
    else if (type === 2) v = cur[i] - up;
    else if (type === 3) v = cur[i] - ((left + up) >> 1);
    else v = cur[i] - paethPredict(left, up, prev !== null && i >= bpp ? prev[i - bpp] : 0);
    out[i] = v;
  }
}

function signedCost(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsCost(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function filteredData(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  const seenPairs = new Uint32Array(65536);
  let stampBase = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    stampBase += 5;
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterOne(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    const dict = before.length === 0 ? undefined : before;
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterOne(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') cost = signedCost(trial[t]);
      else if (choice === 'pairs') cost = pairsCost(trial[t], seenPairs, stampBase + t);
      else {
        const row = new Uint8Array(stride + 1);
        row[0] = t;
        row.set(trial[t], 1);
        cost = deflateSync(row, dict === undefined ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: dict }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL = [
  { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 6, memLevel: 8, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 9, strategy: constants.Z_RLE },
  { level: 6, memLevel: 8, strategy: constants.Z_RLE },
];

function chunkOverhead(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdr(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return assemblePng(chunks);
}

// ---------------------------------------------------------------------------
// One image: screen every form/filter at zlib level 6, then re-deflate the
// winner at level 9 under three strategies and keep the smallest file.
// ---------------------------------------------------------------------------
function squeezeOne(rgba, width, height) {
  const info = analyse(rgba);
  const overhead = (form) => chunkOverhead(form);
  // Keep the two best screened candidates: level 6 can rank differently
  // from level 9, so both get a level-9 final.
  const ranked = [];
  for (const { form, filters } of formsOf(rgba, info)) {
    for (const choice of filters) {
      const data = filteredData(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + overhead(form);
      ranked.push({ form, data, bytes, screened: zlib });
    }
  }
  ranked.sort((a, b) => a.bytes - b.bytes);
  const finalists = ranked.slice(0, 2);
  let best = null; // { form, zlib, bytes }
  for (const cand of finalists) {
    // Final: the candidate's filtered data under several zlib settings.
    // Level 9 is not always smaller than level 6 on these images, so try
    // both; RLE only helps single-channel data (long runs of one byte).
    const strategies = cand.form.bpp === 1 ? FINAL : FINAL.slice(0, 4);
    const tried = [cand.screened];
    for (const opts of strategies) {
      if (opts.level === 6 && opts.strategy === constants.Z_DEFAULT_STRATEGY) continue; // already screened
      tried.push(deflateSync(cand.data, opts));
    }
    for (const zlib of tried) {
      const bytes = zlib.length + overhead(cand.form);
      if (best === null || bytes < best.bytes) best = { form: cand.form, zlib, bytes };
    }
  }
  return pngOfForm(width, height, best.form, best.zlib);
}

// ---------------------------------------------------------------------------
// Main: every instance in /input (or $MAKEFUN_INPUT_DIR) to /output.
// ---------------------------------------------------------------------------
for (const id of readdirSync(IN_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(IN_DIR, id, 'image.png'))));
  if (image.width !== W || image.height !== H) throw new Error(`${id}: unexpected size ${image.width}x${image.height}`);
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  writeFileSync(join(OUT_DIR, id, 'image.png'), squeezeOne(image.rgba, image.width, image.height));
}
