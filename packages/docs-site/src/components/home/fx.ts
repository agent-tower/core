/*
 * Homepage motion, ported from the keynote's deck.js.
 *
 * - Every illustration (.ab) is a crop of a 1920×1080 slide; it is scaled to its column width here.
 * - Sections (.hs.fx) keep their CSS entrance animations paused until they scroll into view, then get
 *   .is-in and run the keynote's small effects: typewriter, counters, a ticking clock, status chips.
 * - Sections that leave the screen get .is-off: CSS pauses their loops and the canvases stop drawing.
 * - The title and closing sections draw the runway lights; the reveal section builds the logo from dots.
 * With "reduce motion" on, everything shows its finished state and nothing moves.
 */

type Ctx = { later(fn: () => void, ms: number): void; frame(fn: (t: number) => void): void; clear(): void };

function makeCtx(): Ctx {
  const timers = new Set<number>();
  const frames = new Set<number>();
  return {
    later(fn, ms) {
      const id = window.setTimeout(() => {
        timers.delete(id);
        fn();
      }, ms);
      timers.add(id);
    },
    frame(fn) {
      const id = requestAnimationFrame((t) => {
        frames.delete(id);
        fn(t);
      });
      frames.add(id);
    },
    clear() {
      timers.forEach((id) => clearTimeout(id));
      frames.forEach((id) => cancelAnimationFrame(id));
      timers.clear();
      frames.clear();
    },
  };
}

const fmt = (v: number, dec: number) => v.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec });
const easeOutQuart = (p: number) => 1 - (1 - p) ** 4;
const easeInOutCubic = (p: number) => (p < 0.5 ? 4 * p * p * p : 1 - (-2 * p + 2) ** 3 / 2);
function hash(a: number, b: number) {
  let h = (Math.imul(a, 374761393) + Math.imul(b, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}
const all = <T extends Element = HTMLElement>(root: ParentNode, sel: string) => Array.from(root.querySelectorAll<T>(sel));

/* ------------------------------------------------------------ text effects */
function typeInto(ctx: Ctx, el: HTMLElement, text: string, speed: number, done?: () => void) {
  let i = 0;
  el.classList.add('typing');
  const step = () => {
    i += 1;
    el.textContent = text.slice(0, i);
    if (i < text.length) {
      const ch = text[i - 1];
      const pause = ch === ' ' ? 1.5 : /[.,:;，。：；]/.test(ch) ? 4 : 1;
      ctx.later(step, speed * pause * (0.55 + Math.random() * 0.9));
    } else {
      el.classList.remove('typing');
      done?.();
    }
  };
  step();
}

/** Reset a section to the first frame of its effects (the markup holds the final frame). */
function prepare(sec: HTMLElement) {
  all(sec, '[data-type]').forEach((el) => {
    if (el.dataset.full === undefined) el.dataset.full = el.textContent ?? '';
    el.textContent = '';
  });
  all(sec, '[data-type-seq]').forEach((box) => {
    Array.from(box.children as HTMLCollectionOf<HTMLElement>).forEach((line) => {
      if (line.dataset.full === undefined) line.dataset.full = line.textContent ?? '';
      line.textContent = '';
    });
  });
  all(sec, '[data-count]').forEach((el) => {
    if (el.dataset.final === undefined) el.dataset.final = el.textContent ?? '';
    el.textContent = fmt(parseFloat(el.dataset.countFrom || '0'), parseInt(el.dataset.dec || '0', 10));
  });
  all(sec, '[data-seq]').forEach((el) => {
    if (el.dataset.final === undefined) el.dataset.final = el.dataset.s;
    el.dataset.s = (el.dataset.seq ?? '').split(',')[0].split(':')[0];
  });
}

function enter(sec: HTMLElement, ctx: Ctx) {
  all(sec, '[data-type]').forEach((el) => {
    ctx.later(() => typeInto(ctx, el, el.dataset.full ?? '', parseFloat(el.dataset.typeSpeed || '40')), parseInt(el.dataset.typeDelay || '0', 10));
  });
  all(sec, '[data-type-seq]').forEach((box) => {
    const lines = Array.from(box.children as HTMLCollectionOf<HTMLElement>);
    const speed = parseFloat(box.dataset.typeSpeed || '20');
    const run = (k: number) => {
      if (k < lines.length) typeInto(ctx, lines[k], lines[k].dataset.full ?? '', speed, () => ctx.later(() => run(k + 1), speed * 6));
    };
    ctx.later(() => run(0), parseInt(box.dataset.typeDelay || '0', 10));
  });
  all(sec, '[data-count]').forEach((el) => {
    const target = parseFloat(el.dataset.count ?? '0');
    const from = parseFloat(el.dataset.countFrom || '0');
    const dec = parseInt(el.dataset.dec || '0', 10);
    const dur = parseFloat(el.dataset.countDur || '1600');
    ctx.later(() => {
      let t0: number | null = null;
      const tick = (now: number) => {
        if (t0 === null) t0 = now;
        const p = Math.min(1, (now - t0) / dur);
        el.textContent = fmt(from + (target - from) * easeOutQuart(p), dec);
        if (p < 1) ctx.frame(tick);
        else el.textContent = el.dataset.final ?? el.textContent;
      };
      ctx.frame(tick);
    }, parseInt(el.dataset.countDelay || '0', 10));
  });
  all(sec, '[data-seq]').forEach((el) => {
    (el.dataset.seq ?? '').split(',').forEach((pair) => {
      const [state, ms] = pair.split(':');
      ctx.later(() => {
        el.dataset.s = state;
      }, parseInt(ms, 10) + 600);
    });
  });
  all(sec, '[data-clock]').forEach((el) => {
    const [h, m, s] = (el.dataset.clock ?? '0:0:0').split(':').map(Number);
    let secs = h * 3600 + m * 60 + s;
    const tick = () => {
      secs += 1;
      const pad = (n: number) => String(n).padStart(2, '0');
      el.textContent = `${pad(Math.floor(secs / 3600))}:${pad(Math.floor((secs % 3600) / 60))}:${pad(secs % 60)}`;
      ctx.later(tick, 1000);
    };
    ctx.later(tick, 1000);
  });
}

/* ------------------------------------------------------------ git graph and task tree */
function setupPaths(root: HTMLElement) {
  all<SVGPathElement>(root, '.graph path, .tree path').forEach((p) => {
    const len = p.getTotalLength();
    p.style.setProperty('--len', len.toFixed(1));
    const lane = p.dataset.lane;
    if (lane === undefined || !p.classList.contains('br-lit') || !p.ownerSVGElement) return;
    const d = p.getAttribute('d') ?? '';
    const tmp = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    tmp.setAttribute('d', d.slice(0, d.lastIndexOf(' C')));
    p.ownerSVGElement.appendChild(tmp);
    const hold = tmp.getTotalLength() / len;
    tmp.remove();
    p.style.setProperty('--hold', hold.toFixed(4));
    const comet = root.querySelector<HTMLElement>(`.comet[data-lane="${lane}"]`);
    if (comet) {
      comet.style.offsetPath = `path("${d}")`;
      comet.style.setProperty('--hold', hold.toFixed(4));
    }
  });
}

/* ------------------------------------------------------------ runway lights */
// The floor is drawn in the keynote's 1920-wide design units and scaled to the section; its vanishing point sits
// under the section's logo (data-floor = where the floor meets the logo, as a share of the logo's height).
class Runway {
  private g: CanvasRenderingContext2D;
  private running = false;
  private raf = 0;
  private t0 = performance.now();
  private k = 1;
  private H = 1080;
  private hz = 790;
  private cx = 1470;

  constructor(private c: HTMLCanvasElement, private still: number) {
    this.g = c.getContext('2d') as CanvasRenderingContext2D;
  }

  layout() {
    const sec = this.c.parentElement as HTMLElement;
    const w = sec.clientWidth;
    const h = sec.clientHeight;
    if (!w || !h) return;
    const u = w / 1920;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.k = dpr * u;
    this.H = h / u;
    this.c.width = Math.round(w * dpr);
    this.c.height = Math.round(h * dpr);
    const logo = sec.querySelector<HTMLElement>('.hero-logo, .cta-logo');
    if (logo) {
      const floor = parseFloat(this.c.dataset.floor || '0.88');
      this.cx = (logo.offsetLeft + logo.offsetWidth / 2) / u;
      this.hz = (logo.offsetTop + logo.offsetHeight * floor) / u;
    }
    if (!this.running) this.draw(this.still);
  }

  start() {
    if (this.running) return;
    this.running = true;
    const loop = (now: number) => {
      if (!this.running) return;
      this.draw((now - this.t0) / 1000);
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
  }

  draw(t: number) {
    const { g, hz, cx, H } = this;
    const W = 1920;
    g.setTransform(this.k, 0, 0, this.k, 0, 0);
    g.clearRect(0, 0, W, H);
    const f = 720;
    const camH = 120;
    const dz = 80;
    const zNear = 120;
    const rows = 64;
    const dx = 64;
    const cols = 44;
    const travel = t * 26;
    const base = Math.floor(travel / dz);
    const frac = travel - base * dz;
    const zFar = zNear + rows * dz;
    const pulseA = (t * 520) % (rows * dz);
    const pulseB = (t * 520 + rows * dz * 0.5) % (rows * dz);
    const glows: number[] = [];
    g.lineWidth = 1;
    for (const c of [-4, 4, -12, 12]) {
      const zB = (camH * f) / Math.max(1, H - hz);
      const xB = cx + (c * dx * f) / zB;
      const grd = g.createLinearGradient(0, hz, 0, H);
      const k = Math.abs(c) === 4 ? 0.16 : 0.07;
      grd.addColorStop(0, 'rgba(196,227,26,0)');
      grd.addColorStop(1, `rgba(196,227,26,${k})`);
      g.strokeStyle = grd;
      g.beginPath();
      g.moveTo(cx, hz);
      g.lineTo(xB, H);
      g.stroke();
    }
    for (let r = rows - 1; r >= 0; r -= 1) {
      const z = zNear + r * dz - frac;
      if (z < 30) continue;
      const sy = hz + (camH * f) / z;
      if (sy > H + 8) continue;
      const fog = Math.max(0, 1 - z / zFar) ** 1.5;
      const size = Math.max(0.8, (7.2 * 170) / z);
      const worldRow = r + base;
      for (let c = -cols; c <= cols; c += 1) {
        const sx = cx + (c * dx * f) / z;
        if (sx < -12 || sx > W + 12) continue;
        const h = hash(worldRow, c);
        let a = (0.12 + 0.78 * fog) * (0.42 + 0.58 * h);
        let lime = false;
        if (c === -4 || c === 4) {
          a = Math.min(1, a * 1.6 + 0.16);
          const zz = z - zNear;
          if (Math.abs(zz - pulseA) < dz * 0.55 || Math.abs(zz - pulseB) < dz * 0.55) {
            lime = true;
            a = Math.min(1, 0.6 + fog * 0.5);
          }
        } else if (h > 0.958) {
          const ph = (t * 0.22 + h * 37.0) % 1;
          if (ph < 0.42) {
            lime = true;
            a = Math.min(1, (0.45 + fog * 0.6) * (0.55 + 0.45 * Math.sin((ph / 0.42) * Math.PI)));
          }
        }
        if (a < 0.02) continue;
        if (lime) {
          g.fillStyle = `rgba(206,238,52,${a.toFixed(3)})`;
          if (size > 1.2) glows.push(sx, sy, size, a);
        } else {
          g.fillStyle = `rgba(212,220,228,${a.toFixed(3)})`;
        }
        if (size < 1.7) {
          g.fillRect(sx - size / 2, sy - size / 2, size, size);
        } else {
          g.beginPath();
          g.arc(sx, sy, size / 2, 0, 6.2832);
          g.fill();
        }
      }
    }
    g.globalCompositeOperation = 'lighter';
    for (let i = 0; i < glows.length; i += 4) {
      const [x, y] = [glows[i], glows[i + 1]];
      const s = glows[i + 2] * 4.5;
      const a = glows[i + 3] * 0.45;
      const grd = g.createRadialGradient(x, y, 0, x, y, s);
      grd.addColorStop(0, `rgba(196,227,26,${a.toFixed(3)})`);
      grd.addColorStop(1, 'rgba(196,227,26,0)');
      g.fillStyle = grd;
      g.fillRect(x - s, y - s, s * 2, s * 2);
    }
    g.globalCompositeOperation = 'source-over';
  }
}

/* ------------------------------------------------------------ logo from particles */
type Dot = { tx: number; ty: number; sx: number; sy: number; d: number; lime: boolean; a: number };

function makeParticles(canvas: HTMLCanvasElement, target: HTMLElement, logoUrl: string) {
  const g = canvas.getContext('2d') as CanvasRenderingContext2D;
  const N = 88;
  let samples: { x: number; y: number; lime: boolean; a: number }[] | null = null;
  let raf = 0;
  let running = false;

  const ready = (async () => {
    const img = new Image();
    img.src = logoUrl;
    try {
      await img.decode();
    } catch {
      return;
    }
    const cv = document.createElement('canvas');
    cv.width = N;
    cv.height = N;
    const cg = cv.getContext('2d') as CanvasRenderingContext2D;
    cg.drawImage(img, 0, 0, N, N);
    let data: Uint8ClampedArray;
    try {
      data = cg.getImageData(0, 0, N, N).data;
    } catch {
      return;
    }
    const list = [];
    for (let y = 0; y < N; y += 1) {
      for (let x = 0; x < N; x += 1) {
        const i = (y * N + x) * 4;
        const [r, gg, b] = [data[i], data[i + 1], data[i + 2]];
        if (data[i + 3] < 200) continue;
        const lum = (r + gg + b) / 3;
        const lime = gg > r + 18 && gg > b + 60 && gg > 100;
        if (lum < 128 && !lime) continue;
        list.push({ x: (x + 0.5) / N, y: (y + 0.5) / N, lime, a: lime ? 1 : Math.min(1, 0.35 + (lum - 128) / 160) });
      }
    }
    samples = list;
  })();

  function stop() {
    running = false;
    cancelAnimationFrame(raf);
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, canvas.width, canvas.height);
  }

  function play() {
    ready.then(() => {
      if (!samples) return;
      const sec = canvas.parentElement as HTMLElement;
      const w = sec.clientWidth;
      const h = sec.clientHeight;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      const host = target.offsetParent as HTMLElement;
      const box = { x: host.offsetLeft + target.offsetLeft, y: host.offsetTop + target.offsetTop, s: target.offsetWidth };
      const dot = box.s / N;
      const dots: Dot[] = samples.map((p) => ({
        tx: box.x + p.x * box.s,
        ty: box.y + p.y * box.s,
        sx: Math.random() * w,
        sy: Math.random() * h,
        d: Math.random() * 0.75,
        lime: p.lime,
        a: p.a,
      }));
      const t0 = performance.now();
      running = true;
      const loop = (now: number) => {
        if (!running) return;
        const t = (now - t0) / 1000;
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        g.clearRect(0, 0, w, h);
        const fadeOut = t < 2.55 ? 1 : Math.max(0, 1 - (t - 2.55) / 0.8);
        if (fadeOut <= 0) {
          stop();
          return;
        }
        for (const p of dots) {
          const e = easeInOutCubic(Math.min(1, Math.max(0, (t - 0.15 - p.d) / 1.65)));
          const wob = (1 - e) * 14;
          const x = p.sx + (p.tx - p.sx) * e + Math.sin(t * 3 + p.d * 20) * wob;
          const y = p.sy + (p.ty - p.sy) * e + Math.cos(t * 2.6 + p.d * 30) * wob;
          g.fillStyle = p.lime ? `rgba(214,245,70,${(0.25 + 0.75 * e) * p.a * fadeOut})` : `rgba(226,232,238,${(0.25 + 0.75 * e) * p.a * fadeOut})`;
          const s = dot * (p.lime ? 0.66 : 0.51);
          g.fillRect(x - s / 2, y - s / 2, s, s);
        }
        raf = requestAnimationFrame(loop);
      };
      raf = requestAnimationFrame(loop);
    });
  }

  return { play, stop };
}

/* ------------------------------------------------------------ wiring */
export function initHomeFx(root: HTMLElement, opts: { logoUrl: string }): () => void {
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const off: Array<() => void> = [];

  // 1. scale every slide crop to its column
  const fit = (ab: HTMLElement) => {
    const w = parseFloat(ab.style.getPropertyValue('--w'));
    if (w && ab.clientWidth) ab.style.setProperty('--s', String(ab.clientWidth / w));
    ab.classList.add('ok');
  };
  const boards = all(root, '.ab');
  boards.forEach(fit);
  const ro = new ResizeObserver((entries) => entries.forEach((e) => fit(e.target as HTMLElement)));
  boards.forEach((b) => ro.observe(b));
  off.push(() => ro.disconnect());

  setupPaths(root);

  // 2. canvases
  const runways = new Map<HTMLElement, Runway>();
  all<HTMLCanvasElement>(root, 'canvas[data-runway]').forEach((c) => {
    const r = new Runway(c, c.dataset.runway === 'cta' ? 14 : 9);
    r.layout();
    runways.set(c.parentElement as HTMLElement, r);
  });
  const relayout = () => runways.forEach((r) => r.layout());
  const sro = new ResizeObserver(relayout);
  runways.forEach((_, sec) => sro.observe(sec));
  off.push(() => {
    sro.disconnect();
    runways.forEach((r) => r.stop());
  });

  const pCanvas = root.querySelector<HTMLCanvasElement>('canvas[data-particles]');
  const pTarget = root.querySelector<HTMLElement>('[data-logo-target]');
  const particles = pCanvas && pTarget && !reduce ? makeParticles(pCanvas, pTarget, opts.logoUrl) : null;
  if (particles) off.push(particles.stop);

  const sections = all(root, '.hs.fx');
  if (reduce) {
    sections.forEach((s) => s.classList.add('is-in'));
    return () => off.forEach((f) => f());
  }

  // 3. sections: entrance once, pause while off screen
  const ctxs = new Map<HTMLElement, Ctx>();
  const start = (sec: HTMLElement) => {
    if (ctxs.has(sec)) return;
    const ctx = makeCtx();
    ctxs.set(sec, ctx);
    sec.classList.add('is-in');
    enter(sec, ctx);
    if (sec.classList.contains('s-reveal')) particles?.play();
    if (!sec.classList.contains('is-off')) runways.get(sec)?.start();
  };
  sections.forEach((s) => {
    if (!s.classList.contains('is-in')) prepare(s);
  });

  const enterIO = new IntersectionObserver(
    (entries) => {
      entries.forEach((e) => {
        if (!e.isIntersecting) return;
        enterIO.unobserve(e.target);
        start(e.target as HTMLElement);
      });
    },
    { rootMargin: '0px 0px -18% 0px' },
  );
  const viewIO = new IntersectionObserver((entries) => {
    entries.forEach((e) => {
      const sec = e.target as HTMLElement;
      sec.classList.toggle('is-off', !e.isIntersecting);
      const r = runways.get(sec);
      if (r && e.isIntersecting && ctxs.has(sec)) r.start();
      else if (r && !e.isIntersecting) r.stop();
    });
  });
  sections.forEach((s) => {
    viewIO.observe(s);
    if (s.classList.contains('is-in')) start(s);
    else enterIO.observe(s);
  });
  off.push(() => {
    enterIO.disconnect();
    viewIO.disconnect();
    ctxs.forEach((c) => c.clear());
  });

  return () => off.forEach((f) => f());
}
