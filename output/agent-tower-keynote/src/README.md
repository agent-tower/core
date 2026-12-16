# Agent Tower keynote — source

`../agent-tower-keynote.html` is one self-contained file (fonts, images and icons are embedded).
Open it in any modern browser. No server or network needed.

## Present

| Key | Action |
| --- | --- |
| → / Space / click right side | Next |
| ← / click left side | Back |
| L | English ⇄ 中文 |
| N | Speaker notes |
| O | Overview grid (click a slide to jump) |
| F | Fullscreen |

URL options: `#7` opens slide 7, `?lang=zh` starts in Chinese, `?static` turns off motion.

## Edit and rebuild

- `deck.html` — slides and speaker notes (`<x-en>` / `<x-zh>` hold the two languages)
- `deck.css` — design tokens, layout and motion
- `deck.js` — navigation, counters, typewriters, runway canvas, logo particles
- `assets/` — logo and avatar WebP files, Inter and JetBrains Mono (SIL OFL), agent SVG logos

```sh
python3 build.py   # writes ../agent-tower-keynote.html
```

`build.py` inlines CSS, JS, the agent icon sprite and every `%%URI:file%%` / `%%B64:file%%` asset,
and fails if a token is left unresolved.

## PDF

The PDFs are not kept in git. They are printed from the HTML in headless Chromium:
open `agent-tower-keynote.html?static`, call `window.deck.preparePrint('en')` (or `'zh'`),
then print to PDF with backgrounds on and the CSS page size (1920 × 1080).

## Video

`video/` has the voice-over script and the tools that render `../agent-tower-keynote-video.mp4` (not kept in git). See `video/README.md`.

## Numbers used

- Repository: 589 commits (Feb 4 – Dec 7 2026), 131K lines of product TypeScript, 84K lines of tests, 37 MCP tools.
- One self-hosted server, Nov 3 – Dec 10 2026: 223 tasks, 291 agent sessions, 2,220 messages to agents,
  52 subtasks, 209 handoff notes, 670 automatic wake-ups (427 job finished, 174 timers, 69 usage-limit resets),
  1,130 commit messages written by DeepSeek.
- "48 hours of non-stop teamwork" is the README's claim from the author's own testing.
