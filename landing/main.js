// Weftcode landing page. Everything here is progressive: without this script (or with reduced motion)
// the page is already complete; the script only adds motion and the two small interactive pieces.
(() => {
  const root = document.documentElement;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const token = (name) => getComputedStyle(root).getPropertyValue(name).trim();
  const clamp01 = (v) => Math.min(1, Math.max(0, v));
  const smooth = (a, b, v) => { const t = clamp01((v - a) / (b - a)); return t * t * (3 - 2 * t); };
  const prefersReduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const finePointer = matchMedia('(pointer: fine)').matches;

  window.__weftReady = true;

  // Pieces that work with or without the animation library.
  initCopy();
  const nav = $('.nav');
  const onScroll = () => nav.classList.toggle('is-scrolled', window.scrollY > 40);
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();
  initWaves();
  const loom = initLoom();

  const { gsap, ScrollTrigger, Lenis } = window;
  splitHeads();
  if (!gsap || !ScrollTrigger) { root.classList.remove('js'); return; }
  gsap.registerPlugin(ScrollTrigger);

  // ── smooth scroll ──
  let lenis = null;
  if (!prefersReduced && Lenis) {
    lenis = new Lenis({ lerp: 0.085, smoothWheel: true });
    lenis.on('scroll', ScrollTrigger.update);
    gsap.ticker.add((time) => lenis.raf(time * 1000));
    gsap.ticker.lagSmoothing(0);
  }
  $$('a[href^="#"]').forEach((a) => a.addEventListener('click', (e) => {
    const id = a.getAttribute('href');
    const target = id.length > 1 && $(id);
    if (!target || !lenis) return;
    e.preventDefault();
    lenis.scrollTo(target, { offset: id === '#top' ? 0 : -10, duration: 1.6 });
  }));

  const mm = gsap.matchMedia();

  mm.add({ motion: '(prefers-reduced-motion: no-preference)', wide: '(min-width: 961px)' }, ({ conditions }) => {
    if (!conditions.motion) return;
    const wide = conditions.wide;

    heroIntro();
    heroScroll();
    progressSpine();
    if (finePointer) { cursorGlow(); magnetic(); }
    reveals();
    if (wide) { sortedPinned(); problemPinned(); condensePinned(); }
    else { sortedSimple(); problemSimple(); condenseSimple(); }
    cacheBars();
    ctaReveal();
  });

  // Reduced motion: nothing moves, the static page shows.
  mm.add('(prefers-reduced-motion: reduce)', () => { loom.setOrder(0); });

  // ───────────────────────── hero ─────────────────────────

  function heroIntro() {
    const tl = gsap.timeline({ defaults: { ease: 'expo.out' } });
    tl.from('.nav', { y: -30, autoAlpha: 0, duration: 1.2 }, 0.2)
      .from('.hero__mark', { scale: 0.3, rotate: -35, autoAlpha: 0, duration: 1.6 }, 0)
      .from('.hero__kicker', { y: 20, autoAlpha: 0, duration: 1 }, 0.1)
      .from('.hero__title .split-char', { yPercent: 115, rotate: 10, autoAlpha: 0, duration: 1.3, stagger: 0.022 }, 0.15)
      .from('.hero__lede', { y: 26, autoAlpha: 0, duration: 1.1 }, 0.65)
      .from('.hero__actions > *', { y: 26, autoAlpha: 0, duration: 1.1, stagger: 0.09 }, 0.75)
      .from('.hero__hint', { autoAlpha: 0, duration: 1 }, 1.2);
  }

  /** The hero holds while its threads straighten into the logo's three rows, then the caption lands. */
  function heroScroll() {
    const tl = gsap.timeline({
      scrollTrigger: {
        trigger: '.hero', start: 'top top', end: '+=120%', pin: true, scrub: true,
        onUpdate: (s) => loom.setOrder((s.progress - 0.15) / 0.65),
      },
    });
    tl.to('.hero__hint', { autoAlpha: 0, duration: 0.08, ease: 'none' }, 0)
      .to('.hero__inner', { yPercent: -16, scale: 0.94, autoAlpha: 0, duration: 0.4, ease: 'none' }, 0)
      .fromTo('.hero__woven', { autoAlpha: 0, y: 40 }, { autoAlpha: 1, y: 0, duration: 0.25, ease: 'power2.out' }, 0.7)
      .to({}, { duration: 0.1 });
  }

  /** Pin at the top, unless the block is taller than the screen: then pin once its bottom is in view, so nothing is cut off. */
  function fitStart(selector) {
    return $(selector).offsetHeight > window.innerHeight ? 'bottom bottom' : 'top top';
  }

  function textIn(selector) {
    gsap.from(selector, { y: 50, autoAlpha: 0, stagger: 0.12, duration: 1.2, ease: 'expo.out', scrollTrigger: { trigger: selector, start: 'top 85%' } });
  }

  function progressSpine() {
    gsap.to('.spine__fill', { scaleY: 1, ease: 'none', scrollTrigger: { trigger: document.body, start: 'top top', end: 'bottom bottom', scrub: 0.4 } });
  }

  function cursorGlow() {
    const glow = $('.glow-cursor');
    const x = gsap.quickTo(glow, 'x', { duration: 0.8, ease: 'power3' });
    const y = gsap.quickTo(glow, 'y', { duration: 0.8, ease: 'power3' });
    let shown = false;
    window.addEventListener('pointermove', (e) => {
      x(e.clientX); y(e.clientY);
      if (!shown) { shown = true; gsap.to(glow, { opacity: 1, duration: 1 }); }
    }, { passive: true });
  }

  function magnetic() {
    $$('[data-magnetic]').forEach((el) => {
      const x = gsap.quickTo(el, 'x', { duration: 0.6, ease: 'power3' });
      const y = gsap.quickTo(el, 'y', { duration: 0.6, ease: 'power3' });
      el.addEventListener('pointermove', (e) => {
        const r = el.getBoundingClientRect();
        x((e.clientX - (r.left + r.width / 2)) * 0.3);
        y((e.clientY - (r.top + r.height / 2)) * 0.4);
      });
      el.addEventListener('pointerleave', () => { gsap.to(el, { x: 0, y: 0, duration: 1, ease: 'elastic.out(1, 0.4)' }); });
    });
  }

  function reveals() {
    const items = $$('[data-reveal]');
    gsap.set(items, { autoAlpha: 0, y: 48 });
    ScrollTrigger.batch(items, {
      start: 'top 88%', once: true,
      onEnter: (batch) => gsap.to(batch, { autoAlpha: 1, y: 0, duration: 1.2, ease: 'expo.out', stagger: 0.09, overwrite: true }),
    });
  }

  // ───────────────────────── 2 · the history pile ─────────────────────────

  function problemPinned() {
    const blocks = $$('.blk');
    const first = 4; // the pile is never empty when the section arrives; the rest drop in as you scroll
    const later = blocks.slice(first);
    const call = $('.stack__call');
    const tl = gsap.timeline({
      scrollTrigger: {
        trigger: '.problem__pin', start: () => fitStart('.problem__pin'), end: '+=170%', pin: true, scrub: 0.8, invalidateOnRefresh: true,
        onUpdate: (s) => { call.textContent = `Call ${Math.max(first, Math.round(first + s.progress * (blocks.length - first)))}`; },
      },
    });
    textIn('.problem__text > *');
    call.textContent = `Call ${first}`;
    tl.fromTo('.stack__meter span', { scaleY: first / blocks.length }, { scaleY: 1, ease: 'none', duration: later.length * 0.3 }, 0)
      .from(later, { y: 50, scale: 0.92, autoAlpha: 0, rotateX: -40, transformOrigin: '50% 0%', stagger: 0.3, duration: 0.5, ease: 'back.out(1.6)' }, 0)
      .to('.stack', { boxShadow: `0 0 0 1px ${token('--c-violet-a55')}, 0 40px 120px -40px ${token('--c-violet-a55')}`, duration: 0.6 }, '>-0.3');
  }

  function problemSimple() {
    gsap.from('.blk', { y: 30, autoAlpha: 0, stagger: 0.06, duration: 0.8, ease: 'expo.out', scrollTrigger: { trigger: '.stack', start: 'top 80%' } });
  }

  // ───────────────────────── 3 · condensing a turn ─────────────────────────

  function condensePinned() {
    const lines = $$('.raw__lines span');
    const tl = gsap.timeline({ scrollTrigger: { trigger: '.condense__pin', start: () => fitStart('.condense__pin'), invalidateOnRefresh: true, end: '+=150%', pin: true, scrub: 0.8 } });
    textIn('.condense__text > *');
    tl.to(lines, { scaleX: 0.08, autoAlpha: 0.25, stagger: { each: 0.06, from: 'end' }, duration: 0.5, ease: 'power2.in' }, 0.5)
      .to('.raw', { scale: 0.9, autoAlpha: 0.35, duration: 0.6 }, 1.3)
      .fromTo('.entry', { autoAlpha: 0, y: 80, scale: 0.85 }, { autoAlpha: 1, y: 0, scale: 1, duration: 0.7, ease: 'expo.out', immediateRender: true }, 1.5)
      .from('.entry__body > *', { x: -24, autoAlpha: 0, stagger: 0.08, duration: 0.4 }, 1.7);
  }

  function condenseSimple() {
    gsap.from('.entry', { y: 40, autoAlpha: 0, duration: 1, ease: 'expo.out', scrollTrigger: { trigger: '.entry', start: 'top 85%' } });
  }

  // ───────────────────────── 4 · the cache bars ─────────────────────────

  function cacheBars() {
    gsap.from('.bar__fill', {
      scaleX: 0, stagger: 0.25, ease: 'power3.out',
      scrollTrigger: { trigger: '.bars', start: 'top 80%', end: 'center 45%', scrub: 0.8 },
    });
  }

  // ───────────────────────── 5 · the reply pulled apart ─────────────────────────

  /** Where an item would have to start to sit on top of the sentence it came from. */
  function offsetFrom(item, axis) {
    const src = $(`.s[data-src="${item.dataset.item}"]`);
    if (!src) return 0;
    const a = src.getBoundingClientRect();
    const b = item.getBoundingClientRect();
    const current = gsap.getProperty(item, axis);
    return axis === 'x' ? a.left - (b.left - current) : a.top - (b.top - current);
  }

  function sortedPinned() {
    const items = $$('.item');
    const tl = gsap.timeline({ scrollTrigger: { trigger: '.sorted__pin', start: () => fitStart('.sorted__pin'), end: '+=220%', pin: true, scrub: 1, invalidateOnRefresh: true } });
    textIn('.sorted__head > *');
    tl.from('.lane', { autoAlpha: 0.25, scale: 0.96, stagger: 0.08, duration: 0.6 }, 0.2)
      .fromTo('.s--drop', { textDecorationColor: 'transparent', color: token('--c-silver-2') }, { textDecorationColor: token('--c-violet'), color: token('--c-silver-3'), duration: 0.4 }, 0.5);
    items.forEach((item, i) => {
      const at = 0.5 + i * 0.32;
      const src = $(`.s[data-src="${item.dataset.item}"]`);
      tl.fromTo(src, { color: token('--c-silver-2') }, { color: token('--c-violet-bright'), duration: 0.15 }, at)
        .fromTo(item,
          { x: () => offsetFrom(item, 'x'), y: () => offsetFrom(item, 'y'), scale: 0.7, autoAlpha: 0, rotate: () => gsap.utils.random(-12, 12) },
          { x: 0, y: 0, scale: 1, autoAlpha: 1, rotate: 0, duration: 0.6, ease: 'power3.out' }, at)
        .to(src, { color: token('--c-silver-3'), duration: 0.2 }, at + 0.45);
    });
  }

  function sortedSimple() {
    gsap.from('.item', { y: 24, autoAlpha: 0, stagger: 0.08, duration: 0.8, ease: 'expo.out', scrollTrigger: { trigger: '.lanes', start: 'top 85%' } });
  }

  // ───────────────────────── 13 · install ─────────────────────────

  function ctaReveal() {
    gsap.from('.cta__head .split-char', {
      yPercent: 120, rotate: 12, autoAlpha: 0, stagger: 0.04, duration: 1.2, ease: 'expo.out',
      scrollTrigger: { trigger: '.cta', start: 'top 70%' },
    });
    gsap.from('.cta__mark', { rotate: -180, scale: 0.4, autoAlpha: 0, duration: 1.6, ease: 'expo.out', scrollTrigger: { trigger: '.cta', start: 'top 70%' } });
    gsap.fromTo('.cta__glow', { scale: 0.6, autoAlpha: 0.3 }, { scale: 1.1, autoAlpha: 1, ease: 'none', scrollTrigger: { trigger: '.cta', start: 'top bottom', end: 'center center', scrub: true } });
  }

  // ───────────────────────── helpers that don't need the library ─────────────────────────

  /** Splits a heading into words and letters for the entrance; screen readers keep the plain text. */
  function splitHeads() {
    $$('[data-split]').forEach((el) => {
      const text = el.textContent.trim();
      const hl = (el.dataset.hl || '').split(' ').filter(Boolean);
      const words = text.split(' ');
      const hlStart = hl.length ? words.findIndex((_, i) => hl.every((h, k) => words[i + k] === h)) : -1;
      const breakAt = el.dataset.break ? words.indexOf(el.dataset.break) : -1;
      el.setAttribute('aria-label', text);
      el.textContent = '';
      text.split(' ').forEach((word, i, all) => {
        const w = document.createElement('span');
        w.className = 'split-word' + (hlStart >= 0 && i >= hlStart && i < hlStart + hl.length ? ' is-hl' : '');
        w.setAttribute('aria-hidden', 'true');
        for (const ch of word) {
          const c = document.createElement('span');
          c.className = 'split-char';
          c.textContent = ch;
          w.append(c);
        }
        if (i === breakAt) el.append(document.createElement('br'));
        el.append(w);
        if (i < all.length - 1 && i + 1 !== breakAt) el.append(' ');
      });
      el.classList.add('is-split');
    });
  }

  function initCopy() {
    $$('[data-copy]').forEach((btn) => {
      const state = $('.cmd__state', btn);
      btn.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(btn.dataset.copy); state.textContent = 'Copied'; }
        catch { state.textContent = 'Select and copy'; }
        setTimeout(() => { state.textContent = 'Copy'; }, 1800);
      });
    });
  }

  // ───────────────────────── the loom ─────────────────────────

  /**
   * Weft threads drawn on a canvas. At order 0 they wander and part around the pointer; as order goes to 1
   * (the hero scrolling away) they straighten and gather into three bright rows with checks, like the logo.
   */
  /** Glowing wave ribbons: a sheet of lines drifting over a perspective, drawn on every .waves canvas. */
  function initWaves() {
    const rigs = $$('.waves').map((canvas) => ({ canvas, ctx: canvas.getContext('2d'), w: 0, h: 0, visible: true, band: canvas.classList.contains('waves--band') }));
    if (!rigs.length) return;
    const bright = token('--c-violet-bright');
    const deep = token('--c-violet');
    const LINES = 30;
    let time = 0;
    const size = (r) => {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      r.w = r.canvas.clientWidth; r.h = r.canvas.clientHeight;
      r.canvas.width = Math.round(r.w * dpr); r.canvas.height = Math.round(r.h * dpr);
      r.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    const draw = (r) => {
      const { ctx, w, h } = r;
      ctx.clearRect(0, 0, w, h);
      ctx.globalCompositeOperation = 'lighter';
      ctx.lineWidth = 1;
      for (let i = 0; i < LINES; i++) {
        const v = i / (LINES - 1);
        const amp = h * 0.11 * (0.35 + v);
        const base = h * (0.3 + 0.62 * Math.pow(v, 1.3));
        ctx.beginPath();
        for (let x = 0; x <= w + 14; x += 14) {
          const u = x / w;
          const swoop = r.band ? 0 : -h * 0.42 * Math.pow(Math.abs(u - 0.5) * 2, 2.4) * (1 - v * 0.45);
          const y = base + swoop + amp * Math.sin(u * 4.2 + time * 0.55 + v * 3.1) + amp * 0.4 * Math.sin(u * 9 - time * 0.4 + v * 5);
          if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = i % 4 === 0 ? bright : deep;
        ctx.globalAlpha = 0.12 + 0.5 * (1 - v) * (i % 4 === 0 ? 1 : 0.7);
        ctx.shadowColor = deep;
        ctx.shadowBlur = i % 4 === 0 ? 10 : 0;
        ctx.stroke();
      }
      ctx.shadowBlur = 0; ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
    };
    const io = new IntersectionObserver((entries) => entries.forEach((e) => { rigs.find((r) => r.canvas === e.target).visible = e.isIntersecting; }));
    rigs.forEach((r) => { size(r); io.observe(r.canvas); });
    window.addEventListener('resize', () => rigs.forEach((r) => { size(r); if (prefersReduced) draw(r); }));
    if (prefersReduced) { rigs.forEach(draw); return; }
    const loop = () => { time += 0.016; rigs.forEach((r) => { if (r.visible) draw(r); }); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  }

  function initLoom() {
    const canvas = $('.loom');
    const ctx = canvas?.getContext('2d');
    if (!ctx) return { setOrder() {} };
    const colors = { violet: token('--c-violet-bright'), deep: token('--c-violet'), silver: token('--c-silver-2'), faint: token('--c-silver-3') };
    const COUNT = 42;
    const STEP = 14;
    let w = 0, h = 0, dpr = 1;
    let order = 0, shownOrder = 0;
    let time = 0;
    const pointer = { x: -9999, y: -9999, tx: -9999, ty: -9999, nx: 0.5, ny: 0.5 };
    let isVisible = true;
    let frame = 0;

    const rand = mulberry(7);
    const threads = Array.from({ length: COUNT }, (_, i) => ({
      i,
      amp: 26 + rand() * 70,
      freq: 0.0025 + rand() * 0.0045,
      speed: 0.25 + rand() * 0.6,
      phase: rand() * Math.PI * 2,
      phase2: rand() * Math.PI * 2,
      width: 0.8 + rand() * 1.1,
      alpha: 0.22 + rand() * 0.4,
      color: i % 3 === 0 ? 'violet' : i % 7 === 0 ? 'deep' : 'silver',
      row: i % 3,
      spread: Math.floor(i / 3) - (COUNT / 3 - 1) / 2,
    }));

    const resize = () => {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      w = canvas.clientWidth; h = canvas.clientHeight;
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (prefersReduced) draw();
    };

    const draw = () => {
      ctx.clearRect(0, 0, w, h);
      const o = shownOrder;
      const loose = Math.pow(1 - o, 1.6);
      const cx = w / 2, cy = h / 2;
      const gap = Math.min(h * 0.11, 84);
      const rowLeft = cx - Math.min(w * 0.22, 220), rowRight = cx + Math.min(w * 0.3, 300);
      const parallaxY = (pointer.ny - 0.5) * 26 * loose;

      // warp: faint vertical threads, shifted a little by the pointer
      ctx.globalCompositeOperation = 'source-over';
      ctx.strokeStyle = colors.faint;
      ctx.globalAlpha = 0.05 * loose;
      ctx.lineWidth = 1;
      const shift = (pointer.nx - 0.5) * 30;
      for (let x = (shift % 46) - 46; x < w + 46; x += 46) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }

      ctx.globalCompositeOperation = 'lighter';
      ctx.lineCap = 'round';
      const xFrom = -40 + (rowLeft + 40) * o;
      const xTo = w + 40 - (w + 40 - rowRight) * o;
      for (const t of threads) {
        const baseY = h * (0.06 + 0.88 * (t.i / (COUNT - 1))) + parallaxY * (t.i / COUNT - 0.5) * 2;
        const rowY = cy + (t.row - 1) * gap + t.spread * 1.6;
        const y0 = baseY + (rowY - baseY) * smooth(0, 0.85, o);
        const amp = t.amp * loose;
        ctx.beginPath();
        for (let x = xFrom; x <= xTo + STEP; x += STEP) {
          let y = y0 + amp * Math.sin(x * t.freq + time * t.speed + t.phase) + amp * 0.35 * Math.sin(x * t.freq * 2.7 - time * 0.6 + t.phase2);
          const dx = x - pointer.x, dy = y - pointer.y;
          const dist = Math.hypot(dx, dy);
          const radius = 150;
          if (dist < radius) y += Math.sign(dy || 1) * (radius - dist) * 0.42 * loose;
          if (x === xFrom) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = colors[t.color];
        ctx.globalAlpha = t.alpha * (0.55 + 0.45 * o) * (o > 0.9 ? 0.6 : 1);
        ctx.lineWidth = t.width + o * 2.2;
        ctx.shadowColor = colors.deep;
        ctx.shadowBlur = 16 * smooth(0.45, 1, o);
        ctx.stroke();
      }

      ctx.shadowBlur = 0;
      // the logo's checks, drawn in as the rows settle
      const checkAlpha = smooth(0.6, 1, o);
      if (checkAlpha > 0) {
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = checkAlpha;
        ctx.strokeStyle = colors.violet;
        ctx.lineWidth = 12;
        ctx.lineJoin = 'round';
        ctx.shadowColor = colors.deep;
        ctx.shadowBlur = 30;
        const s = gap * 0.32;
        for (let r = 0; r < 3; r++) {
          const y = cy + (r - 1) * gap;
          const x = rowLeft - s * 2.4;
          ctx.beginPath();
          ctx.moveTo(x - s, y);
          ctx.lineTo(x - s * 0.25, y + s * 0.75);
          ctx.lineTo(x + s * 1.1, y - s * 0.9);
          ctx.stroke();
        }
      }
      ctx.shadowBlur = 0;
      ctx.globalAlpha = 1;
    };

    const loop = () => {
      frame = 0;
      if (!isVisible) return;
      time += 0.016;
      pointer.x += (pointer.tx - pointer.x) * 0.08;
      pointer.y += (pointer.ty - pointer.y) * 0.08;
      shownOrder += (order - shownOrder) * 0.12;
      draw();
      frame = requestAnimationFrame(loop);
    };
    const start = () => { if (!frame && !prefersReduced) frame = requestAnimationFrame(loop); };

    window.addEventListener('resize', resize);
    resize();
    if (prefersReduced) draw();
    else {
      window.addEventListener('pointermove', (e) => {
        const r = canvas.getBoundingClientRect();
        pointer.tx = e.clientX - r.left; pointer.ty = e.clientY - r.top;
        if (pointer.x < -1000) { pointer.x = pointer.tx; pointer.y = pointer.ty; }
        pointer.nx = e.clientX / window.innerWidth; pointer.ny = e.clientY / window.innerHeight;
      }, { passive: true });
      new IntersectionObserver(([entry]) => { isVisible = entry.isIntersecting; if (isVisible) start(); }).observe(canvas);
      start();
    }
    return { setOrder(v) { order = clamp01(v); } };
  }

  /** Small seeded random, so the threads look the same on every visit. */
  function mulberry(seed) {
    return () => {
      seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
})();
