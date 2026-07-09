# cursor-recorder

Records polished, repeatable screen captures of a web page with a **real,
smooth macOS cursor** — it moves the actual system pointer and posts real
clicks, so cursor shapes (hand over buttons, grab while dragging) and app
state are genuine, then auto-crops the recording to the element you choose.

- **JS API** (`src/index.mjs`) — launches your system Chrome (GPU-accelerated)
  via Playwright, reads DOM-exact target coordinates + the crop box, and hands
  a timeline spec to the engine.
- **Engine** (`engine/cursor-quartz.py`) — posts Quartz mouse events at 120fps,
  records the full screen with `screencapture`, and crops with `ffmpeg`
  (scaling the crop into the recording's real pixel space, measured via
  `ffprobe`).

macOS only.

## Install (into a project)

This package isn't published; consume it with a `file:` dependency from a
sibling checkout — edits here are live in every consuming project immediately:

```sh
npm i -D "cursor-recorder@file:../cursor-recorder"
```

Also run `npm install` once **in this repo** so `playwright-core` resolves
from the package's own `node_modules` (Node follows the symlink's real path).

## One-time machine setup

1. **System tools** (Homebrew):

   ```sh
   brew install ffmpeg
   ```

2. **Python 3** on your PATH. The Quartz venv bootstraps itself on first run
   at `~/Library/Caches/cursor-recorder/venv` and is shared by all projects.

3. **macOS permissions** — grant both to the terminal app you run this from
   (System Settings → Privacy & Security):
   - **Accessibility** — to post mouse events (move/click).
   - **Screen Recording** — for `screencapture`.

   After adding the app, toggle it off/on and fully restart the terminal so the
   grant takes effect. If the cursor doesn't move, Accessibility isn't active;
   if the recording is black, Screen Recording isn't active.

## Usage

Write a small demo script in your project:

```js
import { record, byText, firstReachable } from 'cursor-recorder';

const url = await firstReachable([4321, 4322].map((p) => `http://localhost:${p}/my-page`));
if (!url) throw new Error('Dev server not running');

await record({
  url,
  name: 'nav-demo',                 // → recordings/<YYMMDD-HHMMSS>-nav-demo.mp4
  outputDir: 'recordings',
  crop: '#shot-frame',              // element the final video is cropped to
  ready: (page) => page.waitForSelector('aside nav'),
  targets: byText('aside nav a, aside nav button', {
    xFrac: 0.8,                     // land 80% of the way across each row
    reveal: 'aside nav button',     // toggles to open when a label is hidden
  }),
  start: 'Dashboard',
  ease: 'cubic',
  beats: [
    { type: 'move', to: 'Claims', dur: 0.8 },
    { type: 'click', hold: 0.2 },
    { type: 'pause', dur: 0.5 },
    { type: 'drag', to: 'Messaging', dur: 0.7 },
  ],
});
```

Then, with your dev server running (a production build previews smoothest):

```sh
# Run the demo — keep your hands off the mouse once it starts:
node scripts/nav-demo.mjs

# Leave the browser open afterward to poke at it with your own mouse:
node scripts/nav-demo.mjs --keep-open

# Iterate on the cursor motion without recording (no screencapture / crop):
node scripts/nav-demo.mjs --no-record

# Watch the motion replay on a loop while you tweak the beats (Esc to stop):
node scripts/nav-demo.mjs --loop
```

Flags combine, e.g. `--no-record --keep-open`. `--loop` is a preview, so it
always runs as a dry run (never records).

**Stopping:** press **Esc** anytime — a background listener stops the run
without you having to chase the moving cursor back to the terminal (Ctrl-C
still works). Esc aborts a recording too. The listener needs the same
Accessibility grant the cursor already uses; without it, fall back to Ctrl-C.

## API

### `record(options) → Promise<string | null>`

Resolves to the output `.mp4` path, or `null` for dry runs.

| Option | Default | What it does |
| --- | --- | --- |
| `url` | *required* | Page to open (server must already be running) |
| `beats` | *required* | The timeline — see below |
| `targets` | *required* | Label → screen-point resolver, e.g. `byText(...)` |
| `crop` | `'main'` | Selector for the frame the video is cropped to |
| `start` | first beat with `to` | Label the cursor starts on |
| `name` / `outputDir` | `'demo'` / `'recordings'` | Output: `<outputDir>/<stamp>-<name>.mp4` |
| `init(page)` | — | Before navigation (e.g. `addInitScript` to seed localStorage) |
| `ready(page)` | — | After navigation (e.g. `waitForSelector`) |
| `settle` | `3500` | ms to let fonts/bundles/WebGL warm up after `ready` |
| `ease` | `'quad'` | Default glide easing (per-beat `ease` overrides) |
| `fps` | `120` | Cursor animation rate |
| `warmup` / `leadIn` / `tail` / `loopPause` | `2.5` / `0.8` / `1.0` / `0` | Pacing around the beats, seconds |
| `executablePath` | system Chrome | Chrome binary override |

**Beats** — each step is one of:

```js
{ type: 'move',  to: '<label>', dur: 0.8, ease: 'cubic' }  // glide to a target
{ type: 'click', hold: 0.2 }                               // click where it is
{ type: 'pause', dur: 0.5 }                                // hold still
{ type: 'drag',  to: '<label>', dur: 0.7 }                 // press-move-release
```

A label that doesn't resolve fails fast with a clear message.

**Easings:** `linear`, `sine`, `quad`, `cubic`, `quart`, `quint` (snappier
middle), `out-quad`/`out-cubic` (quick start, soft landing),
`in-quad`/`in-cubic` (slow start, fast arrival).

### `byText(selector, { xFrac, reveal, revealTimeout })`

Built-in target resolver: matches elements by exact visible text among
`selector` matches. `xFrac` (default `0.5`) sets where along the element's
width the cursor lands. `reveal` names toggle elements to click open when a
label isn't visible up front (submenu children); each is opened, measured once
its position stops moving, and closed again so recording starts clean.

Or write your own resolver: `async (page, labels, { vx, vy }) =>
({ targets: { [label]: { x, y } }, missing: [] })` — coordinates in logical
screen points from the main display's top-left (`vx`/`vy` are the page
viewport's screen offset).

### `firstReachable(urls) → Promise<string | null>`

Returns the first URL that responds OK — handy for dev servers that hop ports.

## Notes & gotchas

- **Single main display assumed.** `screencapture` records the main display and
  coordinates are global from its top-left. Multi-monitor setups may need the
  window forced onto the main display.
- **GPU acceleration matters.** Playwright's bundled Chromium falls back to
  software rendering (sluggish whole-UI stutter); `record()` uses your system
  Chrome plus GPU flags. Verify with `chrome://gpu` → "Hardware accelerated".
- The captured `.mp4` has a little padding at each end; trim if you want it
  tight.
