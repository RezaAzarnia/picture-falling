# ASCII Portrait

A cinematic, living ASCII portrait for the browser. A photograph is rebuilt from
thousands of real text characters (`@ & 0 % 8 # X o x ? * + = ~ : . …`), white and grey on pure
black. It reveals itself from top to bottom, then keeps breathing with subtle
character and brightness changes.

Plain HTML, CSS and JavaScript with the Canvas API and `requestAnimationFrame`. No
dependencies, no server, works offline.

## Run it

Double-click **`start.bat`** (it uses the newest photo in `assets/`), or **`index.html`**, or open **`ascii-portrait-standalone.html`** (the same app in a
single file). Then drop a photo on the window or click **Upload photograph**.

The built-in demo portrait is an original, procedurally rendered bust. It is embedded as a
data URL in `assets/default-portrait.js`, so the app works straight from `file://`.

## Timeline (default reveal duration: 7 s)

| Time   | What happens |
|--------|--------------|
| 0–1 s  | Black screen with a few scattered characters |
| 1–5 s  | (in detail below) highlights resolve first; sparse "dust" characters trail below the front |
| 1–3 s  | Characters decode into the upper part of the portrait |
| 3–5 s  | The reveal front sweeps down: an uneven edge, scrambled glyphs that settle, a bright leading edge |
| 5–7 s  | Fine detail sharpens in and darker tones fill in |
| 7 s +  | Living portrait: glyph swaps between neighbouring densities, slow brightness breathing, an occasional light sweep and re-scan band, a sub-cell camera float |

All the phases scale with **Reveal duration**. Movement never displaces individual characters,
so the face never distorts.

## Controls

| Control | Effect |
|---|---|
| Character size | Glyph size (CSS px in *Window* frame; output px in 16:9 / 9:16) |
| Character density | Cell packing relative to glyph size. Higher means more cells and more detail |
| Brightness / Contrast | Tone controls, applied after automatic levels |
| Detail sharpening | Local-contrast enhancement that keeps eyes, lips and hair readable |
| Animation speed | Speed of the living animation (0 freezes it, the reveal still plays) |
| Character variation | How often glyphs change, plus breathing and sweep strength |
| Reveal duration | Length of the build-up (2–20 s) |
| Glow | Soft bloom around bright characters |
| Zoom | Also: mouse wheel. Drag to pan, double-click to re-centre |
| Frame | **Window** (fills the screen), **16:9** (1920×1080), **9:16** (1080×1920) |
| Replay · Pause · Full screen · Reset settings | |
| Record video | Replays from the start and records N seconds of the canvas |

**Keyboard:** `Space` pause/resume · `R` replay · `F` full screen · `H` hide/show controls
(presentation mode: only the portrait on black; the cursor hides when idle).

## Video export

**Record video** uses `MediaRecorder` on the canvas stream at 60 fps and a high bitrate. It
picks the best format the browser supports: **MP4 (H.264)** in current Chrome, Edge and Safari,
otherwise **WebM (VP9/VP8)**. The file downloads automatically when the recording ends.
Choose **16:9** or **9:16** first to get a full-HD landscape or vertical (Reels/Shorts/TikTok)
video. The panel is never part of the recording.

## URL presets

Any setting can be passed in the URL, which is handy for bookmarks:

```
index.html?fontSize=7&variation=0.5&revealDuration=9&frame=vertical&panel=0&seed=42
```

`panel=0` starts in presentation mode, `seed` changes the random pattern (the same seed
always gives the same animation), and `t=6` starts 6 s into the timeline.

## How it works (`script.js`)

1. **Glyphs**: each candidate character is rendered and its ink is measured. The set is sorted
   by real visual density, and a 1024-step luminance-to-glyph lookup table is built. Every glyph
   is pre-rendered at 32 brightness levels as 8-bit masks.
2. **Sampler**: the photo is drawn onto a supersampled grid (up to 4×4 samples per cell), and
   each cell's Rec.709 luminance is averaged. Then: automatic levels (0.5–99.8 percentiles),
   two-radius local-contrast sharpening, contrast and brightness, gamma, and a highlight
   shoulder. A blurred copy drives the "details sharpen in" phase.
3. **Timeline**: each cell gets a reveal time from an eased top-to-bottom sweep, plus noise,
   jitter, and a small lag for dark cells.
4. **Renderer**: each frame computes the glyph and brightness of every cell, using a seeded,
   stateless hash, so there is no per-frame randomness drift. Glyph masks are blitted straight
   into a byte buffer (max blend), and the buffer is pushed with one `putImageData`. The camera
   float is applied with one transformed `drawImage`, and the glow with one blurred, quarter-size
   pass. This keeps 40,000+ characters at 60 FPS even without GPU acceleration.
5. **Recorder**, **UI** and **main loop**, each in its own section.

The original photo is never shown. Only characters are drawn.

## Files

```
index.html                     app markup
style.css                      styles (black stage, minimal hideable panel)
script.js                      engine + UI (documented, modular sections)
assets/default-portrait.js     built-in demo portrait (data URL)
assets/portrait.jpg            same demo portrait as a normal image
ascii-portrait-standalone.html everything in one file
tools/build-standalone.mjs     regenerates the standalone file (node tools/build-standalone.mjs)
tools/make_default_portrait.py regenerates the demo portrait (Python + numpy + Pillow)
tools/set_portrait.py          embeds a photo as the default (used by start.bat)
start.bat                      embed newest photo in assets/ + open the app
```

## Changing the default photo

1. Put your photo in `assets/` (any name; the **newest** image there is used).
2. Double-click **`start.bat`**. It embeds the photo and opens the app.

Why this step is needed: browsers block reading pixels from an image opened from `file://`,
so the photo is embedded as a data URL in `assets/default-portrait.js`. `start.bat` runs
`python tools/set_portrait.py`, which does this and also rebuilds the standalone file.

If you serve the folder over http (for example with VS Code **Live Server**), the app reads
`assets/portrait.jpg` directly, so replacing that file and refreshing is enough.

Upload and drag & drop always work too, for the current session.

**Tips for the best results:** use a well-lit portrait with the face filling the frame and a
dark or plain background. If the background is bright, lower **Brightness** or raise
**Contrast** so it falls to black.
