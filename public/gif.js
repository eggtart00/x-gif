/**
 * Tiny dependency-free GIF89a encoder + in-browser video → GIF converter.
 *
 * - 6x6x6 (216 color) palette, Floyd–Steinberg dithering
 * - LZW compression with dynamic code size, table reset at 4096 entries
 * - Frames are sampled by seeking a <video> element and drawing it to a canvas
 *
 * The pure encoding functions (quantize, lzwEncode, GifBuilder) have no DOM
 * dependencies and can be unit-tested in Node.
 */

const LEVELS = [0, 51, 102, 153, 204, 255];

/**
 * Map RGBA pixels to 6x6x6 palette indices (0..215).
 * @param {Uint8ClampedArray|Uint8Array} rgba
 * @param {number} w
 * @param {number} h
 * @param {boolean} dither Floyd–Steinberg error diffusion
 * @returns {Uint8Array} w*h palette indices
 */
export function quantize(rgba, w, h, dither = true) {
  const out = new Uint8Array(w * h);

  if (!dither) {
    for (let i = 0, p = 0; p < out.length; p++, i += 4) {
      out[p] =
        (((rgba[i] * 5 + 127) / 255) | 0) * 36 +
        (((rgba[i + 1] * 5 + 127) / 255) | 0) * 6 +
        (((rgba[i + 2] * 5 + 127) / 255) | 0);
    }
    return out;
  }

  const stride = (w + 2) * 3;
  let curr = new Float32Array(stride);
  let next = new Float32Array(stride);

  for (let y = 0; y < h; y++) {
    next.fill(0);
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const e = (x + 1) * 3;

      let r = rgba[i] + curr[e];
      let g = rgba[i + 1] + curr[e + 1];
      let b = rgba[i + 2] + curr[e + 2];
      if (r < 0) r = 0;
      else if (r > 255) r = 255;
      if (g < 0) g = 0;
      else if (g > 255) g = 255;
      if (b < 0) b = 0;
      else if (b > 255) b = 255;

      const ri = ((r * 5 + 127) / 255) | 0;
      const gi = ((g * 5 + 127) / 255) | 0;
      const bi = ((b * 5 + 127) / 255) | 0;
      out[y * w + x] = ri * 36 + gi * 6 + bi;

      const er = r - LEVELS[ri];
      const eg = g - LEVELS[gi];
      const eb = b - LEVELS[bi];

      // right 7/16
      curr[e + 3] += (er * 7) / 16;
      curr[e + 4] += (eg * 7) / 16;
      curr[e + 5] += (eb * 7) / 16;
      // bottom-left 3/16, bottom 5/16, bottom-right 1/16
      next[e - 3] += (er * 3) / 16;
      next[e - 2] += (eg * 3) / 16;
      next[e - 1] += (eb * 3) / 16;
      next[e] += (er * 5) / 16;
      next[e + 1] += (eg * 5) / 16;
      next[e + 2] += (eb * 5) / 16;
      next[e + 3] += er / 16;
      next[e + 4] += eg / 16;
      next[e + 5] += eb / 16;
    }
    const tmp = curr;
    curr = next;
    next = tmp;
  }
  return out;
}

/**
 * GIF-flavoured LZW encoder (LSB-first bit packing).
 * @param {Uint8Array} indices palette indices (0..255)
 * @param {number} minCodeSize usually 8
 * @returns {Uint8Array} raw LZW byte stream (without sub-block framing)
 */
export function lzwEncode(indices, minCodeSize = 8) {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;
  let table = new Map();

  const bytes = [];
  let bitBuf = 0;
  let bitCount = 0;
  const emit = (code) => {
    bitBuf |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) {
      bytes.push(bitBuf & 0xff);
      bitBuf >>>= 8;
      bitCount -= 8;
    }
  };

  emit(clearCode);

  let cur = indices[0] & 0xff;
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i] & 0xff;
    const key = (cur << 8) | k;
    const code = table.get(key);
    if (code !== undefined) {
      cur = code;
      continue;
    }
    emit(cur);
    if (nextCode === 4096) {
      emit(clearCode);
      table = new Map();
      nextCode = eoiCode + 1;
      codeSize = minCodeSize + 1;
    } else {
      if (nextCode >= 1 << codeSize) codeSize++;
      table.set(key, nextCode++);
    }
    cur = k;
  }
  emit(cur);
  emit(eoiCode);
  if (bitCount > 0) bytes.push(bitBuf & 0xff);

  return Uint8Array.from(bytes);
}

function writeU16(arr, offset, value) {
  arr[offset] = value & 0xff;
  arr[offset + 1] = (value >> 8) & 0xff;
}

/** Frame the LZW stream into GIF sub-blocks (max 255 bytes each). */
function subBlocks(lzw) {
  const chunks = [];
  let total = 0;
  for (let i = 0; i < lzw.length; i += 255) {
    const part = lzw.subarray(i, Math.min(i + 255, lzw.length));
    const block = new Uint8Array(part.length + 1);
    block[0] = part.length;
    block.set(part, 1);
    chunks.push(block);
    total += block.length;
  }
  chunks.push(Uint8Array.of(0));
  total += 1;
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

/** Incremental GIF89a writer. */
export class GifBuilder {
  /**
   * @param {number} width
   * @param {number} height
   * @param {{ loop?: number, palette?: Uint8Array | null }} [opts]
   */
  constructor(width, height, opts = {}) {
    this.width = width;
    this.height = height;
    this.loop = opts.loop ?? 0; // 0 = loop forever
    this.chunks = [];
    this.frameCount = 0;
    this.closed = false;

    const header = new Uint8Array(13);
    header.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0); // "GIF89a"
    writeU16(header, 6, width);
    writeU16(header, 8, height);
    header[10] = 0xf7; // global color table, 256 entries
    header[11] = 0;
    header[12] = 0;
    this.chunks.push(header);

    const palette = opts.palette || defaultPalette();
    this.chunks.push(palette);

    if (this.loop >= 0) {
      // NETSCAPE2.0 looping extension
      this.chunks.push(
        Uint8Array.of(0x21, 0xff, 0x0b, 0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30, 0x03, 0x01, this.loop & 0xff, (this.loop >> 8) & 0xff, 0x00)
      );
    }
  }

  /**
   * @param {Uint8Array} indices w*h palette indices
   * @param {number} delayMs frame delay in milliseconds
   */
  addFrame(indices, delayMs = 100) {
    if (this.closed) throw new Error("GIF already finished");
    const delay = Math.max(2, Math.round(delayMs / 10)); // centiseconds, min 2 (20ms)

    // Graphic Control Extension
    const gce = new Uint8Array(8);
    gce.set([0x21, 0xf9, 0x04, 0x04], 0); // disposal = 1 (do not dispose), no transparency
    writeU16(gce, 4, delay);
    gce[6] = 0;
    gce[7] = 0;
    this.chunks.push(gce);

    // Image Descriptor
    const desc = new Uint8Array(10);
    desc[0] = 0x2c;
    writeU16(desc, 1, 0);
    writeU16(desc, 3, 0);
    writeU16(desc, 5, this.width);
    writeU16(desc, 7, this.height);
    desc[9] = 0; // no local color table, not interlaced
    this.chunks.push(desc);

    const lzw = lzwEncode(indices, 8);
    this.chunks.push(Uint8Array.of(8), subBlocks(lzw));
    this.frameCount++;
  }

  /** @returns {Uint8Array} complete GIF file bytes */
  finish() {
    if (!this.closed) {
      this.chunks.push(Uint8Array.of(0x3b));
      this.closed = true;
    }
    let total = 0;
    for (const c of this.chunks) total += c.length;
    const out = new Uint8Array(total);
    let o = 0;
    for (const c of this.chunks) {
      out.set(c, o);
      o += c.length;
    }
    return out;
  }

  finishBlob() {
    return new Blob([this.finish()], { type: "image/gif" });
  }
}

/** 256-entry global palette: 216 web-safe colors (6x6x6) + grayscale ramp. */
export function defaultPalette() {
  const palette = new Uint8Array(256 * 3);
  for (let i = 0; i < 216; i++) {
    palette[i * 3] = LEVELS[(i / 36) | 0];
    palette[i * 3 + 1] = LEVELS[((i / 6) | 0) % 6];
    palette[i * 3 + 2] = LEVELS[i % 6];
  }
  for (let i = 0; i < 40; i++) {
    const p = 216 + i;
    const v = i < 20 ? i * 12 + 8 : (i - 20) * 12 + 254;
    const c = Math.min(255, v);
    palette[p * 3] = c;
    palette[p * 3 + 1] = c;
    palette[p * 3 + 2] = c;
  }
  return palette;
}

function frameToRgba(video, ctx, canvas, w, h) {
  ctx.drawImage(video, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h).data;
}

/**
 * Convert a video (fetched from `src`) to an animated GIF entirely in the browser.
 *
 * @param {object} opts
 * @param {string} opts.src URL of the MP4 (must be CORS-readable, e.g. the /api/download?inline=1 endpoint)
 * @param {number} [opts.fps=12]
 * @param {number} [opts.width=480] target width in px (height keeps aspect ratio)
 * @param {number} [opts.maxDuration=15] only the first N seconds are converted
 * @param {number} [opts.maxFrames=240]
 * @param {boolean} [opts.dither=true]
 * @param {(p: { phase: string, done: number, total: number }) => void} [opts.onProgress]
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<{ blob: Blob, width: number, height: number, frames: number, fps: number, seconds: number, truncated: boolean }>}
 */
export async function convertVideoToGif(opts) {
  const {
    src,
    fps = 12,
    width = 480,
    maxDuration = 15,
    maxFrames = 240,
    dither = true,
    onProgress = () => {},
    signal,
  } = opts;

  const abortError = () => {
    try {
      return new DOMException("转换已取消", "AbortError");
    } catch {
      return new Error("转换已取消");
    }
  };
  const checkAbort = () => {
    if (signal?.aborted) throw abortError();
  };

  onProgress({ phase: "download", done: 0, total: 1 });
  const res = await fetch(src, { signal });
  if (!res.ok) throw new Error(`获取视频失败（HTTP ${res.status}）`);
  const blob = await res.blob();
  checkAbort();
  onProgress({ phase: "download", done: 1, total: 1 });

  const objectUrl = URL.createObjectURL(blob);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";

  try {
    await new Promise((resolve, reject) => {
      video.onloadeddata = () => resolve();
      video.onerror = () => reject(new Error("浏览器无法解码该视频"));
      video.src = objectUrl;
    });
    checkAbort();

    const duration = video.duration;
    if (!Number.isFinite(duration) || duration <= 0) throw new Error("无法读取视频时长");

    const truncated = duration > maxDuration + 0.05;
    const usable = Math.min(duration, maxDuration);

    const vw = video.videoWidth || 480;
    const vh = video.videoHeight || 270;
    let outW = Math.max(16, Math.min(width, vw));
    outW = Math.max(2, Math.round(outW / 2) * 2);
    let outH = Math.max(2, Math.round((outW * vh) / vw / 2) * 2);

    let frames = Math.max(1, Math.round(usable * fps));
    if (frames > maxFrames) frames = maxFrames;
    const step = usable / frames; // seconds per frame
    const delayMs = step * 1000;

    const canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("无法创建画布");

    const gif = new GifBuilder(outW, outH, { loop: 0 });

    const seekTo = (t) =>
      new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error("视频定位超时"));
        }, 6000);
        const onSeeked = () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        };
        const cleanup = () => {
          clearTimeout(timer);
          video.removeEventListener("seeked", onSeeked);
        };
        video.addEventListener("seeked", onSeeked);
        if (Math.abs(video.currentTime - t) < 0.0008) {
          settled = true;
          cleanup();
          resolve();
          return;
        }
        try {
          video.currentTime = t;
        } catch (err) {
          settled = true;
          cleanup();
          reject(err);
        }
      });

    for (let i = 0; i < frames; i++) {
      checkAbort();
      const t = Math.min(Math.max(0, i * step), Math.max(0, usable - 0.002));
      await seekTo(t);
      checkAbort();
      const rgba = frameToRgba(video, ctx, canvas, outW, outH);
      const indices = quantize(rgba, outW, outH, dither);
      gif.addFrame(indices, delayMs);
      onProgress({ phase: "frames", done: i + 1, total: frames });
      // yield to the event loop so the UI stays responsive
      if (i % 2 === 1) await new Promise((r) => setTimeout(r, 0));
    }

    return {
      blob: gif.finishBlob(),
      width: outW,
      height: outH,
      frames,
      fps: Math.round((frames / usable) * 10) / 10,
      seconds: Math.round(usable * 10) / 10,
      truncated,
    };
  } finally {
    video.removeAttribute("src");
    try {
      video.load();
    } catch {}
    URL.revokeObjectURL(objectUrl);
  }
}

// re-export for tests
export { frameToRgba };
