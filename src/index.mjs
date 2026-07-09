// Scripted real-cursor demo recorder (macOS).
//
// record() launches a hardware-accelerated headful Chrome at a fixed window
// position (Playwright), opens your page, reads EXACT coordinates straight
// from the DOM — named targets for the beats plus a crop box — and hands a
// timeline spec to the Quartz engine (engine/cursor-quartz.py), which records
// the screen, animates the real cursor through the beats, and crops the
// result to the target frame.
//
// Prereqs (one time):
//   * ffmpeg on PATH:  brew install ffmpeg
//   * python3 on PATH (the Quartz venv bootstraps itself on first run)
//   * macOS permissions for your terminal app:
//       Accessibility      (post mouse events)
//       Screen Recording   (screencapture)
//
// CLI flags recognized by record() (pass through from your demo script):
//   --no-record   run the cursor motion only, no screencapture / crop
//   --loop        replay the motion until Esc — always a dry run
//   --keep-open   leave the browser open afterward to poke at it
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureVenv } from './venv.mjs';

const ENGINE = resolve(dirname(fileURLToPath(import.meta.url)), '../engine/cursor-quartz.py');

// Local-time stamp like 260604-081751 (YYMMDD-HHMMSS), so each recording lands
// at a unique, sortable filename instead of overwriting the last one.
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getFullYear() % 100)}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// Probe a list of URLs and return the first that responds OK — handy when a
// dev server may be on any of several ports.
export async function firstReachable(urls) {
  for (const url of urls) {
    try {
      const r = await fetch(url);
      if (r.ok) return url;
    } catch {}
  }
  return null;
}

// Launch a hardware-accelerated browser. Playwright's bundled Chromium tends
// to fall back to software rendering on its throwaway profile, which makes
// the whole UI stutter; prefer the system Chrome and force GPU flags so
// rendering is accelerated. Verify with chrome://gpu → "Hardware accelerated".
async function launchBrowser(executablePath) {
  const common = {
    headless: false,
    ignoreDefaultArgs: ['--enable-automation'],
    args: [
      '--use-angle=metal',
      '--ignore-gpu-blocklist',
      '--enable-gpu-rasterization',
      '--enable-zero-copy',
    ],
  };
  if (executablePath) return chromium.launch({ ...common, executablePath });
  try {
    return await chromium.launch({ ...common, channel: 'chrome' });
  } catch (e) {
    throw new Error(
      `Couldn't launch system Chrome (${e.message}). Install Google Chrome, ` +
        'or pass executablePath to record().',
    );
  }
}

// In-page measurement of one target, in logical screen points. Runs inside the
// browser via page.evaluate, so it must stay self-contained. Returns null if
// no element matching `selector` has exactly `label` as its text, or it isn't
// currently visible (e.g. a submenu child while collapsed).
function measureByText({ selector, label, xFrac, vx, vy }) {
  const el = [...document.querySelectorAll(selector)].find(
    (e) => e.textContent.trim() === label,
  );
  if (!el) return null;
  const visible = el.checkVisibility
    ? el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    : el.getClientRects().length > 0;
  if (!visible) return null;
  const r = el.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return null;
  return { x: vx + r.left + r.width * xFrac, y: vy + r.top + r.height / 2 };
}

// Target resolver: find beat targets by their visible text among elements
// matching `selector`. The cursor lands `xFrac` of the way across each
// element's width (0.5 = center), at its vertical center.
//
// `reveal` names toggle elements (e.g. submenu buttons) to click when a label
// isn't visible up front: each is opened, searched, and closed again so the
// recording starts from a clean state. Open/close waits for the target's
// position to stop moving rather than guessing animation durations.
export function byText(selector, { xFrac = 0.5, reveal, revealTimeout = 1500 } = {}) {
  return async (page, labels, { vx, vy }) => {
    const measure = (label) =>
      page.evaluate(measureByText, { selector, label, xFrac, vx, vy });

    // Measure during an animation: poll until two consecutive reads agree.
    const settled = async (label) => {
      const deadline = Date.now() + revealTimeout;
      let prev = null;
      while (Date.now() < deadline) {
        const pos = await measure(label);
        if (pos && prev && pos.x === prev.x && pos.y === prev.y) return pos;
        prev = pos;
        await page.waitForTimeout(80);
      }
      return null;
    };
    const hidden = async (label) => {
      const deadline = Date.now() + revealTimeout;
      while (Date.now() < deadline) {
        if (!(await measure(label))) return;
        await page.waitForTimeout(80);
      }
    };

    // Quick pass for everything already visible (the page is settled here).
    const targets = {};
    const remaining = [];
    for (const label of labels) {
      const pos = await measure(label);
      if (pos) targets[label] = pos;
      else remaining.push(label);
    }

    // Reveal hidden ones: open each toggle in turn, measure, close again.
    if (remaining.length && reveal) {
      for (const toggle of await page.$$(reveal)) {
        if (!remaining.length) break;
        await toggle.click();
        const found = [];
        for (const label of [...remaining]) {
          const pos = await settled(label);
          if (pos) {
            targets[label] = pos;
            found.push(label);
            remaining.splice(remaining.indexOf(label), 1);
          }
        }
        await toggle.click();
        for (const label of found) await hidden(label); // fully closed before recording
      }
    }

    return { targets, missing: remaining };
  };
}

// Window offset, crop box and screen size in logical screen points (top-left
// origin of the main display). The engine scales the crop into the recording's
// real pixel space after measuring the file — so we never guess the capture
// resolution (unreliable on scaled Retina modes).
async function measureBase(page, cropSelector) {
  const base = await page.evaluate((sel) => {
    const frame = document.querySelector(sel);
    if (!frame) return null;
    const vx = window.screenX;
    const vy = window.screenY + (window.outerHeight - window.innerHeight);
    const fr = frame.getBoundingClientRect();
    return {
      vx,
      vy,
      crop: { x: vx + fr.left, y: vy + fr.top, w: fr.width, h: fr.height },
      screen: { w: screen.width, h: screen.height },
    };
  }, cropSelector);
  if (!base) throw new Error(`crop selector matched nothing: '${cropSelector}'`);
  return base;
}

// Record a scripted cursor demo of a page. Resolves to the output .mp4 path,
// or null for dry runs (--no-record / --loop).
//
// Required:
//   url        page to open (your dev server must already be running)
//   beats      timeline: { type: 'move'|'drag', to: '<label>', dur, ease? }
//              | { type: 'click', hold } | { type: 'pause', dur }
//   targets    resolver mapping beat labels → screen points, e.g. byText(...)
//              — or your own async (page, labels, { vx, vy }) => { targets, missing }
//
// Optional:
//   crop            selector for the frame to crop to        (default 'main')
//   start           label the cursor starts on               (default: first beat with `to`)
//   name/outputDir  output lands at <outputDir>/<stamp>-<name>.mp4
//   init(page)      runs before navigation (addInitScript, etc.)
//   ready(page)     runs after navigation (waitForSelector, etc.)
//   settle          ms to let fonts/bundles/WebGL warm up after ready (default 3500)
//   ease            default glide easing: linear, sine, quad, cubic, quart,
//                   quint, out-quad, out-cubic, in-quad, in-cubic (default 'quad')
//   fps             cursor animation rate (default 120)
//   warmup/leadIn/tail/loopPause   pacing around the beats, seconds
//   executablePath  Chrome binary override (default: system Chrome)
//   argv            CLI args to scan for --no-record/--loop/--keep-open
export async function record({
  url,
  beats,
  targets,
  crop = 'main',
  start,
  name = 'demo',
  outputDir = 'recordings',
  init,
  ready,
  settle = 3500,
  ease = 'quad',
  fps = 120,
  warmup = 2.5,
  leadIn = 0.8,
  tail = 1.0,
  loopPause = 0,
  executablePath,
  argv = process.argv.slice(2),
} = {}) {
  if (!url) throw new Error('record: url is required');
  if (!beats?.length) throw new Error('record: beats is required');
  if (typeof targets !== 'function') {
    throw new Error('record: targets must be a resolver function, e.g. byText(...)');
  }
  const startLabel = start ?? beats.find((b) => b.to)?.to;
  if (!startLabel) throw new Error('record: pass start, or at least one beat with a `to` label');

  const loop = argv.includes('--loop'); // preview: always a dry run
  const doRecord = !loop && !argv.includes('--no-record');
  const output = resolve(outputDir, `${stamp()}-${name}.mp4`);

  // Bootstrap the Quartz venv before opening a browser, so first-run setup
  // noise doesn't happen with a demo page mid-warmup.
  const python = ensureVenv();

  const browser = await launchBrowser(executablePath);
  try {
    const page = await browser.newPage({ viewport: null });
    if (init) await init(page);

    // Fit the window to the actual screen so it's fully visible (off-screen
    // pixels can't be recorded) and its position is stable for the coord math.
    const scr = await page.evaluate(() => ({
      w: screen.availWidth,
      h: screen.availHeight,
      l: screen.availLeft || 0,
      t: screen.availTop || 0,
    }));
    const cdp = await page.context().newCDPSession(page);
    const { windowId } = await cdp.send('Browser.getWindowForTarget');
    await cdp.send('Browser.setWindowBounds', {
      windowId,
      bounds: { left: scr.l, top: scr.t, width: scr.w, height: scr.h },
    });

    await page.goto(url, { waitUntil: 'load' });
    if (ready) await ready(page);
    // Let the bundle, first paint, fonts and any WebGL fully warm up before we
    // record — cold-start jank is what makes the UI look stuttery.
    await page.waitForTimeout(settle);

    const labels = [...new Set([startLabel, ...beats.filter((b) => b.to).map((b) => b.to)])];
    const base = await measureBase(page, crop);
    const resolvedTargets = await targets(page, labels, { vx: base.vx, vy: base.vy });
    if (resolvedTargets.missing?.length) {
      throw new Error(
        `Could not locate targets: ${resolvedTargets.missing.join(', ')}. ` +
          'Check the labels in your beats match the page text exactly.',
      );
    }

    const at = (label) => {
      const p = resolvedTargets.targets[label];
      if (!p) throw new Error(`Beat references unknown target: '${label}'`);
      return p;
    };
    // Resolve each beat's label to coordinates; carry the label through for logs.
    const resolved = beats.map((b) =>
      b.to ? { ...b, to: at(b.to), label: b.label ?? b.to } : b,
    );

    const spec = {
      output,
      crop: base.crop,
      screen: base.screen,
      record: doRecord,
      loop,
      loop_pause: loopPause,
      ease,
      fps,
      warmup,
      lead_in: leadIn,
      tail,
      start: at(startLabel),
      beats: resolved,
    };

    if (doRecord) mkdirSync(dirname(output), { recursive: true });
    const tmp = mkdtempSync(join(tmpdir(), 'cursor-recorder-'));
    const specPath = join(tmp, 'spec.json');
    writeFileSync(specPath, JSON.stringify(spec, null, 2));

    try {
      console.log('Handing off to the Quartz mover — keep your hands off the mouse!');
      if (loop) console.log('Looping — press Esc (or Ctrl-C) when you want to stop.');
      const py = spawn(python, [ENGINE, specPath], { stdio: 'inherit' });
      // In loop mode Ctrl-C is the intended stop. Let Python catch it and exit;
      // node ignoring SIGINT keeps us alive to close the browser cleanly after.
      const onSigint = () => {};
      if (loop) process.on('SIGINT', onSigint);
      const code = await new Promise((res) => py.on('exit', res));
      if (loop) process.off('SIGINT', onSigint);
      if (code !== 0) throw new Error(`Cursor engine exited with code ${code}`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    if (argv.includes('--keep-open')) {
      console.log('\nBrowser left open — move it with your own mouse to compare.');
      console.log('Press Enter here to close.');
      await new Promise((res) => {
        process.stdin.resume();
        process.stdin.once('data', res);
      });
    }

    return doRecord ? output : null;
  } finally {
    await browser.close();
  }
}
