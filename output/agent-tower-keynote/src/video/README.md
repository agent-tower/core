# Narrated video

`../../agent-tower-keynote-video.mp4` (not kept in git; rebuild it with the steps below) is the English deck as a 4:05 video (1080p, 30 fps) with a voice-over
and a soft English subtitle track (`../../agent-tower-keynote-video.srt` has the same subtitles).

## How it is made

1. **Script**: `script.json` holds the voice-over, one list of lines per slide. `lead` sets the seconds
   before the first line, `min` the shortest slide length (so animations can finish), and `[pause, "text"]`
   adds a pause before a line.
2. **Voice**: `tts.py` reads every line with [Kokoro](https://github.com/thewh1teagle/kokoro-onnx) v1.0, voice
   `af_heart`. The model runs locally, so no text is sent to any service. `one.py <slide> <line>` redoes a single line.
3. **Timeline**: `assemble.py` places the lines, sizes each slide in whole frames and writes `narration.wav`,
   `subtitles.srt` and `timeline.json`.
4. **Picture**: `render.mjs` opens the deck in headless Chromium on a virtual clock. It replaces timers,
   `requestAnimationFrame` and `performance.now`, and pins every CSS animation to that clock. Each frame is then
   an exact snapshot, however slow the machine is. Each slide becomes one clip, which starts from the last frame
   of the slide before it.
5. **Join**: `make-video.sh` records on two browsers (CDP ports 9333 and 9334), normalises the voice to -16 LUFS
   and muxes everything. `finish.sh` only redoes the join.

The scripts use the scratch layout from the original run (`/tmp/deck8f/{tts,pw,video}`) and the Docker setup
described in the task handoff: `python:3.11-slim` with a venv for Kokoro, and `linuxserver/chromium` for the browser.
Change the paths at the top of each script to rebuild elsewhere.
