/* ==========================================================================
   ASCII Portrait - animated, living ASCII rendering of a photograph.

   Vanilla JS + Canvas 2D + requestAnimationFrame. No dependencies.

   Architecture (each block below is self-contained):
     1. CONFIG      default settings, glyph ramp, timeline constants
     2. RANDOM      seeded PRNG + integer hashes + value noise
     3. GLYPHS      measures glyph ink density, builds the sorted ramp,
                    the luminance->glyph lookup and the pre-rendered atlas
     4. SAMPLER     resamples the photo onto the character grid, computes
                    luminance, auto-levels, sharpening, tone curve
     5. TIMELINE    per-cell reveal times (the top-to-bottom build-up)
     6. RENDERER    per-frame: reveal / decode / living animation -> canvas
     7. RECORDER    MediaRecorder video export
     8. UI          panel, sliders, keyboard, drag & drop, pan / zoom
     9. MAIN LOOP   requestAnimationFrame driver

   Everything random is derived from a seed, so a given seed + settings
   always produces the same animation (useful for re-recording).
   ========================================================================== */
(() => {
  'use strict';

  /* ======================================================================
     1. CONFIG
     ====================================================================== */
  const DEFAULTS = Object.freeze({
    fontSize: 8,          // glyph size in CSS px
    density: 1.0,         // cells per glyph size (>1 = tighter packing, more detail)
    brightness: -0.03,    // -0.5 .. 0.5
    contrast: 1.3,        // multiplier around mid grey (high: shadows fall to black)
    detail: 0.7,          // local-contrast sharpening amount
    speed: 1.0,           // living-animation speed multiplier
    variation: 0.35,      // character variation intensity 0..1
    revealDuration: 7,    // seconds for the full build-up
    zoom: 1.0,
    glow: 0.35,           // soft bloom amount 0..1
    frame: 'fit',         // 'fit' | 'landscape' | 'vertical'
  });

  // Candidate glyphs. They are re-sorted by *measured* ink density at runtime,
  // so the order here does not matter. The space is the "empty" glyph.
  const GLYPH_SET = " .'`,:;-~+*=?!ox%X08#&@";

  const GLYPH_LEVELS = 32;   // brightness steps pre-rendered in the atlas
  const BLANK = 0.09;        // luminance below this renders as empty (black)
  const GAMMA = 1.18;        // >1 keeps mid-tones from crowding the dense glyphs
  const FONT_FAMILY = 'Consolas, "SF Mono", Menlo, "DejaVu Sans Mono", "Courier New", monospace';
  const FONT_WEIGHT = '600';

  // Timeline, expressed as fractions of the reveal duration (7 s by default):
  //   0 - 1/7  black screen, a few scattered characters
  //   1/7-5/7  sweep top -> bottom (upper part first, then the rest)
  //   5/7 - 1  fine details sharpen in, dark tones fill in
  //   > 1      living portrait
  const T_SCATTER_END = 1 / 7;
  const T_SWEEP_END = 5 / 7;
  const CELL_FADE = 0.11;    // how long a single cell takes to "decode"

  /* ======================================================================
     2. RANDOM - seeded and deterministic
     ====================================================================== */
  function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** Integer hash of two ints -> [0,1). Stateless, so usable per cell per tick. */
  function hash2(a, b) {
    let h = Math.imul(a ^ 0x27d4eb2d, 0x165667b1) ^ Math.imul(b + 0x9e3779b9, 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
    h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
    h ^= h >>> 15;
    return (h >>> 0) / 4294967296;
  }

  function hash3(x, y, z) { return hash2(x * 73856093 ^ y * 19349663, z); }

  const smooth = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

  /** Smooth 3D value noise in [0,1). Used on a coarse grid only (cheap). */
  function noise3(x, y, z, seed) {
    const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
    const xf = smooth(x - xi), yf = smooth(y - yi), zf = smooth(z - zi);
    const s = seed | 0;
    const n = (dx, dy, dz) => hash3(xi + dx + s, yi + dy, zi + dz);
    const x00 = n(0, 0, 0) + (n(1, 0, 0) - n(0, 0, 0)) * xf;
    const x10 = n(0, 1, 0) + (n(1, 1, 0) - n(0, 1, 0)) * xf;
    const x01 = n(0, 0, 1) + (n(1, 0, 1) - n(0, 0, 1)) * xf;
    const x11 = n(0, 1, 1) + (n(1, 1, 1) - n(0, 1, 1)) * xf;
    const y0 = x00 + (x10 - x00) * yf;
    const y1 = x01 + (x11 - x01) * yf;
    return y0 + (y1 - y0) * zf;
  }

  /* ======================================================================
     3. GLYPHS - density measurement, lookup table, atlas
     ====================================================================== */
  const Glyphs = {
    chars: [],        // sorted by ink density, chars[0] === ' '
    density: [],      // normalised 0..1
    lut: null,        // Uint8Array(1024): luminance -> glyph index
    bytes: null,      // 8-bit glyph masks: [glyph][level][pixel]
    tileW: 0, tileH: 0,
    aspect: 0.6,      // glyph advance width / font size

    /** Measure how much "ink" every glyph puts on screen and sort by it. */
    analyse() {
      const S = 48;
      const c = document.createElement('canvas');
      c.width = S; c.height = S;
      const g = c.getContext('2d', { willReadFrequently: true });
      g.font = `${FONT_WEIGHT} ${S * 0.8}px ${FONT_FAMILY}`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      this.aspect = g.measureText('M').width / (S * 0.8) || 0.6;
      const list = [];
      for (const ch of new Set(GLYPH_SET)) {
        g.clearRect(0, 0, S, S);
        g.fillStyle = '#fff';
        g.fillText(ch, S / 2, S / 2);
        const d = g.getImageData(0, 0, S, S).data;
        let sum = 0;
        for (let i = 3; i < d.length; i += 4) sum += d[i];
        list.push({ ch, ink: sum });
      }
      list.sort((a, b) => a.ink - b.ink);
      const max = list[list.length - 1].ink || 1;
      this.chars = list.map((o) => o.ch);
      this.density = list.map((o) => o.ink / max);

      // Lookup: map luminance (0..1, quantised to 1024) to the glyph whose
      // normalised density is closest. Non-space glyph densities are rescaled
      // to span 0..1 so the full ramp is always used.
      const dMin = this.density[1], dMax = 1;
      this.lut = new Uint8Array(1024);
      for (let i = 0; i < 1024; i++) {
        const v = i / 1023;
        if (v < BLANK) { this.lut[i] = 0; continue; }
        const target = (v - BLANK) / (1 - BLANK);
        let best = 1, bestErr = Infinity;
        for (let k = 1; k < this.chars.length; k++) {
          const nd = (this.density[k] - dMin) / (dMax - dMin);
          const err = Math.abs(nd - target);
          if (err < bestErr) { bestErr = err; best = k; }
        }
        this.lut[i] = best;
      }
    },

    /**
     * Pre-render every glyph at every brightness level as 8-bit grey masks.
     * Layout: bytes[((glyph * GLYPH_LEVELS) + level) * tileW * tileH + pixel].
     * The renderer blits these directly into a frame buffer (no per-glyph
     * canvas calls), which is what keeps tens of thousands of characters at 60 FPS.
     */
    buildAtlas(fontPx) {
      const tileW = Math.ceil(fontPx * this.aspect) + 2;
      const tileH = Math.ceil(fontPx * 1.2) + 2;
      const n = this.chars.length;
      const c = document.createElement('canvas');
      c.width = tileW * n;
      c.height = tileH;
      const g = c.getContext('2d', { willReadFrequently: true });
      g.font = `${FONT_WEIGHT} ${fontPx}px ${FONT_FAMILY}`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillStyle = '#fff';
      for (let k = 1; k < n; k++) g.fillText(this.chars[k], k * tileW + tileW / 2, tileH / 2 + fontPx * 0.04);
      const img = g.getImageData(0, 0, c.width, c.height).data;

      const tile = tileW * tileH;
      const bytes = new Uint8Array(n * GLYPH_LEVELS * tile);
      for (let l = 0; l < GLYPH_LEVELS; l++) {
        // Perceptual brightness curve; never fully dark so faint glyphs read.
        const gray = 0.1 + 0.9 * Math.pow(l / (GLYPH_LEVELS - 1), 0.85);
        for (let k = 1; k < n; k++) {
          const base = (k * GLYPH_LEVELS + l) * tile;
          for (let y = 0; y < tileH; y++) {
            for (let x = 0; x < tileW; x++) {
              const a = img[(y * c.width + k * tileW + x) * 4 + 3];
              bytes[base + y * tileW + x] = Math.round(a * gray);
            }
          }
        }
      }
      this.bytes = bytes;
      this.tileW = tileW;
      this.tileH = tileH;
    },
  };

  /* ======================================================================
     4. SAMPLER - photo -> per-cell luminance with contrast & detail
     ====================================================================== */
  const Sampler = {
    canvas: document.createElement('canvas'),

    /**
     * Resample `img` onto a cols x rows grid. The image is drawn in device
     * space at `rect`; the grid origin is (gx, gy) with cell size cw x ch.
     * Each cell is supersampled (ss x ss) and averaged.
     * Returns { lum: Float32Array, inside: Uint8Array }.
     */
    sample(img, rect, grid) {
      const { cols, rows, cw, ch, gx, gy } = grid;
      const ss = Math.max(1, Math.min(4, Math.floor(Math.sqrt(2.5e6 / (cols * rows)))));
      const w = cols * ss, h = rows * ss;
      const c = this.canvas;
      c.width = w; c.height = h;
      const g = c.getContext('2d', { willReadFrequently: true });
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.fillStyle = '#000';
      g.fillRect(0, 0, w, h);
      g.imageSmoothingEnabled = true;
      g.imageSmoothingQuality = 'high';
      g.setTransform(ss / cw, 0, 0, ss / ch, -gx * ss / cw, -gy * ss / ch);
      g.drawImage(img, rect.x, rect.y, rect.w, rect.h);
      const data = g.getImageData(0, 0, w, h).data;

      const n = cols * rows;
      const lum = new Float32Array(n);
      const inside = new Uint8Array(n);
      const inv = 1 / (ss * ss * 255);
      for (let r = 0; r < rows; r++) {
        for (let cIdx = 0; cIdx < cols; cIdx++) {
          let sum = 0;
          for (let y = 0; y < ss; y++) {
            let p = ((r * ss + y) * w + cIdx * ss) * 4;
            for (let x = 0; x < ss; x++, p += 4) {
              sum += 0.2126 * data[p] + 0.7152 * data[p + 1] + 0.0722 * data[p + 2];
            }
          }
          const i = r * cols + cIdx;
          lum[i] = sum * inv;
          const cx = gx + (cIdx + 0.5) * cw, cy = gy + (r + 0.5) * ch;
          inside[i] = cx >= rect.x && cx < rect.x + rect.w && cy >= rect.y && cy < rect.y + rect.h ? 1 : 0;
        }
      }
      return { lum, inside };
    },

    /** Separable box blur on a grid (running sums), radius in cells. */
    blur(src, cols, rows, radius) {
      const r = Math.max(1, Math.round(radius));
      const tmp = new Float32Array(src.length);
      const out = new Float32Array(src.length);
      for (let y = 0; y < rows; y++) {
        const o = y * cols;
        let acc = 0;
        for (let x = -r; x <= r; x++) acc += src[o + Math.min(cols - 1, Math.max(0, x))];
        for (let x = 0; x < cols; x++) {
          tmp[o + x] = acc / (2 * r + 1);
          acc += src[o + Math.min(cols - 1, x + r + 1)] - src[o + Math.max(0, x - r)];
        }
      }
      for (let x = 0; x < cols; x++) {
        let acc = 0;
        for (let y = -r; y <= r; y++) acc += tmp[Math.min(rows - 1, Math.max(0, y)) * cols + x];
        for (let y = 0; y < rows; y++) {
          out[y * cols + x] = acc / (2 * r + 1);
          acc += tmp[Math.min(rows - 1, y + r + 1) * cols + x] - tmp[Math.max(0, y - r) * cols + x];
        }
      }
      return out;
    },

    /**
     * Tone-map raw luminance into display values:
     *   auto levels (0.5%..99.5% percentiles of the portrait area)
     *   -> local-contrast sharpening (two radii, keeps facial detail)
     *   -> user contrast / brightness.
     * Returns { target, soft }: `soft` is a blurred version used while the
     * portrait is still resolving (details sharpen in during 5-7 s).
     */
    tone(raw, inside, cols, rows, s) {
      const hist = new Uint32Array(256);
      let count = 0;
      for (let i = 0; i < raw.length; i++) if (inside[i]) { hist[Math.min(255, raw[i] * 255 | 0)]++; count++; }
      const pct = (p) => {
        let acc = 0;
        const lim = count * p;
        for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= lim) return i / 255; }
        return 1;
      };
      const lo = count ? pct(0.005) : 0;
      let hi = count ? pct(0.998) : 1;
      if (hi - lo < 0.05) hi = lo + 0.05;

      const n = raw.length;
      const lv = new Float32Array(n);
      for (let i = 0; i < n; i++) lv[i] = clamp01((raw[i] - lo) / (hi - lo));

      const small = this.blur(lv, cols, rows, 1);
      const large = this.blur(lv, cols, rows, Math.max(3, cols / 28));
      const softR = this.blur(lv, cols, rows, Math.max(2, cols / 70));

      // Contrast/brightness, then a gentle gamma + highlight shoulder so faces
      // keep tonal separation instead of saturating into a wall of '@'.
      const curve = (v) => {
        v = clamp01((v - 0.5) * s.contrast + 0.5 + s.brightness);
        v = Math.pow(v, GAMMA);
        return v > 0.82 ? 0.82 + (v - 0.82) * 0.6 : v;
      };
      const target = new Float32Array(n);
      const soft = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        if (!inside[i]) continue;
        const sharp = lv[i] + s.detail * (lv[i] - small[i]) + s.detail * 0.25 * (lv[i] - large[i]);
        target[i] = curve(sharp);
        soft[i] = curve(softR[i]);
      }
      return { target, soft };
    },
  };

  /* ======================================================================
     5. TIMELINE + per-cell state
     ====================================================================== */
  const Cells = {
    cols: 0, rows: 0, cw: 0, ch: 0, gx: 0, gy: 0,
    target: null,   // final luminance
    soft: null,     // blurred luminance (early reveal)
    inside: null,   // cell lies on the photograph
    revealAt: null, // normalised reveal time per cell
    seed: null,     // per-cell random integer
    phase: null,    // per-cell random 0..1 (desynchronises flicker)
    baseGlyph: null,// glyph jitter offset (static texture variety)
    noiseW: 0, noiseH: 0, noise: null, // coarse brightness field

    /** (Re)compute everything that depends on grid + image + settings. */
    build(img, settings, view, seed) {
      const { W, H, pxRatio } = view;
      const fontPx = settings.fontSize * pxRatio;
      const ch = Math.max(3, fontPx / settings.density);
      const cw = Math.max(2, ch * Glyphs.aspect);
      const cols = Math.ceil(W / cw);
      const rows = Math.ceil(H / ch);
      const gx = (W - cols * cw) / 2;
      const gy = (H - rows * ch) / 2;
      Object.assign(this, { cols, rows, cw, ch, gx, gy });

      Glyphs.buildAtlas(Math.round(fontPx));

      // Portrait rectangle: contain-fit with a small margin, then zoom & pan.
      const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
      const fit = Math.min((W * 0.96) / iw, (H * 0.96) / ih) * settings.zoom;
      const rw = iw * fit, rh = ih * fit;
      const rect = { x: (W - rw) / 2 + view.panX * rw, y: (H - rh) / 2 + view.panY * rh, w: rw, h: rh };
      this.rect = rect;

      const { lum, inside } = Sampler.sample(img, rect, this);
      this.raw = lum;
      this.inside = inside;
      this.retone(settings);

      // Per-cell random values.
      const n = cols * rows;
      const rnd = mulberry32(seed);
      this.seed = new Uint32Array(n);
      this.phase = new Float32Array(n);
      this.baseGlyph = new Int8Array(n);
      for (let i = 0; i < n; i++) {
        this.seed[i] = (rnd() * 4294967296) >>> 0;
        this.phase[i] = rnd();
        const j = rnd();
        this.baseGlyph[i] = j < 0.14 ? -1 : j > 0.86 ? 1 : 0;
      }
      this.computeReveal(seed);

      // Coarse brightness-noise grid (one sample every 6 cells).
      this.noiseW = Math.ceil(cols / 6) + 2;
      this.noiseH = Math.ceil(rows / 6) + 2;
      this.noise = new Float32Array(this.noiseW * this.noiseH);
    },

    retone(settings) {
      const { target, soft } = Sampler.tone(this.raw, this.inside, this.cols, this.rows, settings);
      this.target = target;
      this.soft = soft;
    },

    /**
     * Reveal time of each cell (fraction of the reveal duration).
     * A wavy, organic top-to-bottom front (eased so the upper part forms
     * first) plus jitter; dark cells lag slightly so structure appears
     * before fill.
     */
    computeReveal(seed) {
      const { cols, rows, rect, ch, gy, inside, target } = this;
      const n = cols * rows;
      this.revealAt = new Float32Array(n);
      const top = rect.y, height = rect.h;
      for (let r = 0; r < rows; r++) {
        const y = gy + (r + 0.5) * ch;
        const yf = clamp01((y - top) / height);
        // ease-in-out over the sweep: upper part (1-3 s) then the rest (3-5 s)
        const sweep = T_SCATTER_END + (T_SWEEP_END - T_SCATTER_END - CELL_FADE * 0.5) * (0.5 - 0.5 * Math.cos(Math.PI * Math.pow(yf, 0.92)));
        for (let c = 0; c < cols; c++) {
          const i = r * cols + c;
          const wave = (noise3(c * 0.045, r * 0.02, 0.5, seed) - 0.5) * 0.09;
          const jitter = (hash2(i, seed) - 0.5) * 0.05;
          // Bright cells resolve first, dark tones fill in afterwards.
          const t = inside[i] ? target[i] : 0;
          const darkLag = (1 - t) * (1 - t) * 0.16;
          // "Dust": a heavy-tailed share of cells appears well ahead of the
          // front, so sparse characters trail below the forming portrait.
          const h = hash2(i, seed ^ 0x5bd1e995);
          const dust = h < 0.35 ? Math.pow(h / 0.35, 2.5) * 0.3 : 0;
          this.revealAt[i] = Math.max(T_SCATTER_END * 0.85, Math.min(0.86, sweep + wave + jitter + darkLag - dust));
        }
      }
    },
  };

  /* ======================================================================
     6. RENDERER
     ====================================================================== */
  const canvas = document.getElementById('ascii');
  const ctx = canvas.getContext('2d', { alpha: false });
  const glowCanvas = document.createElement('canvas');
  const glowCtx = glowCanvas.getContext('2d');
  const frameCanvas = document.createElement('canvas');   // un-transformed ASCII frame
  const frameCtx = frameCanvas.getContext('2d');

  // Grey -> opaque RGBA lookup (little-endian ABGR).
  const PALETTE = new Uint32Array(256);
  for (let v = 0; v < 256; v++) PALETTE[v] = (0xff000000 | (v << 16) | (v << 8) | v) >>> 0;

  const Renderer = {
    gray: null, image: null, out32: null, BW: 0, BH: 0, pad: 0, W: 0, H: 0,

    /** Allocate the padded 8-bit frame buffer (padding avoids per-glyph clipping). */
    ensureBuffers(W, H, tw, th) {
      const pad = Math.max(tw, th) + 4;
      if (this.W === W && this.H === H && this.pad >= pad) return;
      this.W = W; this.H = H; this.pad = pad;
      this.BW = W + pad * 2; this.BH = H + pad * 2;
      this.gray = new Uint8Array(this.BW * this.BH);
      this.image = new ImageData(W, H);
      this.out32 = new Uint32Array(this.image.data.buffer);
      frameCanvas.width = W; frameCanvas.height = H;
    },

    /**
     * Draw one frame.
     *  revealT: seconds since the reveal started
     *  liveT:   living-animation clock (already scaled by speed)
     */
    draw(revealT, liveT, settings, seed) {
      const C = Cells;
      const { cols, rows, cw, ch, gx, gy, target, soft, inside, revealAt, phase, baseGlyph } = C;
      const W = canvas.width, H = canvas.height;
      const bytes = Glyphs.bytes, tw = Glyphs.tileW, th = Glyphs.tileH, tile = tw * th;
      const lut = Glyphs.lut, nGlyph = Glyphs.chars.length;
      const L1 = GLYPH_LEVELS - 1;
      const variation = settings.variation;

      const u = revealT / settings.revealDuration;      // normalised timeline
      const alive = smooth((u - 0.8) / 0.4);              // 0 during build, 1 when living
      const detailMix = 0.3 + 0.7 * smooth((u - T_SWEEP_END) / (1 - T_SWEEP_END));
      const scramTick = Math.floor(revealT * 14);         // decode flicker rate
      const sparkTick = Math.floor(revealT * 7);

      // ---- coarse brightness "breathing" field (living phase)
      const nW = C.noiseW, nH = C.noiseH, nz = liveT * 0.22;
      const breathAmp = alive * (0.06 + 0.14 * variation);
      for (let y = 0; y < nH; y++) {
        for (let x = 0; x < nW; x++) {
          C.noise[y * nW + x] = (noise3(x * 0.28, y * 0.28, nz, seed) - 0.5) * 2 * breathAmp;
        }
      }

      // ---- slow diagonal light sweep passing over the face every ~11 s
      const sweepPos = ((liveT / 11) % 1) * 1.8 - 0.4;     // -0.4 .. 1.4
      const sweepAmp = alive * (0.1 + 0.15 * variation);

      // ---- occasional "rescan" band re-decoding a few rows
      const scanCycle = 7.5;
      const scanPhase = (liveT % scanCycle) / scanCycle;
      const scanRow = scanPhase * (rows + 20) - 10;
      const scanOn = alive * variation > 0.02;

      // ---- variation clock
      const varRate = 0.9;                                 // glyph swaps window per second
      const swapProb = variation * 0.22 * alive;

      // ---- subtle camera float (sub-cell; never distorts the face)
      const floatAmp = alive;
      const ox = Math.sin(liveT * 0.23) * cw * 0.45 * floatAmp;
      const oy = Math.sin(liveT * 0.17 + 1.3) * ch * 0.3 * floatAmp;
      const zoomBreath = 1 + Math.sin(liveT * 0.11) * 0.006 * floatAmp;

      this.ensureBuffers(W, H, tw, th);
      const gray = this.gray, BW = this.BW, pad = this.pad;
      gray.fill(0);

      const offX = gx + cw / 2 - tw / 2 + pad;
      const offY = gy + ch / 2 - th / 2 + pad;
      const rowSkip = BW - tw;
      const scrambleLo = Math.floor(nGlyph * 0.35);
      const scrambleSpan = nGlyph - scrambleLo;
      const invRows = 1 / rows;

      for (let r = 0; r < rows; r++) {
        const ny = r / 6;
        const nyi = ny | 0, nyf = ny - nyi;
        const dyScan = Math.abs(r - scanRow);
        const scanW = scanOn && dyScan < 2.5 ? (1 - dyScan / 2.5) * variation : 0;
        const py = Math.round(offY + r * ch);
        if (py < 0 || py + th > this.BH) continue;
        for (let c = 0; c < cols; c++) {
          const i = r * cols + c;
          const ra = revealAt[i];
          let glyph = 0, level = 0;

          if (u < ra) {
            // ---------- not yet revealed: darkness + sparse sparks
            if (!inside[i]) continue;
            const ahead = ra - u;                       // time until this cell decodes
            let prob = 0;
            if (u < T_SCATTER_END) prob = 0.0035;      // initial scattered characters
            if (ahead < 0.07 && target[i] > BLANK) prob = Math.max(prob, (1 - ahead / 0.07) * 0.22);
            if (prob === 0) continue;
            const h = hash2(i, sparkTick);
            if (h >= prob) continue;
            glyph = scrambleLo + ((hash2(i, sparkTick + 7919) * scrambleSpan) | 0);
            level = 0.18 + 0.35 * (h / prob) * (ahead < 0.07 ? 1 - ahead / 0.07 : 0.5);
          } else {
            // ---------- revealed (or decoding)
            if (!inside[i]) continue;
            const v = soft[i] + (target[i] - soft[i]) * detailMix;
            let lum = v;

            // living brightness: breathing noise + light sweep
            if (alive > 0) {
              const nx = c / 6, nxi = nx | 0, nxf = nx - nxi;
              const k = nyi * nW + nxi;
              const a = C.noise[k] + (C.noise[k + 1] - C.noise[k]) * nxf;
              const b = C.noise[k + nW] + (C.noise[k + nW + 1] - C.noise[k + nW]) * nxf;
              const band = (c / cols) * 0.45 + r * invRows - sweepPos;
              lum *= 1 + a + (b - a) * nyf + sweepAmp * Math.exp(-band * band * 60);
            }
            lum = clamp01(lum);
            glyph = lut[(lum * 1023) | 0];
            if (glyph === 0) {
              // dark area: very rare dim dust keeps the black alive
              if (alive > 0 && hash2(i, sparkTick) < 0.0012 * variation && v > 0.015) { glyph = 1 + (hash2(i, 3) * 3 | 0); level = 0.12; }
              else continue;
            } else {
              glyph += baseGlyph[i];
              if (glyph < 1) glyph = 1; else if (glyph >= nGlyph) glyph = nGlyph - 1;
              level = lum;
            }

            const p = (u - ra) / CELL_FADE;              // 0..1 while decoding
            if (p < 1) {
              // decode: scrambled glyph that settles, bright leading edge
              if (hash2(i, scramTick) > p * p) glyph = scrambleLo + ((hash2(i, scramTick + 31) * scrambleSpan) | 0);
              level = level * smooth(p * 1.4) + (1 - p) * 0.55 * (target[i] > BLANK ? 1 : 0.3);
            } else if (alive > 0) {
              // living: occasional swap to a neighbouring-density glyph
              const tick = Math.floor(liveT * varRate + phase[i] * 17);
              const hv = hash2(i, tick);
              if (hv < swapProb || hash2(i + 1, tick) < scanW * 0.8) {
                const step = 1 + ((hv * 997 | 0) % (1 + Math.round(variation * 2)));
                glyph += hash2(i, tick + 13) < 0.5 ? -step : step;
                if (glyph < 1) glyph = 1; else if (glyph >= nGlyph) glyph = nGlyph - 1;
              }
              if (scanW > 0) level += scanW * 0.35;
            }
          }

          let li = (level * L1 + 0.5) | 0;
          if (li <= 0) continue;
          if (li > L1) li = L1;
          // blit the glyph mask with a max() blend (overlapping tiles never darken)
          const px = Math.round(offX + c * cw);
          if (px < 0 || px + tw > BW) continue;
          let src = (glyph * GLYPH_LEVELS + li) * tile;
          let dst = py * BW + px;
          for (let y = 0; y < th; y++, dst += rowSkip) {
            for (let x = 0; x < tw; x++, dst++, src++) {
              const g = bytes[src];
              if (g > gray[dst]) gray[dst] = g;
            }
          }
        }
      }

      // ---- present: grey buffer -> RGBA -> frame canvas -> stage (with float)
      const out32 = this.out32;
      for (let y = 0, o = 0; y < H; y++) {
        let sIdx = (y + pad) * BW + pad;
        for (let x = 0; x < W; x++) out32[o++] = PALETTE[gray[sIdx++]];
      }
      frameCtx.putImageData(this.image, 0, 0);

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, W, H);
      ctx.imageSmoothingEnabled = true;
      ctx.setTransform(zoomBreath, 0, 0, zoomBreath, W / 2 * (1 - zoomBreath) + ox, H / 2 * (1 - zoomBreath) + oy);
      ctx.drawImage(frameCanvas, 0, 0);
      ctx.setTransform(1, 0, 0, 1, 0, 0);

      // ---- soft bloom: blurred, downscaled copy added on top
      if (settings.glow > 0.001) {
        const gw = Math.max(1, W >> 2), gh = Math.max(1, H >> 2);
        if (glowCanvas.width !== gw || glowCanvas.height !== gh) { glowCanvas.width = gw; glowCanvas.height = gh; }
        glowCtx.globalCompositeOperation = 'copy';
        glowCtx.filter = 'blur(3px)';
        glowCtx.drawImage(canvas, 0, 0, gw, gh);
        glowCtx.filter = 'none';
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = settings.glow * 0.8;
        ctx.drawImage(glowCanvas, 0, 0, W, H);
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
      }
    },
  };

  /* ======================================================================
     7. RECORDER - export the canvas as video
     ====================================================================== */
  const Recorder = {
    rec: null, chunks: [], stopAt: 0, mime: '',

    pickMime() {
      const list = [
        'video/mp4;codecs=avc1.640033',
        'video/mp4;codecs=avc1',
        'video/mp4',
        'video/webm;codecs=vp9',
        'video/webm;codecs=vp8',
        'video/webm',
      ];
      if (typeof MediaRecorder === 'undefined') return '';
      return list.find((m) => MediaRecorder.isTypeSupported(m)) || '';
    },

    get active() { return !!this.rec; },

    start(seconds, onDone) {
      this.mime = this.pickMime();
      if (!canvas.captureStream || !this.mime) { toast('Video recording is not supported in this browser'); return false; }
      const stream = canvas.captureStream(60);
      const bits = Math.round(canvas.width * canvas.height * 60 * 0.15); // ~18 Mbps @1080p
      this.rec = new MediaRecorder(stream, { mimeType: this.mime, videoBitsPerSecond: Math.min(40e6, Math.max(8e6, bits)) });
      this.chunks = [];
      this.rec.ondataavailable = (e) => { if (e.data && e.data.size) this.chunks.push(e.data); };
      this.rec.onstop = () => {
        const blob = new Blob(this.chunks, { type: this.mime.split(';')[0] });
        const ext = this.mime.includes('mp4') ? 'mp4' : 'webm';
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `ascii-portrait-${state.settings.frame}-${Date.now()}.${ext}`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
        this.rec = null;
        onDone && onDone(blob, ext);
      };
      this.rec.start(250);
      this.stopAt = performance.now() + seconds * 1000;
      return true;
    },

    stop() { if (this.rec && this.rec.state !== 'inactive') this.rec.stop(); },

    tick(now) {
      if (this.rec && now >= this.stopAt) this.stop();
      return this.rec ? Math.max(0, (this.stopAt - now) / 1000) : 0;
    },
  };

  /* ======================================================================
     8. UI + application state
     ====================================================================== */
  const params = new URLSearchParams(location.search);
  const state = {
    settings: { ...DEFAULTS },
    img: null,
    seed: parseInt(params.get('seed') || '20240607', 10) >>> 0,
    revealT: parseFloat(params.get('t') || '0') || 0,  // ?t=6 jumps into the timeline
    liveT: 0,
    paused: false,
    dirty: true,        // grid must be rebuilt
    retone: false,      // only tone mapping changed
    needsDraw: true,
    panX: 0, panY: 0,
    view: { W: 1, H: 1, pxRatio: 1 },
  };
  // Any setting can be preset from the URL, e.g. index.html?fontSize=8&variation=0.5
  for (const k of Object.keys(DEFAULTS)) {
    if (!params.has(k)) continue;
    const v = params.get(k);
    state.settings[k] = typeof DEFAULTS[k] === 'number' ? parseFloat(v) || DEFAULTS[k] : v;
  }

  const $ = (id) => document.getElementById(id);
  let toastTimer = 0;
  function toast(msg, ms = 2200) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), ms);
  }

  /** Size the canvas according to the frame mode. */
  function layout() {
    const vw = window.innerWidth, vh = window.innerHeight;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const f = state.settings.frame;
    let W, H, cssW, cssH;
    if (f === 'landscape' || f === 'vertical') {
      [W, H] = f === 'landscape' ? [1920, 1080] : [1080, 1920];
      const s = Math.min(vw / W, vh / H);
      cssW = W * s; cssH = H * s;
    } else {
      cssW = vw; cssH = vh;
      // Cap the backing store (~2560x1440) so 4K / HiDPI screens stay at 60 FPS.
      const scale = Math.min(dpr, Math.sqrt(3.7e6 / (vw * vh)));
      W = Math.round(vw * scale / 2) * 2; H = Math.round(vh * scale / 2) * 2; // even: H.264-friendly
    }
    if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
    canvas.style.width = cssW + 'px';
    canvas.style.height = cssH + 'px';
    // In the fixed 16:9 / 9:16 frames, character size is measured in output
    // pixels so exported video keeps full detail (e.g. ~200 columns at 1080 wide).
    const pxRatio = f === 'fit' ? W / cssW : 1;
    state.view = { W, H, pxRatio, panX: state.panX, panY: state.panY };
  }

  function rebuild() {
    if (!state.img) return;
    layout();
    Cells.build(state.img, state.settings, state.view, state.seed);
    state.dirty = false;
    state.retone = false;
    state.needsDraw = true;
  }

  let seekOnce = state.revealT;   // honour ?t= for the first image only
  function replay() {
    state.revealT = seekOnce;
    seekOnce = 0;
    state.liveT = 0;
    state.needsDraw = true;
  }

  function setImage(img) {
    state.img = img;
    state.panX = state.panY = 0;
    state.dirty = true;
    replay();
  }

  function loadImageURL(url, revoke) {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => { setImage(img); if (revoke) URL.revokeObjectURL(url); };
    img.onerror = () => toast('Could not read that image');
    img.src = url;
  }

  function loadFile(file) {
    if (!file || !/^image\//.test(file.type)) { toast('Please choose an image file'); return; }
    loadImageURL(URL.createObjectURL(file), true);
    toast(file.name);
  }

  // ---- sliders: bound generically through data-key
  const sliders = [...document.querySelectorAll('#panel input[type=range]')];
  const formatters = {
    brightness: (v) => (v > 0 ? '+' : '') + v.toFixed(2),
    detail: (v) => v.toFixed(2),
    variation: (v) => Math.round(v * 100) + '%',
    glow: (v) => Math.round(v * 100) + '%',
  };
  function showValue(el) {
    const key = el.dataset.key, v = parseFloat(el.value);
    const f = formatters[key];
    el.parentElement.querySelector('output').textContent = f ? f(v) : (Number.isInteger(v) ? v : v.toFixed(2)) + (el.dataset.fmt || '');
  }
  function syncUI() {
    for (const el of sliders) { el.value = state.settings[el.dataset.key]; showValue(el); }
    for (const b of document.querySelectorAll('#frame-mode button')) b.classList.toggle('active', b.dataset.frame === state.settings.frame);
    $('pause').textContent = state.paused ? 'Resume' : 'Pause';
  }
  // Settings that only need re-toning (no grid rebuild) vs. no rebuild at all.
  const TONE_KEYS = new Set(['brightness', 'contrast', 'detail']);
  const LIVE_KEYS = new Set(['speed', 'variation', 'revealDuration', 'glow']);
  for (const el of sliders) {
    el.addEventListener('input', () => {
      const key = el.dataset.key;
      state.settings[key] = parseFloat(el.value);
      showValue(el);
      if (TONE_KEYS.has(key)) state.retone = true;
      else if (!LIVE_KEYS.has(key)) state.dirty = true;
      state.needsDraw = true;
    });
  }

  function togglePause() {
    state.paused = !state.paused;
    syncUI();
    toast(state.paused ? 'Paused' : 'Playing', 900);
  }
  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen && document.documentElement.requestFullscreen().catch(() => {});
  }
  function togglePanel(force) {
    const hide = typeof force === 'boolean' ? force : !document.body.classList.contains('presentation');
    document.body.classList.toggle('presentation', hide);
    if (hide) toast('Press H to show controls', 1600);
  }
  function resetSettings() {
    const frame = state.settings.frame;
    state.settings = { ...DEFAULTS, frame };
    state.panX = state.panY = 0;
    state.dirty = true;
    syncUI();
    toast('Settings reset', 1000);
  }
  function setFrame(f) {
    state.settings.frame = f;
    state.dirty = true;
    syncUI();
  }

  $('file').addEventListener('change', (e) => loadFile(e.target.files[0]));
  $('replay').addEventListener('click', replay);
  $('pause').addEventListener('click', togglePause);
  $('fullscreen').addEventListener('click', toggleFullscreen);
  $('reset').addEventListener('click', resetSettings);
  $('hide').addEventListener('click', () => togglePanel(true));
  for (const b of document.querySelectorAll('#frame-mode button')) b.addEventListener('click', () => setFrame(b.dataset.frame));

  $('record').addEventListener('click', () => {
    const btn = $('record');
    if (Recorder.active) { Recorder.stop(); return; }
    const secs = parseInt($('rec-length').value, 10);
    if (state.paused) togglePause();
    replay();
    const ok = Recorder.start(secs, (blob, ext) => {
      btn.classList.remove('recording');
      btn.textContent = '● Record video';
      $('rec-info').textContent = `Saved ${ext.toUpperCase()} · ${(blob.size / 1048576).toFixed(1)} MB`;
    });
    if (ok) {
      btn.classList.add('recording');
      btn.textContent = '■ Stop recording';
      $('rec-info').textContent = `${canvas.width}×${canvas.height} · ${Recorder.mime.split(';')[0]}`;
    }
  });

  // ---- keyboard
  window.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' && e.target.type !== 'range') return;
    if (e.target.tagName === 'SELECT') return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    switch (e.code) {
      case 'Space': e.preventDefault(); togglePause(); break;
      case 'KeyR': replay(); break;
      case 'KeyF': toggleFullscreen(); break;
      case 'KeyH': togglePanel(); break;
      default: return;
    }
  });

  // ---- drag & drop
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dragover'); });
  window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragover'); } });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('dragover');
    loadFile(e.dataTransfer.files[0]);
  });

  // ---- wheel zoom + drag pan on the stage
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const z = Math.min(3, Math.max(0.5, state.settings.zoom * Math.exp(-e.deltaY * 0.0012)));
    state.settings.zoom = Math.round(z * 100) / 100;
    state.dirty = true;
    syncUI();
  }, { passive: false });
  let drag = null;
  canvas.addEventListener('pointerdown', (e) => {
    drag = { x: e.clientX, y: e.clientY, px: state.panX, py: state.panY };
    canvas.setPointerCapture(e.pointerId);
    canvas.classList.add('dragging');
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drag || !Cells.rect) return;
    const k = state.view.pxRatio;
    state.panX = drag.px + ((e.clientX - drag.x) * k) / Cells.rect.w;
    state.panY = drag.py + ((e.clientY - drag.y) * k) / Cells.rect.h;
    state.dirty = true;
  });
  const endDrag = () => { drag = null; canvas.classList.remove('dragging'); };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('dblclick', () => { state.panX = state.panY = 0; state.dirty = true; });

  // ---- idle cursor hiding in presentation mode
  let idleTimer = 0;
  window.addEventListener('pointermove', () => {
    document.body.classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => document.body.classList.add('idle'), 1800);
  });

  window.addEventListener('resize', () => { state.dirty = true; });
  document.addEventListener('fullscreenchange', () => { state.dirty = true; });

  /* ======================================================================
     9. MAIN LOOP
     ====================================================================== */
  const stats = { fps: 0, frameMs: 0, cells: 0 };
  let last = performance.now();
  let fpsAcc = 0, fpsN = 0;

  function loop(now) {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    if (!state.paused) {
      state.revealT += dt;
      state.liveT += dt * state.settings.speed;
      state.needsDraw = true;
    }
    if (state.dirty) rebuild();
    else if (state.retone) { Cells.retone(state.settings); state.retone = false; state.needsDraw = true; }

    if (state.img && state.needsDraw) {
      const t0 = performance.now();
      Renderer.draw(state.revealT, state.liveT, state.settings, state.seed);
      stats.frameMs = stats.frameMs * 0.9 + (performance.now() - t0) * 0.1;
      state.needsDraw = false;
    }

    if (Recorder.active) {
      const left = Recorder.tick(now);
      $('rec-info').textContent = `Recording… ${left.toFixed(1)} s left`;
    }

    fpsAcc += dt; fpsN++;
    if (fpsAcc >= 0.5) { stats.fps = fpsN / fpsAcc; fpsAcc = 0; fpsN = 0; }
    stats.cells = Cells.cols * Cells.rows;
    requestAnimationFrame(loop);
  }

  // Small debugging / automation hook.
  window.asciiPortrait = { state, stats, replay, rebuild, loadImageURL, Glyphs, Cells, Recorder };

  // ---- boot
  Glyphs.analyse();
  syncUI();
  if (params.get('panel') === '0') togglePanel(true);
  // Over http (e.g. VS Code Live Server) read assets/portrait.jpg directly, so
  // replacing that file shows up on refresh. From file:// browsers forbid
  // reading its pixels, so the embedded copy (assets/default-portrait.js,
  // refreshed by start.bat / tools/set_portrait.py) is used instead.
  const useEmbedded = () => {
    if (window.DEFAULT_PORTRAIT) loadImageURL(window.DEFAULT_PORTRAIT, false);
    else toast('Upload a photograph to begin', 4000);
  };
  if (/^https?:$/.test(location.protocol)) {
    const img = new Image();
    img.onload = () => setImage(img);
    img.onerror = useEmbedded;
    img.src = 'assets/portrait.jpg?v=' + Date.now();
  } else {
    useEmbedded();
  }
  requestAnimationFrame(loop);
})();
