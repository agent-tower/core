// Deterministic recorder: runs the deck on a virtual clock and captures exact frames.
// Usage: node render.mjs <timeline.json> <outDir> [slides=all] [--frames=a-b --jpg] [--force]
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';

const argv = process.argv.slice(2);
const [tlPath, outDir, only] = argv.filter((a) => !a.startsWith('--'));
const flag = (k) => argv.find((a) => a.startsWith(`--${k}`));
const force = !!flag('force');
const jpgMode = !!flag('jpg');
const frameRange = flag('frames') ? flag('frames').split('=')[1].split('-').map(Number) : null;
const tl = JSON.parse(fs.readFileSync(tlPath, 'utf8'));
const FPS = tl.fps;
const lastSlide = tl.slides[tl.slides.length - 1].slide;
const want = only && only !== 'all' ? only.split(',').map(Number) : tl.slides.map((s) => s.slide);
fs.mkdirSync(outDir, { recursive: true });

const SHIM = `(() => {
  const nativeRaf = window.requestAnimationFrame.bind(window);
  const date0 = Date.now();
  let vnow = 0, nextId = 1, rafSeq = 1, rafs = [];
  const timers = new Map();
  const seen = new WeakMap();
  function sync() {
    for (const a of document.getAnimations()) {
      let s = seen.get(a);
      if (s === undefined) { s = vnow; seen.set(a, s); }
      if (a.playState !== 'paused') a.pause();
      const ct = vnow - s;
      if (a.currentTime !== ct) a.currentTime = ct;
    }
  }
  function runTimersUntil(target) {
    for (;;) {
      let best = null, bestId = 0;
      for (const [id, t] of timers) {
        if (t.at <= target && (best === null || t.at < best.at || (t.at === best.at && id < bestId))) { best = t; bestId = id; }
      }
      if (best === null) break;
      if (best.at > vnow) vnow = best.at;
      if (best.every) best.at += best.every; else timers.delete(bestId);
      try { best.fn.apply(window, best.args); } catch (e) { console.error(e); }
    }
  }
  window.__vt = {
    get now() { return vnow; },
    to(target) {
      runTimersUntil(target);
      if (target > vnow) vnow = target;
      const q = rafs; rafs = [];
      for (const [, cb] of q) { try { cb(vnow); } catch (e) { console.error(e); } }
      sync();
      return vnow;
    },
  };
  const fnOf = (fn) => (typeof fn === 'function' ? fn : new Function(String(fn)));
  performance.now = () => vnow;
  Date.now = () => date0 + vnow;
  window.setTimeout = (fn, ms, ...args) => { const id = nextId++; timers.set(id, { at: vnow + Math.max(0, Number(ms) || 0), fn: fnOf(fn), args }); return id; };
  window.clearTimeout = (id) => { timers.delete(id); };
  window.setInterval = (fn, ms, ...args) => { const id = nextId++; const every = Math.max(1, Number(ms) || 0); timers.set(id, { at: vnow + every, every, fn: fnOf(fn), args }); return id; };
  window.clearInterval = window.clearTimeout;
  window.requestAnimationFrame = (cb) => { const id = rafSeq++; rafs.push([id, cb]); return id; };
  window.cancelAnimationFrame = (id) => { rafs = rafs.filter(([i]) => i !== id); };
  document.addEventListener('DOMContentLoaded', () => {
    const st = document.createElement('style');
    st.textContent = '#grain{display:none!important}';
    document.head.appendChild(st);
  });
  const keep = () => { try { sync(); } catch (e) {} nativeRaf(keep); };
  nativeRaf(keep);
})();`;

const pad = (n, w = 2) => String(n).padStart(w, '0');
const port = flag('port') ? flag('port').split('=')[1] : '9333';
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
await context.addInitScript({ content: SHIM });

for (const s of tl.slides) {
  if (!want.includes(s.slide)) continue;
  const file = `${outDir}/${flag('out') ? flag('out').split('=')[1] : `seg-${pad(s.slide)}`}.mp4`;
  if (!jpgMode && !force && fs.existsSync(file)) { console.log('skip', file); continue; }
  const t0 = Date.now();
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`file:///deck/agent-tower-keynote.html?lang=en#${s.slide === 1 ? 1 : s.slide - 1}`);
  await page.waitForFunction(() => window.deck && window.__vt && document.documentElement.classList.contains('ready'), null, { timeout: 30000 });
  await page.waitForTimeout(400);
  let base = 0;
  if (s.slide > 1) {
    // play the previous slide for exactly its own length, so the cut matches its last frame
    const prev = tl.slides.find((x) => x.slide === s.slide - 1);
    await page.evaluate(([n, fps]) => { for (let f = 1; f <= n; f += 1) window.__vt.to((f * 1000) / fps); }, [prev.frames, FPS]);
    await page.waitForTimeout(200);
    base = await page.evaluate(() => window.__vt.now);
    await page.evaluate(() => window.deck.next());
  }
  const cdp = await context.newCDPSession(page);
  const [fa, fb] = frameRange || [0, s.frames - 1];
  let ff = null;
  if (!jpgMode) {
    const vf = ['scale=in_range=pc:out_range=tv:in_color_matrix=bt601:out_color_matrix=bt709', 'format=yuv420p', 'noise=c0s=3:c0f=u'];
    if (s.slide === lastSlide) vf.push(`fade=t=out:st=${(s.frames / FPS - 1.4).toFixed(3)}:d=1.4`);
    ff = spawn('nice', ['-n', '10', 'ffmpeg', '-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-',
      '-vf', vf.join(','), '-c:v', 'libx264', '-preset', 'medium', '-crf', '17', '-threads', '3', '-r', String(FPS),
      '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv', `${file}.part.mp4`], { stdio: ['pipe', 'inherit', 'inherit'] });
  }
  for (let f = 0; f <= fb; f += 1) {
    await page.evaluate((x) => window.__vt.to(x), base + (f * 1000) / FPS);
    if (f < fa) continue;
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 95, optimizeForSpeed: true });
    const buf = Buffer.from(data, 'base64');
    if (jpgMode) fs.writeFileSync(`${outDir}/s${pad(s.slide)}-f${pad(f, 4)}.jpg`, buf);
    else if (!ff.stdin.write(buf)) await once(ff.stdin, 'drain');
  }
  if (ff) {
    ff.stdin.end();
    const [code] = await once(ff, 'close');
    if (code !== 0) throw new Error(`ffmpeg failed for slide ${s.slide}`);
    fs.renameSync(`${file}.part.mp4`, file);
  }
  await page.close();
  const secs = (Date.now() - t0) / 1000;
  console.log(`slide ${s.slide}: ${fb - fa + 1} frames in ${secs.toFixed(1)} s (${((secs * 1000) / (fb - fa + 1)).toFixed(0)} ms/frame)${errors.length ? ' ERRORS: ' + errors.join(' | ') : ''}`);
}
await context.close();
await browser.close();
