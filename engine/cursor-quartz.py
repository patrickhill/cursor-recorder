#!/usr/bin/env python3
"""Smooth real-cursor playback + screen recording (macOS / Quartz).

Generic engine: reads a JSON "spec" describing a cursor timeline, then

  1. starts a full-screen `screencapture` video (cursor included),
  2. animates the REAL macOS cursor through the timeline by posting
     kCGEventMouseMoved / mouse-down / drag events at a steady frame rate
     (smooth — unlike cliclick, which warps the cursor and stutters),
  3. crops the recording to a rectangle with `ffmpeg`.

It posts real events, so the app under the cursor genuinely responds and the
system cursor shows its real shapes (hand over buttons, grab while dragging) —
all captured by the recording.

Normally you don't call this directly — the cursor-recorder JS API (`record()`)
builds the spec with DOM-exact coordinates, bootstraps a venv with
pyobjc-framework-Quartz, and invokes this script with it.

Permissions (one time, granted to your terminal app):
  * Accessibility   — to post mouse events   (System Settings → Privacy → Accessibility)
  * Screen Recording — for screencapture      (System Settings → Privacy → Screen Recording)

Spec shape (all cursor coords in screen *points*; crop in physical *pixels*):
{
  "output": "/abs/out.mp4",
  "crop": {"x":0,"y":0,"w":800,"h":600},
  "fps": 120,
  "warmup": 1.0,            # recording lead time before motion starts
  "lead_in": 0,           # still pause once motion "begins"
  "tail": 0,              # still pause after the last beat
  "loop": false,            # replay forever (preview only; forces record off)
  "loop_pause": 0,        # still pause between loop replays
  "ease": "quad",           # default move/drag easing (see EASINGS); per-beat override
  "start": {"x":100,"y":100},
  "beats": [
    {"type":"move","to":{"x":..,"y":..},"dur":0.8,"ease":"cubic","label":"Appointments"},
    {"type":"click","hold":0.12},
    {"type":"pause","dur":0.8},
    {"type":"drag","to":{"x":..,"y":..},"dur":0.7}
  ]
}
"""

import json
import math
import subprocess
import sys
import threading
import time

import Quartz

LEFT = Quartz.kCGMouseButtonLeft
HID = Quartz.kCGHIDEventTap
ESC_KEYCODE = 53


class Aborted(Exception):
    """Raised when the user asks to stop (Esc)."""


# Set from a background event-tap thread the moment Esc is pressed anywhere, so
# you can bail without fighting the moving cursor to reach the terminal.
_abort = threading.Event()


def _start_esc_listener():
    """Watch for the Esc key globally and trip `_abort`. Best-effort: if the tap
    can't be created (no Accessibility grant), Ctrl-C still works."""
    def on_key(proxy, type_, event, refcon):
        if (type_ == Quartz.kCGEventKeyDown
                and Quartz.CGEventGetIntegerValueField(
                    event, Quartz.kCGKeyboardEventKeycode) == ESC_KEYCODE):
            _abort.set()
        return event  # listen-only: pass the key through untouched

    def run():
        tap = Quartz.CGEventTapCreate(
            Quartz.kCGSessionEventTap,
            Quartz.kCGHeadInsertEventTap,
            Quartz.kCGEventTapOptionListenOnly,
            Quartz.CGEventMaskBit(Quartz.kCGEventKeyDown),
            on_key,
            None,
        )
        if not tap:
            print("  (Esc-to-stop unavailable — needs Accessibility; use Ctrl-C)", flush=True)
            return
        src = Quartz.CFMachPortCreateRunLoopSource(None, tap, 0)
        Quartz.CFRunLoopAddSource(
            Quartz.CFRunLoopGetCurrent(), src, Quartz.kCFRunLoopCommonModes)
        Quartz.CGEventTapEnable(tap, True)
        Quartz.CFRunLoopRun()

    threading.Thread(target=run, daemon=True).start()


def nap(dur):
    """Like time.sleep, but wakes early and raises Aborted if Esc was pressed."""
    end = time.perf_counter() + dur
    while True:
        if _abort.is_set():
            raise Aborted()
        remaining = end - time.perf_counter()
        if remaining <= 0:
            return
        time.sleep(min(0.02, remaining))


def _post(kind, x, y):
    ev = Quartz.CGEventCreateMouseEvent(None, kind, (x, y), LEFT)
    Quartz.CGEventPost(HID, ev)


def move(x, y):
    _post(Quartz.kCGEventMouseMoved, x, y)


def drag_to_point(x, y):
    _post(Quartz.kCGEventLeftMouseDragged, x, y)


def mouse_down(x, y):
    _post(Quartz.kCGEventLeftMouseDown, x, y)


def mouse_up(x, y):
    _post(Quartz.kCGEventLeftMouseUp, x, y)


def _io_pow(t, p):
    """Symmetric ease-in-out with a tunable exponent p (2=quad, 3=cubic, …).
    Higher p = longer gentle start/stop with a faster middle."""
    return 0.5 * (2 * t) ** p if t < 0.5 else 1 - 0.5 * (2 * (1 - t)) ** p


# Named easing curves a `move`/`drag` beat (or the spec default) can pick.
# "quad" is the original gentle, hand-like default. *-out decelerate (quick
# start, soft landing); *-in accelerate (slow start, fast arrival).
EASINGS = {
    "linear": lambda t: t,
    "sine": lambda t: 0.5 - 0.5 * math.cos(math.pi * t),
    "quad": lambda t: _io_pow(t, 2),
    "cubic": lambda t: _io_pow(t, 3),
    "quart": lambda t: _io_pow(t, 4),
    "quint": lambda t: _io_pow(t, 5),
    "out-quad": lambda t: 1 - (1 - t) ** 2,
    "out-cubic": lambda t: 1 - (1 - t) ** 3,
    "in-quad": lambda t: t * t,
    "in-cubic": lambda t: t ** 3,
}
DEFAULT_EASE = "quad"


def resolve_ease(name):
    """Look up an easing by name, warning and falling back if it's unknown."""
    fn = EASINGS.get(name)
    if fn is None:
        print(f"  ! unknown ease '{name}', using '{DEFAULT_EASE}' "
              f"(choices: {', '.join(EASINGS)})", flush=True)
        fn = EASINGS[DEFAULT_EASE]
    return fn


def glide(x0, y0, x1, y1, dur, fps, dragging=False, ease=None):
    """Animate from (x0,y0) to (x1,y1) over `dur` seconds at a steady cadence."""
    ease = ease or EASINGS[DEFAULT_EASE]
    frames = max(2, int(dur * fps))
    start = time.perf_counter()
    x, y = x0, y0
    for i in range(1, frames + 1):
        if _abort.is_set():
            raise Aborted()
        e = ease(i / frames)
        x = x0 + (x1 - x0) * e
        y = y0 + (y1 - y0) * e
        (drag_to_point if dragging else move)(x, y)
        # Sleep until this frame's scheduled time so motion stays even.
        nxt = start + (i / frames) * dur
        now = time.perf_counter()
        if nxt > now:
            time.sleep(nxt - now)
    return x1, y1


def click(x, y, hold=0.1):
    mouse_down(x, y)
    try:
        nap(hold)  # brief press so the :active state reads on camera
    finally:
        mouse_up(x, y)  # always release, even if Esc fires mid-press


def probe_size(path):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0",
         "-show_entries", "stream=width,height", "-of", "csv=p=0", path],
        capture_output=True, text=True, check=True,
    )
    w, h = out.stdout.strip().split(",")[:2]
    return int(w), int(h)


def total_duration(spec):
    d = spec.get("warmup", 1.0) + spec.get("lead_in", 0.6) + spec.get("tail", 1.0)
    for b in spec["beats"]:
        t = b.get("type")
        if t in ("move", "drag"):
            d += b.get("dur", 0.8)
        elif t == "pause":
            d += b.get("dur", 0.5)
        elif t == "click":
            d += b.get("hold", 0.1) + 0.05
    return d


def play(spec, lead_in):
    """Run the cursor through the spec's beats once, starting from `start`.

    `lead_in` is the still pause after snapping to the start point — kept as a
    parameter so a loop can shorten it on replays.
    """
    fps = spec.get("fps", 120)
    default_ease = spec.get("ease", DEFAULT_EASE)  # spec-wide default; beats can override
    x, y = spec["start"]["x"], spec["start"]["y"]
    move(x, y)
    nap(lead_in)

    for b in spec["beats"]:
        t = b.get("type")
        if t == "move":
            label = b.get("label", "")
            if label:
                print(f"  → {label}", flush=True)
            ease = resolve_ease(b.get("ease", default_ease))
            x, y = glide(x, y, b["to"]["x"], b["to"]["y"], b.get("dur", 0.8), fps, ease=ease)
        elif t == "click":
            click(x, y, b.get("hold", 0.1))
        elif t == "drag":
            ease = resolve_ease(b.get("ease", default_ease))
            mouse_down(x, y)
            try:
                x, y = glide(x, y, b["to"]["x"], b["to"]["y"], b.get("dur", 0.8), fps, dragging=True, ease=ease)
            finally:
                mouse_up(x, y)  # always release, even if Esc fires mid-drag
        elif t == "pause":
            nap(b.get("dur", 0.5))

    nap(spec.get("tail", 1.0))


def run(spec):
    out = spec["output"]
    full = out.rsplit(".", 1)[0] + ".full.mov"
    record = spec.get("record", True)
    # Loop replays the motion forever so you can watch and tweak the beats. It's
    # only for previewing — there's no sensible single file to write from N
    # passes — so looping always runs as a dry run (record off).
    loop = spec.get("loop", False) and not record

    _start_esc_listener()  # press Esc anytime to stop without chasing the cursor

    rec = None
    if record:
        rec_secs = math.ceil(total_duration(spec) + 0.8)
        print(f"Recording {rec_secs}s (full screen), then cropping to "
              f"{spec['crop']['w']}x{spec['crop']['h']}…  (Esc to abort)", flush=True)
        rec = subprocess.Popen(["screencapture", "-v", "-C", "-x", "-V", str(rec_secs), full])
    elif loop:
        print("Loop mode — replaying cursor motion until you press Esc (or Ctrl-C).", flush=True)
    else:
        print("Dry run — cursor motion only, no recording.  (Esc to stop)", flush=True)

    # Warmup gives screencapture time to spin up before motion. With no
    # recording (dry run) there's nothing to wait for, so start almost at once.
    warmup = spec.get("warmup", 1.0)
    if not record:
        warmup = min(warmup, 0.3)
    time.sleep(warmup)

    lead_in = spec.get("lead_in", 0.6)
    if loop:
        pass_n = 0
        try:
            while True:
                pass_n += 1
                print(f"--- pass {pass_n} ---", flush=True)
                play(spec, lead_in)
                nap(spec.get("loop_pause", 0.6))  # breath between replays
        except (Aborted, KeyboardInterrupt):
            print("\nLoop stopped.", flush=True)
        return

    try:
        play(spec, lead_in)
    except (Aborted, KeyboardInterrupt):
        print("\nStopped.", flush=True)
        if record:
            rec.terminate()
        return

    if not record:
        print("Dry run complete (no file written).", flush=True)
        return

    rec.wait()  # screencapture stops itself at rec_secs

    # Scale the crop (given in logical points) into the recording's real pixel
    # space, measured from the file — robust to scaled-Retina capture sizes.
    rec_w, rec_h = probe_size(full)
    scale = rec_w / spec["screen"]["w"]
    c = spec["crop"]
    cx = max(0, min(round(c["x"] * scale), rec_w - 2))
    cy = max(0, min(round(c["y"] * scale), rec_h - 2))
    cw = max(2, min(round(c["w"] * scale), rec_w - cx))
    ch = max(2, min(round(c["h"] * scale), rec_h - cy))
    cw -= cw % 2  # even dims required by yuv420p
    ch -= ch % 2

    print(f"Recording {rec_w}x{rec_h}; cropping to {cw}x{ch} at ({cx},{cy})…", flush=True)
    # +faststart moves the moov atom up front so the mp4 streams/previews without
    # needing the whole file first.
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-i", full,
         "-vf", f"crop={cw}:{ch}:{cx}:{cy}",
         "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18", "-an",
         "-movflags", "+faststart", out],
        check=True,
    )
    subprocess.run(["rm", "-f", full])
    print(f"Done → {out}", flush=True)


def main():
    if sys.platform != "darwin":
        print("macOS only.", file=sys.stderr)
        return 1
    if len(sys.argv) != 2:
        print("usage: cursor-quartz.py <spec.json>", file=sys.stderr)
        return 2
    with open(sys.argv[1]) as f:
        spec = json.load(f)
    run(spec)
    return 0


if __name__ == "__main__":
    sys.exit(main())
