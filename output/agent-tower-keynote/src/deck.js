(() => {
  'use strict';

  const root = document.documentElement;
  const viewport = document.getElementById('viewport');
  const stage = document.getElementById('stage');
  const slides = Array.from(document.querySelectorAll('.slide'));
  const N = slides.length;
  const params = new URLSearchParams(location.search);
  const STATIC = params.has('static') || matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (params.has('static')) root.classList.add('static');

  const CHAPTERS = {
    problem: ['01', 'The problem', '问题'],
    meet: ['02', 'Meet Agent Tower', '认识 Agent Tower'],
    basics: ['03', 'The basics', '基础'],
    teams: ['04', 'Teams', '团队'],
    handsoff: ['05', 'Hands off', '放手'],
    everything: ['06', 'Everything else', '更多能力'],
    proof: ['07', 'Proof', '实证'],
    yourturn: ['08', 'Your turn', '轮到你了'],
  };

  /* ------------------------------------------------------------ language */
  const LANG_KEY = 'agent-tower-keynote-lang';
  function setLang(lang) {
    const zh = lang === 'zh';
    root.classList.toggle('zh', zh);
    root.lang = zh ? 'zh-CN' : 'en';
    try { localStorage.setItem(LANG_KEY, zh ? 'zh' : 'en'); } catch (e) { /* private mode */ }
    document.getElementById('btn-lang').innerHTML =
      (zh ? '<span>EN</span> / <span class="on">中文</span>' : '<span class="on">EN</span> / <span>中文</span>') + ' <kbd>L</kbd>';
  }
  let initialLang = params.get('lang');
  if (!initialLang) { try { initialLang = localStorage.getItem(LANG_KEY); } catch (e) { initialLang = null; } }
  if (!initialLang) initialLang = (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
  setLang(initialLang);

  /* ------------------------------------------------------------ scale */
  let scale = 1;
  function fit() {
    scale = Math.min(innerWidth / 1920, innerHeight / 1080);
    stage.style.setProperty('--scale', String(scale));
    runways.forEach((r) => r.resize());
  }

  /* ------------------------------------------------------------ helpers */
  function makeCtx() {
    const timers = new Set();
    const frames = new Set();
    return {
      later(fn, ms) {
        const id = setTimeout(() => { timers.delete(id); fn(); }, ms);
        timers.add(id);
        return id;
      },
      frame(fn) {
        const id = requestAnimationFrame((t) => { frames.delete(id); fn(t); });
        frames.add(id);
        return id;
      },
      clear() {
        timers.forEach(clearTimeout);
        frames.forEach(cancelAnimationFrame);
        timers.clear();
        frames.clear();
      },
    };
  }
  const fmt = (v, dec) => v.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec });
  const easeOutQuart = (p) => 1 - Math.pow(1 - p, 4);
  const easeInOutCubic = (p) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2);
  function hash(a, b) {
    let h = (Math.imul(a, 374761393) + Math.imul(b, 668265263)) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
  }

  /* ------------------------------------------------------------ typewriter */
  function typeInto(ctx, el, text, speed, done) {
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
        if (done) done();
      }
    };
    step();
  }

  /* ------------------------------------------------------------ per-slide behaviours */
  function prepare(slide) {
    slide.querySelectorAll('[data-type]').forEach((el) => {
      if (el.dataset.full === undefined) el.dataset.full = el.textContent;
      el.textContent = '';
    });
    slide.querySelectorAll('[data-type-seq]').forEach((box) => {
      Array.from(box.children).forEach((line) => {
        if (line.dataset.full === undefined) line.dataset.full = line.textContent;
        line.textContent = '';
      });
    });
    slide.querySelectorAll('[data-count]').forEach((el) => {
      if (el.dataset.final === undefined) el.dataset.final = el.textContent;
      const from = parseFloat(el.dataset.countFrom || '0');
      el.textContent = fmt(from, parseInt(el.dataset.dec || '0', 10));
    });
    slide.querySelectorAll('[data-seq]').forEach((el) => {
      if (el.dataset.final === undefined) el.dataset.final = el.dataset.s;
      el.dataset.s = el.dataset.seq.split(',')[0].split(':')[0];
    });
    slide.querySelectorAll('[data-clock]').forEach((el) => { el.textContent = el.dataset.clock; });
  }

  function finalize(slide, keepClock) {
    slide.querySelectorAll('[data-type]').forEach((el) => {
      if (el.dataset.full !== undefined) el.textContent = el.dataset.full;
      el.classList.remove('typing');
    });
    slide.querySelectorAll('[data-type-seq] > *').forEach((line) => {
      if (line.dataset.full !== undefined) line.textContent = line.dataset.full;
      line.classList.remove('typing');
    });
    slide.querySelectorAll('[data-count]').forEach((el) => {
      if (el.dataset.final !== undefined) el.textContent = el.dataset.final;
    });
    slide.querySelectorAll('[data-seq]').forEach((el) => {
      if (el.dataset.final !== undefined) el.dataset.s = el.dataset.final;
    });
    // a slide that is leaving keeps its running clock, so it does not jump back while it fades out
    if (!keepClock) slide.querySelectorAll('[data-clock]').forEach((el) => { el.textContent = el.dataset.clock; });
  }

  function enter(slide) {
    const ctx = slide._ctx;
    slide.querySelectorAll('[data-type]').forEach((el) => {
      ctx.later(() => typeInto(ctx, el, el.dataset.full, parseFloat(el.dataset.typeSpeed || '40')),
        parseInt(el.dataset.typeDelay || '0', 10));
    });
    slide.querySelectorAll('[data-type-seq]').forEach((box) => {
      const lines = Array.from(box.children);
      const speed = parseFloat(box.dataset.typeSpeed || '20');
      const run = (k) => {
        if (k >= lines.length) return;
        typeInto(ctx, lines[k], lines[k].dataset.full, speed, () => ctx.later(() => run(k + 1), speed * 6));
      };
      ctx.later(() => run(0), parseInt(box.dataset.typeDelay || '0', 10));
    });
    slide.querySelectorAll('[data-count]').forEach((el) => {
      const target = parseFloat(el.dataset.count);
      const from = parseFloat(el.dataset.countFrom || '0');
      const dec = parseInt(el.dataset.dec || '0', 10);
      const dur = parseFloat(el.dataset.countDur || '1600');
      ctx.later(() => {
        let t0 = null;
        const tick = (now) => {
          if (t0 === null) t0 = now;
          const p = Math.min(1, (now - t0) / dur);
          el.textContent = fmt(from + (target - from) * easeOutQuart(p), dec);
          if (p < 1) ctx.frame(tick);
          else el.textContent = el.dataset.final;
        };
        ctx.frame(tick);
      }, parseInt(el.dataset.countDelay || '0', 10));
    });
    slide.querySelectorAll('[data-seq]').forEach((el) => {
      el.dataset.seq.split(',').forEach((pair) => {
        const [state, at] = pair.split(':');
        ctx.later(() => { el.dataset.s = state; }, parseInt(at, 10) + 600);
      });
    });
    slide.querySelectorAll('[data-clock]').forEach((el) => {
      const [h, m, s] = el.dataset.clock.split(':').map(Number);
      let secs = h * 3600 + m * 60 + s;
      const tick = () => {
        secs += 1;
        const hh = String(Math.floor(secs / 3600)).padStart(2, '0');
        const mm = String(Math.floor((secs % 3600) / 60)).padStart(2, '0');
        const ss = String(secs % 60).padStart(2, '0');
        el.textContent = `${hh}:${mm}:${ss}`;
        ctx.later(tick, 1000);
      };
      ctx.later(tick, 1000);
    });
    slide.querySelectorAll('canvas[data-runway]').forEach((c) => c._runway && c._runway.start());
    if (slide.dataset.hook === 'reveal') particles.play(ctx);
  }

  function leave(slide) {
    if (slide._ctx) slide._ctx.clear();
    finalize(slide, true);
    slide.querySelectorAll('canvas[data-runway]').forEach((c) => c._runway && c._runway.stop());
    if (slide.dataset.hook === 'reveal') particles.reset();
  }

  /* ------------------------------------------------------------ runway lights */
  class Runway {
    constructor(canvas, opts) {
      this.c = canvas;
      this.g = canvas.getContext('2d');
      this.o = opts;
      this.running = false;
      this.t0 = performance.now();
      this.k = 0;
    }
    resize() {
      const k = Math.max(0.5, Math.min(2, (window.devicePixelRatio || 1) * scale));
      if (Math.abs(k - this.k) < 0.01 && this.c.width) return;
      this.k = k;
      this.c.width = Math.round(1920 * k);
      this.c.height = Math.round(1080 * k);
      if (!this.running) this.draw(this.o.still || 9);
    }
    start() {
      if (STATIC) { this.draw(this.o.still || 9); return; }
      if (this.running) return;
      this.running = true;
      const loop = (now) => {
        if (!this.running) return;
        this.draw((now - this.t0) / 1000);
        this.id = requestAnimationFrame(loop);
      };
      this.id = requestAnimationFrame(loop);
    }
    stop() {
      this.running = false;
      cancelAnimationFrame(this.id);
    }
    draw(t) {
      const g = this.g;
      const { hz, cx } = this.o;
      const W = 1920;
      const H = 1080;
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
      const glows = [];
      // faint lane lines that lead the eye to the tower
      g.lineWidth = 1;
      for (const c of [-4, 4, -12, 12]) {
        const zB = (camH * f) / (H - hz);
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
        const depth = z / zFar;
        const fog = Math.pow(Math.max(0, 1 - depth), 1.5);
        const size = Math.max(0.8, (7.2 * 170) / z);
        const worldRow = r + base;
        for (let c = -cols; c <= cols; c += 1) {
          const sx = cx + (c * dx * f) / z;
          if (sx < -12 || sx > W + 12) continue;
          const h = hash(worldRow, c);
          let a = (0.12 + 0.78 * fog) * (0.42 + 0.58 * h);
          let lime = false;
          const edge = c === -4 || c === 4;
          if (edge) {
            a = Math.min(1, a * 1.6 + 0.16);
            const zz = z - zNear;
            if (Math.abs(zz - pulseA) < dz * 0.55 || Math.abs(zz - pulseB) < dz * 0.55) { lime = true; a = Math.min(1, 0.6 + fog * 0.5); }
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
        const x = glows[i];
        const y = glows[i + 1];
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
  const runways = [];
  document.querySelectorAll('canvas[data-runway]').forEach((c) => {
    const opts = c.dataset.runway === 'cta' ? { hz: 770, cx: 1500, still: 14 } : { hz: 790, cx: 1470, still: 9 };
    c._runway = new Runway(c, opts);
    runways.push(c._runway);
  });

  /* ------------------------------------------------------------ reveal particles */
  const particles = (() => {
    const canvas = document.querySelector('canvas[data-particles]');
    const target = document.querySelector('[data-logo-target]');
    const g = canvas.getContext('2d');
    let pts = null;
    let running = false;
    let raf = 0;

    function logoUrl() {
      const v = getComputedStyle(root).getPropertyValue('--logo').trim();
      const m = v.match(/url\(["']?(.*?)["']?\)$/);
      return m ? m[1] : null;
    }
    async function load() {
      const url = logoUrl();
      if (!url) return;
      const img = new Image();
      img.src = url;
      try { await img.decode(); } catch (e) { return; }
      const n = 88;
      const cv = document.createElement('canvas');
      cv.width = n;
      cv.height = n;
      const cg = cv.getContext('2d');
      cg.drawImage(img, 0, 0, n, n);
      let data;
      try { data = cg.getImageData(0, 0, n, n).data; } catch (e) { return; }
      const box = { x: target.offsetLeft, y: target.offsetTop, s: target.offsetWidth };
      const list = [];
      for (let y = 0; y < n; y += 1) {
        for (let x = 0; x < n; x += 1) {
          const i = (y * n + x) * 4;
          const r = data[i];
          const gg = data[i + 1];
          const b = data[i + 2];
          if (data[i + 3] < 200) continue;
          const lum = (r + gg + b) / 3;
          const isLime = gg > r + 18 && gg > b + 60 && gg > 100;
          if (lum < 128 && !isLime) continue;
          const tx = box.x + ((x + 0.5) / n) * box.s;
          const ty = box.y + ((y + 0.5) / n) * box.s;
          const side = Math.random();
          list.push({
            tx, ty,
            sx: side < 0.62 ? 760 + Math.random() * 1160 : Math.random() * 1920,
            sy: Math.random() * 1080,
            d: Math.random() * 0.75,
            lime: isLime,
            a: isLime ? 1 : Math.min(1, 0.35 + (lum - 128) / 160),
          });
        }
      }
      pts = list;
    }
    const ready = load();

    function draw(t) {
      const k = Math.max(0.5, Math.min(2, (window.devicePixelRatio || 1) * scale));
      if (canvas.width !== Math.round(1920 * k)) { canvas.width = Math.round(1920 * k); canvas.height = Math.round(1080 * k); }
      g.setTransform(k, 0, 0, k, 0, 0);
      g.clearRect(0, 0, 1920, 1080);
      const fadeOut = t < 2.55 ? 1 : Math.max(0, 1 - (t - 2.55) / 0.8);
      if (fadeOut <= 0) return false;
      for (const p of pts) {
        const local = Math.min(1, Math.max(0, (t - 0.15 - p.d) / 1.65));
        const e = easeInOutCubic(local);
        const wob = (1 - e) * 14;
        const x = p.sx + (p.tx - p.sx) * e + Math.sin(t * 3 + p.d * 20) * wob;
        const y = p.sy + (p.ty - p.sy) * e + Math.cos(t * 2.6 + p.d * 30) * wob;
        const a = (0.25 + 0.75 * e) * p.a * fadeOut;
        g.fillStyle = p.lime ? `rgba(214,245,70,${a})` : `rgba(226,232,238,${a})`;
        const s = p.lime ? 4 : 3.1;
        g.fillRect(x - s / 2, y - s / 2, s, s);
      }
      return true;
    }
    return {
      play(ctx) {
        if (STATIC) return;
        ready.then(() => {
          if (!pts || !ctx) return;
          running = true;
          const t0 = performance.now();
          const loop = (now) => {
            if (!running) return;
            const alive = draw((now - t0) / 1000);
            if (alive) raf = requestAnimationFrame(loop);
            else running = false;
          };
          raf = requestAnimationFrame(loop);
        });
      },
      reset() {
        running = false;
        cancelAnimationFrame(raf);
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.clearRect(0, 0, canvas.width, canvas.height);
      },
    };
  })();

  /* ------------------------------------------------------------ geometry set-up */
  function setupPaths() {
    document.querySelectorAll('.graph path, .tree path').forEach((p) => {
      const len = p.getTotalLength();
      p.style.setProperty('--len', len.toFixed(1));
      const lane = p.dataset.lane;
      if (lane !== undefined && p.classList.contains('br-lit')) {
        const d = p.getAttribute('d');
        const head = d.slice(0, d.lastIndexOf(' C'));
        const tmp = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        tmp.setAttribute('d', head);
        p.ownerSVGElement.appendChild(tmp);
        const hold = tmp.getTotalLength() / len;
        tmp.remove();
        p.style.setProperty('--hold', hold.toFixed(4));
        const comet = document.querySelector(`.comet[data-lane="${lane}"]`);
        if (comet) {
          comet.style.offsetPath = `path("${d}")`;
          comet.style.setProperty('--hold', hold.toFixed(4));
        }
      }
    });
  }

  /* ------------------------------------------------------------ navigation */
  let cur = -1;
  const chapterEl = document.getElementById('chapter');
  const counterEl = document.getElementById('counter');
  const progressEl = document.getElementById('progress');
  const chromeEl = document.getElementById('chrome');
  const notesBody = document.getElementById('notes-body');

  function chapterHTML(key) {
    const c = CHAPTERS[key];
    if (!c) return '';
    return `<b>${c[0]}</b>&nbsp;&nbsp;/&nbsp;&nbsp;<x-en>${c[1]}</x-en><x-zh>${c[2]}</x-zh>`;
  }

  function updateHud() {
    const s = slides[cur];
    const key = s.dataset.chapter;
    chapterEl.innerHTML = chapterHTML(key);
    chromeEl.classList.toggle('bare', !key);
    counterEl.innerHTML = `<b>${String(cur + 1).padStart(2, '0')}</b> / ${String(N).padStart(2, '0')}`;
    progressEl.style.width = `${((cur + 1) / N) * 100}%`;
    const notes = s.querySelector('.notes');
    notesBody.innerHTML = notes ? notes.innerHTML : '';
  }

  function go(n) {
    n = Math.max(0, Math.min(N - 1, n));
    if (n === cur) return;
    const prev = slides[cur];
    slides.forEach((s, i) => s.classList.toggle('is-past', i < n));
    if (prev) {
      prev.classList.remove('is-active');
      leave(prev);
    }
    const next = slides[n];
    next._ctx = next._ctx || makeCtx();
    if (!STATIC) prepare(next);
    void next.offsetWidth;
    next.classList.add('is-active');
    if (!STATIC) enter(next);
    else next.querySelectorAll('canvas[data-runway]').forEach((c) => c._runway && c._runway.start());
    cur = n;
    updateHud();
    if (!root.classList.contains('print')) history.replaceState(null, '', `${location.pathname}${location.search}#${n + 1}`);
  }
  const next = () => go(cur + 1);
  const prevSlide = () => go(cur - 1);

  /* ------------------------------------------------------------ overview */
  function layoutOverview() {
    const sc = 0.18;
    const w = 1920 * sc;
    const h = 1080 * sc;
    const gap = 28;
    const cols = 5;
    const rows = Math.ceil(N / cols);
    const left = (1920 - (cols * w + (cols - 1) * gap)) / 2;
    const top = (1080 - (rows * h + (rows - 1) * gap)) / 2;
    slides.forEach((s, i) => {
      s.style.setProperty('--ox', `${left + (i % cols) * (w + gap)}px`);
      s.style.setProperty('--oy', `${top + Math.floor(i / cols) * (h + gap)}px`);
    });
  }
  function toggleOverview(force) {
    const on = force !== undefined ? force : !root.classList.contains('overview');
    if (on) {
      layoutOverview();
      if (slides[cur]) leave(slides[cur]);
      slides.forEach((s, i) => s.classList.toggle('is-current', i === cur));
      runways.forEach((r) => r.draw(r.o.still || 9));
      root.classList.add('overview');
    } else {
      root.classList.remove('overview');
      const s = slides[cur];
      if (s) {
        s.classList.remove('is-active');
        void s.offsetWidth;
        if (!STATIC) prepare(s);
        s.classList.add('is-active');
        if (!STATIC) enter(s);
      }
    }
  }

  /* ------------------------------------------------------------ input */
  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key;
    if (root.classList.contains('overview')) {
      if (k === 'Escape' || k === 'o' || k === 'O' || k === 'Enter') { e.preventDefault(); toggleOverview(false); }
      else if (k === 'ArrowRight') { cur = Math.min(N - 1, cur + 1); slides.forEach((s, i) => s.classList.toggle('is-current', i === cur)); updateHud(); }
      else if (k === 'ArrowLeft') { cur = Math.max(0, cur - 1); slides.forEach((s, i) => s.classList.toggle('is-current', i === cur)); updateHud(); }
      return;
    }
    if (['ArrowRight', 'ArrowDown', 'PageDown', ' ', 'Enter'].includes(k)) { e.preventDefault(); next(); }
    else if (['ArrowLeft', 'ArrowUp', 'PageUp', 'Backspace'].includes(k)) { e.preventDefault(); prevSlide(); }
    else if (k === 'Home') { e.preventDefault(); go(0); }
    else if (k === 'End') { e.preventDefault(); go(N - 1); }
    else if (k === 'f' || k === 'F') toggleFullscreen();
    else if (k === 'l' || k === 'L') setLang(root.classList.contains('zh') ? 'en' : 'zh');
    else if (k === 'n' || k === 'N') root.classList.toggle('show-notes');
    else if (k === 'o' || k === 'O') toggleOverview(true);
    else if (k === 'Escape') root.classList.remove('show-notes');
  });

  function toggleFullscreen() {
    if (!document.fullscreenElement) (document.documentElement.requestFullscreen || (() => {})).call(document.documentElement);
    else document.exitFullscreen();
  }

  stage.addEventListener('click', (e) => {
    if (e.target.closest('.controls')) return;
    if (root.classList.contains('overview')) {
      const s = e.target.closest('.slide');
      if (!s) return;
      const i = slides.indexOf(s);
      root.classList.remove('overview');
      if (i === cur) {
        toggleOverview(false);
      } else {
        go(i);
      }
      return;
    }
    const r = stage.getBoundingClientRect();
    if (e.clientX - r.left < r.width * 0.3) prevSlide();
    else next();
  });

  let touchX = null;
  let touchY = null;
  viewport.addEventListener('touchstart', (e) => { touchX = e.touches[0].clientX; touchY = e.touches[0].clientY; }, { passive: true });
  viewport.addEventListener('touchend', (e) => {
    if (touchX === null) return;
    const dx = e.changedTouches[0].clientX - touchX;
    const dy = e.changedTouches[0].clientY - touchY;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) { if (dx < 0) next(); else prevSlide(); }
    touchX = null;
  });

  document.getElementById('btn-lang').addEventListener('click', (e) => { e.stopPropagation(); setLang(root.classList.contains('zh') ? 'en' : 'zh'); });
  document.getElementById('btn-notes').addEventListener('click', (e) => { e.stopPropagation(); root.classList.toggle('show-notes'); });
  document.getElementById('btn-grid').addEventListener('click', (e) => { e.stopPropagation(); toggleOverview(true); });
  document.getElementById('btn-fs').addEventListener('click', (e) => { e.stopPropagation(); toggleFullscreen(); });

  let idle = 0;
  function wake() {
    viewport.classList.add('show-ui');
    viewport.classList.remove('hide-cursor');
    clearTimeout(idle);
    idle = setTimeout(() => {
      viewport.classList.remove('show-ui');
      if (!root.classList.contains('overview')) viewport.classList.add('hide-cursor');
    }, 2400);
  }
  document.addEventListener('mousemove', wake);

  window.addEventListener('resize', fit);
  window.addEventListener('hashchange', () => {
    const n = parseInt(location.hash.slice(1), 10);
    if (!Number.isNaN(n)) go(n - 1);
  });

  /* ------------------------------------------------------------ print / export */
  function preparePrint(lang) {
    if (lang) setLang(lang);
    root.classList.add('print');
    slides.forEach((s, i) => {
      if (s._ctx) s._ctx.clear();
      finalize(s);
      s.classList.add('is-active');
      s.classList.remove('is-past');
      const key = s.dataset.chapter;
      if (key && !s.querySelector('.print-chrome')) {
        const pc = document.createElement('div');
        pc.className = 'print-chrome';
        pc.innerHTML = `<div class="brand"><span class="mark"></span><span>agent<span class="hy">-</span>tower</span><span class="sq"></span></div><div class="chapter">${chapterHTML(key)}</div><div class="counter"><b>${String(i + 1).padStart(2, '0')}</b> / ${String(N).padStart(2, '0')}</div>`;
        s.appendChild(pc);
      }
    });
    runways.forEach((r) => { r.stop(); r.k = 0; r.resize(); r.draw(r.o.still || 9); });
    particles.reset();
  }
  window.deck = { go, next, prev: prevSlide, setLang, preparePrint, get index() { return cur; }, count: N };

  /* ------------------------------------------------------------ boot */
  fit();
  setupPaths();
  const start = () => {
    root.classList.add('ready');
    const n = parseInt(location.hash.slice(1), 10);
    go(Number.isNaN(n) ? 0 : n - 1);
  };
  Promise.race([
    Promise.all([document.fonts ? document.fonts.ready : Promise.resolve()]),
    new Promise((r) => setTimeout(r, 1500)),
  ]).then(start);
})();
