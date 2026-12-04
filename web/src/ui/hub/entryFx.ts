// 进入管家的入场特效（穿越 + 点亮）。由 modeTransition.ts 在 View Transition 回调里、新画面挂好后调用。
//   0–0.8s  穿越：星流以核心为消失点冲出，旧画面迎面穿过（CSS：::view-transition-old），随后刹停；
//   0.8–1.3s 星流反向被吸回核心，接上四周光丝汇聚；
//   1.3s    点亮：核心炸开，三道冲击波带出点阵网格；核心拉成横条、落成输入框；
//   之后    输入框亮边绕一圈、占位文字逐字打出、发送键弹出；标题对焦浮现，胶囊扫光。
// 星流、光丝、辉光、冲击波、点阵画在同一张 canvas 上（一个 rAF 循环，光丝与辉光用预渲染的贴图，不逐帧建渐变）；
// 核心与界面元素走 WAAPI。叠层带 view-transition-name，绘在过渡快照之上。样式见 modeTransition.css。
// 手机（窄屏或粗指针）：canvas 分辨率上限 1.5 倍、过渡快照不做模糊（CSS）、入场期间关掉输入框与胶囊的毛玻璃。
const EASE_OUT = 'cubic-bezier(.16, 1, .3, 1)';
const EASE_IO = 'cubic-bezier(.7, 0, .2, 1)';
const SPRING = 'cubic-bezier(.2, .9, .25, 1.18)';
/** 核心点亮时刻（相对调用时） */
const T_ARRIVE = 1300;
/** 整段结束、清理叠层的时刻 */
const TOTAL = 3300;
/** 与 modeTransition.css 里的手机媒体查询一致 */
const LITE_QUERY = '(max-width: 760px), (pointer: coarse)';

let registered = false;
function registerProps() {
  if (registered) return;
  registered = true;
  try { CSS.registerProperty({ name: '--cz-hx-a', syntax: '<angle>', inherits: false, initialValue: '0deg' }); } catch { /* 已注册 */ }
}

function cssVar(name: string) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function centerOf(el: Element | null) {
  if (!el) return { x: innerWidth / 2, y: innerHeight * 0.42 };
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

function anim(el: Element | null, frames: Keyframe[], o: KeyframeAnimationOptions) {
  return el ? el.animate(frames, { fill: 'both', ...o }) : null;
}

/** CSS cubic-bezier(x1,y1,x2,y2) 的 JS 版，供 canvas 上的冲击波、点阵沿用原来的缓动 */
function bezier(x1: number, y1: number, x2: number, y2: number) {
  const f = (a: number, b: number, t: number) => 3 * a * t * (1 - t) ** 2 + 3 * b * t * t * (1 - t) + t ** 3;
  return (x: number) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let lo = 0, hi = 1, t = x;
    for (let i = 0; i < 20; i++) {
      t = (lo + hi) / 2;
      if (f(x1, x2, t) < x) lo = t; else hi = t;
    }
    return f(y1, y2, t);
  };
}

/** 按关键帧（offset 升序）线性插值 */
function lerpFrames(frames: number[][], p: number): number[] {
  for (let i = 1; i < frames.length; i++) {
    const a = frames[i - 1], b = frames[i];
    if (p <= b[0]) {
      const k = (p - a[0]) / (b[0] - a[0] || 1);
      return a.map((v, j) => v + (b[j] - v) * k);
    }
  }
  return frames[frames.length - 1];
}

type RGB = [number, number, number];
function rgbOf(c: string, fallback: RGB): RGB {
  const m = /^#([0-9a-f]{6})$/i.exec(c);
  if (!m) return fallback;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const mix = (a: RGB, b: RGB, wa: number) => `rgb(${a.map((v, i) => Math.round(v * wa + b[i] * (1 - wa))).join(',')})`;

/** 光丝贴图：从左（透明）到右（实色）的横条，按光丝长度和粗细拉伸绘制 */
function streakSprite(color: string) {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 4;
  const x = c.getContext('2d')!;
  const g = x.createLinearGradient(0, 0, 128, 0);
  g.addColorStop(0, 'rgba(0,0,0,0)');
  g.addColorStop(1, color);
  x.fillStyle = g;
  x.fillRect(0, 0, 128, 4);
  return c;
}

/** 辉光贴图：中心实色向外透明的圆 */
function bloomSprite(color: string) {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const x = c.getContext('2d')!;
  const g = x.createRadialGradient(64, 64, 0, 64, 64, 64);
  g.addColorStop(0, color);
  g.addColorStop(1, 'rgba(0,0,0,0)');
  x.fillStyle = g;
  x.fillRect(0, 0, 128, 128);
  return c;
}

/** 新画面（.cz-hub）已挂好后调用；返回取消函数（立即收尾、移除叠层） */
export function playHubEntry(stage: HTMLElement): () => void {
  registerProps();
  const light = document.documentElement.dataset.theme === 'light';
  const glow = cssVar('--dot-attention') || '#ff8a3d';
  const ink = cssVar('--text') || '#fff';
  const glowRgb = rgbOf(glow, [255, 138, 61]);
  const inkRgb = rgbOf(ink, light ? [29, 28, 26] : [236, 233, 229]);
  const lite = matchMedia(LITE_QUERY).matches;
  // 小屏（手机）粒子减量，保帧率
  const density = Math.min(1, Math.max(0.4, (innerWidth * innerHeight) / (1280 * 800)));
  const W = innerWidth, H = innerHeight;

  const layer = document.createElement('div');
  layer.className = 'cz-hx-layer';
  layer.setAttribute('aria-hidden', 'true');
  const dpr = Math.min(devicePixelRatio || 1, lite ? 1.5 : 2);
  const canvas = document.createElement('canvas');
  canvas.className = 'cz-hx-canvas';
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  layer.appendChild(canvas);
  const ctx = canvas.getContext('2d')!;
  document.body.appendChild(layer);

  const title = stage.querySelector('.cz-hub-empty__title');
  const sub = stage.querySelector('.cz-hub-empty__text');
  const composer = stage.querySelector<HTMLElement>('.cz-hub-composer');
  const input = stage.querySelector<HTMLTextAreaElement>('.cz-hub-composer__input');
  const send = stage.querySelector('.cz-hub-send');
  const capsule = stage.querySelector('.cz-hub-capsule');
  const top = stage.querySelector('.cz-hub__top');
  const flowKids = Array.from(stage.querySelectorAll('.cz-hub-flow:not(.cz-hub-flow--empty) > *'));
  const core = centerOf(title ?? stage.querySelector('.cz-hub-flow'));
  // 手机上毛玻璃叠在过渡快照与输入框展开动画之上很贵；入场期间关掉（背后是空白底色，看不出差别）
  if (lite) stage.classList.add('cz-hx-entering');

  const running: Animation[] = [];
  const push = (a: Animation | null) => { if (a) running.push(a); return a; };
  const timers: number[] = [];
  let raf = 0;
  let killed = false;
  let restorePlaceholder: (() => void) | undefined;

  // ── 0) 星流：冲出 → 刹停 → 反向吸回核心 ──
  type S = { x: number; y: number; z: number; pz: number; w: number; warm: boolean };
  const spread = Math.max(W, H);
  const reseed = (s: S) => { s.x = (Math.random() - .5) * spread * 1.6; s.y = (Math.random() - .5) * spread * 1.6; };
  const stars: S[] = Array.from({ length: Math.round(340 * density) }, () => {
    const z = 0.3 + Math.random() * 1.7;
    const s = { x: 0, y: 0, z, pz: z, w: .5 + Math.random() * 1.5, warm: Math.random() > .55 };
    reseed(s);
    return s;
  });
  // 速度：0–460 加速冲出，460–720 刹停，720–1150 反向加速吸回
  const speedAt = (t: number) => {
    if (t < 460) return 0.0004 + (t / 460) ** 2 * 0.0044;
    if (t < 720) return 0.0048 * (1 - (t - 460) / 260) ** 2;
    return -0.0036 * Math.min(1, (t - 720) / 430) ** 2;
  };
  const T_STARS = 1240;

  // ── 光丝向核心汇聚（接在星流吸回之后） ──
  type P = { a: number; d0: number; t0: number; dur: number; w: number; warm: boolean };
  const diag = Math.hypot(W, H);
  const ps: P[] = Array.from({ length: Math.round(170 * density) }, () => ({
    a: Math.random() * Math.PI * 2,
    d0: diag * (0.32 + Math.random() * 0.4),
    t0: 560 + Math.random() * 340,
    dur: 420 + Math.random() * 160,
    w: 0.6 + Math.random() * 1.6,
    warm: Math.random() <= 0.7,
  }));
  const streakGlow = streakSprite(glow);
  const streakInk = streakSprite(ink);
  const bloomImg = bloomSprite(glow);
  const T_BLOOM_END = T_ARRIVE + 560;

  // ── 冲击波与点阵（原为 DOM 宽高 / mask 动画，逐帧重绘大面积；改画在 canvas 上，缓动与关键帧不变） ──
  const ringBase = Math.min(720, Math.max(W, H) * 0.9);
  const ringEase = bezier(.1, .6, .3, 1);
  const ringColor = mix(glowRgb, inkRgb, .75);
  const rings = [0, 1, 2].map((i) => ({
    t0: T_ARRIVE + i * 110,
    dur: 1000 + i * 160,
    // [offset, 直径, 不透明度]
    frames: [[0, 8, 0], [.08, 40, .9], [.6, ringBase + i * 160, .25], [1, ringBase * 1.25 + i * 200, 0]],
  }));
  const gridEase = bezier(.15, .6, .35, 1);
  const gridFrames = [[0, 0, 0], [.15, 120, light ? .55 : .7], [1, diag, 0]];
  const GRID_DUR = 1500;
  const gridColor = mix(glowRgb, inkRgb, .7);
  const CELL = 22;
  // 点阵原点与原 background-position 一致：格子从核心起排，点在格子中心
  const gx0 = core.x + CELL / 2 - Math.ceil((core.x + CELL / 2) / CELL) * CELL;
  const gy0 = core.y + CELL / 2 - Math.ceil((core.y + CELL / 2) / CELL) * CELL;
  const GRID_BUCKETS = 6;
  const T_FX_END = Math.max(T_STARS, T_BLOOM_END, ...rings.map((r) => r.t0 + r.dur), T_ARRIVE + GRID_DUR);

  const drawStars = (t: number, dt: number) => {
    const v = speedAt(t) * dt;
    ctx.globalCompositeOperation = light ? 'source-over' : 'lighter';
    ctx.lineCap = 'round';
    const fade = Math.min(1, t / 120) * (t < 900 ? 1 : Math.max(0, 1 - (t - 900) / 320));
    for (const st of stars) {
      st.pz = st.z;
      st.z -= v * 1.6;
      if (st.z <= 0.04 || st.z > 2.2) { st.z = st.pz = st.z <= 0.04 ? 2 : 0.3; reseed(st); continue; }
      const sx = core.x + st.x / st.z * 0.5, sy = core.y + st.y / st.z * 0.5;
      const px = core.x + st.x / st.pz * 0.5, py = core.y + st.y / st.pz * 0.5;
      const near = Math.min(1, 0.4 / st.z);
      ctx.globalAlpha = fade * (light ? 0.55 : 0.85) * (0.3 + near * 0.7);
      ctx.strokeStyle = st.warm ? glow : ink;
      ctx.lineWidth = st.w * (0.5 + near * 1.6);
      ctx.beginPath();
      ctx.moveTo(px, py);
      ctx.lineTo(sx, sy);
      ctx.stroke();
    }
  };

  const drawStreaks = (t: number) => {
    ctx.globalCompositeOperation = light ? 'source-over' : 'lighter';
    for (const p of ps) {
      const k = (t - p.t0) / p.dur;
      if (k <= 0 || k >= 1) continue;
      const d = p.d0 * (1 - k * k * k); // 越近越快
      const dTail = p.d0 * (1 - Math.max(0, k - 0.16) ** 3);
      const len = dTail - d;
      if (len < 0.5) continue;
      const cos = Math.cos(p.a), sin = Math.sin(p.a);
      // 局部 x 轴从尾指向头（朝核心），贴图左透明右实色
      ctx.setTransform(-cos * dpr, -sin * dpr, sin * dpr, -cos * dpr, (core.x + cos * dTail) * dpr, (core.y + sin * dTail) * dpr);
      ctx.globalAlpha = Math.min(1, k * 3) * (light ? 0.7 : 0.9);
      ctx.drawImage(p.warm ? streakGlow : streakInk, 0, -p.w / 2, len, p.w);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // 汇聚处的辉光
    const bloom = Math.max(0, 1 - Math.abs(t - T_ARRIVE) / 380);
    if (bloom > 0) {
      ctx.globalAlpha = bloom * (light ? 0.25 : 0.5);
      ctx.drawImage(bloomImg, core.x - 260, core.y - 260, 520, 520);
    }
  };

  const drawRings = (t: number) => {
    ctx.globalCompositeOperation = 'source-over';
    for (const r of rings) {
      const k = (t - r.t0) / r.dur;
      if (k <= 0 || k >= 1) continue;
      const [, size, op] = lerpFrames(r.frames, ringEase(k));
      if (op <= 0.005) continue;
      const rad = size / 2;
      ctx.beginPath();
      ctx.arc(core.x, core.y, rad, 0, Math.PI * 2);
      // 外发光两层宽描边 + 一道细线，替代原来的 box-shadow 内外辉光
      ctx.strokeStyle = glow;
      ctx.globalAlpha = op * 0.07;
      ctx.lineWidth = 10;
      ctx.stroke();
      ctx.globalAlpha = op * 0.16;
      ctx.lineWidth = 4;
      ctx.stroke();
      ctx.strokeStyle = ringColor;
      ctx.globalAlpha = op;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
  };

  const gridPaths: Path2D[] = [];
  const drawGrid = (t: number) => {
    const k = (t - T_ARRIVE) / GRID_DUR;
    if (k <= 0 || k >= 1) return;
    const [, r, op] = lerpFrames(gridFrames, gridEase(k));
    if (op <= 0.005 || r <= 0) return;
    const inner = Math.max(0, r - 160), peak = r - 20;
    for (let b = 0; b < GRID_BUCKETS; b++) gridPaths[b] = new Path2D();
    const y0 = gy0 + Math.max(0, Math.floor((core.y - r - gy0) / CELL)) * CELL;
    const y1 = Math.min(H + CELL, core.y + r);
    for (let y = y0; y <= y1; y += CELL) {
      const dy = y - core.y;
      if (Math.abs(dy) > r) continue;
      const half = Math.sqrt(r * r - dy * dy);
      const xs = gx0 + Math.max(0, Math.floor((core.x - half - gx0) / CELL)) * CELL;
      const xe = Math.min(W + CELL, core.x + half);
      for (let x = xs; x <= xe; x += CELL) {
        const d = Math.hypot(x - core.x, dy);
        if (d <= inner || d >= r) continue;
        // 与原 mask 一致：r-160 处透明 → r-20 处实 → r 处透明
        const m = d < peak ? (d - inner) / Math.max(1, peak - inner) : (r - d) / 20;
        const b = Math.min(GRID_BUCKETS - 1, Math.floor(m * GRID_BUCKETS));
        if (b < 0) continue;
        gridPaths[b].moveTo(x + 1.3, y);
        gridPaths[b].arc(x, y, 1.3, 0, Math.PI * 2);
      }
    }
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = gridColor;
    for (let b = 0; b < GRID_BUCKETS; b++) {
      ctx.globalAlpha = op * ((b + 0.5) / GRID_BUCKETS);
      ctx.fill(gridPaths[b]);
    }
  };

  const s0 = performance.now();
  let last = s0;
  const draw = (now: number) => {
    if (killed) return;
    const t = now - s0;
    const dt = Math.min(40, now - last);
    last = now;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, W, H);
    if (t < T_FX_END) {
      if (t >= T_ARRIVE) { drawGrid(t); drawRings(t); }
      if (t < T_STARS) drawStars(t, dt);
      if (t < T_BLOOM_END) drawStreaks(t);
      ctx.globalAlpha = 1;
      raf = requestAnimationFrame(draw);
    }
  };
  raf = requestAnimationFrame(draw);

  // ── 1) 核心 ──
  const orb = document.createElement('div');
  orb.className = 'cz-hx-orb';
  orb.style.left = `${core.x}px`;
  orb.style.top = `${core.y}px`;
  layer.appendChild(orb);
  push(anim(orb, [
    { transform: 'translate(-50%,-50%) scale(0)', opacity: 0 },
    { transform: 'translate(-50%,-50%) scale(.35)', opacity: 1, offset: .55 },
    { transform: 'translate(-50%,-50%) scale(1.9)', opacity: 1, offset: .8 },
    { transform: 'translate(-50%,-50%) scale(1)', opacity: 1 },
  ], { duration: T_ARRIVE + 220, easing: 'ease-out' }));

  // ── 2) 核心拉成横条、落成输入框；输入框亮边绕一圈、占位文字逐字打出、发送键弹出 ──
  const T_LAND = T_ARRIVE + 300;
  const LAND = 700;
  const T_DOCK = T_LAND + LAND * 0.78;
  if (composer) {
    const c = composer.getBoundingClientRect();
    const rad = getComputedStyle(composer).borderTopLeftRadius || '16px';
    const at = (o: number, f: Partial<Record<string, string | number>>) => ({
      left: `${c.left + c.width / 2}px`, top: `${c.top + c.height / 2}px`, transform: 'translate(-50%,-50%)', ...f, offset: o,
    });
    push(anim(orb, [
      { left: `${core.x}px`, top: `${core.y}px`, width: '22px', height: '22px', borderRadius: '999px', opacity: 1, transform: 'translate(-50%,-50%)', offset: 0 },
      { left: `${core.x}px`, top: `${core.y + 40}px`, width: '90px', height: '8px', borderRadius: '999px', opacity: 1, transform: 'translate(-50%,-50%)', offset: .32 },
      at(.78, { width: `${c.width}px`, height: '8px', borderRadius: '999px', opacity: 1 }),
      at(1, { width: `${c.width}px`, height: '2px', borderRadius: '999px', opacity: 0 }),
    ], { duration: LAND, delay: T_LAND, easing: EASE_IO, fill: 'forwards' }));
    // 横条落在输入框位置时向上下展开成框
    push(anim(composer, [
      { opacity: 0, clipPath: `inset(50% 0 50% 0 round ${rad})`, transform: 'scale(1.02)' },
      { opacity: 1, clipPath: `inset(0 0 0 0 round ${rad})`, transform: 'none' },
    ], { duration: 480, delay: T_DOCK, easing: EASE_OUT }));
    composer.classList.add('cz-hx-lit');
    push(anim(composer, [{ '--cz-hx-a': '0deg' }, { '--cz-hx-a': '360deg' }], { duration: 1200, delay: T_DOCK + 120, easing: 'cubic-bezier(.3,.1,.3,1)', fill: 'none' }));
    push(anim(composer, [
      { boxShadow: `0 0 0 1px ${glow}, 0 0 36px -4px ${glow}` },
      { boxShadow: `0 0 0 1px transparent, 0 0 0 0 transparent` },
    ], { duration: 1400, delay: T_DOCK, easing: 'ease-out', composite: 'add', fill: 'none' }));
  }
  hideUntil(send, [
    { opacity: 0, transform: 'scale(.4) rotate(-90deg)' },
    { opacity: 1, transform: 'none' },
  ], { duration: 520, delay: T_DOCK + 420, easing: SPRING });
  if (input) {
    // 占位文字逐字打出
    const text = input.placeholder;
    input.placeholder = '';
    const step = Math.max(28, Math.min(60, 520 / Math.max(1, text.length)));
    for (let i = 1; i <= text.length; i++) {
      timers.push(window.setTimeout(() => { input.placeholder = text.slice(0, i); }, T_DOCK + 260 + i * step));
    }
    timers.push(window.setTimeout(() => { input.placeholder = text; }, TOTAL));
    restorePlaceholder = () => { input.placeholder = text; };
  }

  // ── 3) 标题对焦浮现、副标题、会话流、顶栏胶囊 ──
  hideUntil(title, [
    { opacity: 0, letterSpacing: '.9em', filter: 'blur(16px)', transform: 'scale(1.08)' },
    { opacity: 1, letterSpacing: 'normal', filter: 'blur(0)', transform: 'none' },
  ], { duration: 900, delay: T_ARRIVE + 120, easing: EASE_OUT });
  hideUntil(sub, [{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], { duration: 600, delay: T_ARRIVE + 520, easing: EASE_OUT });
  flowKids.forEach((k, i) => hideUntil(k, [
    { opacity: 0, transform: 'translateY(22px) scale(.98)', filter: 'blur(6px)' },
    { opacity: 1, transform: 'none', filter: 'blur(0)' },
  ], { duration: 640, delay: T_ARRIVE + 140 + Math.min(i, 8) * 55, easing: EASE_OUT }));
  hideUntil(top, [{ opacity: 0 }, { opacity: 1 }], { duration: 500, delay: T_ARRIVE + 300, easing: 'ease-out' });
  hideUntil(capsule, [
    { opacity: 0, transform: 'translateX(28px) scale(.9)' },
    { opacity: 1, transform: 'none' },
  ], { duration: 620, delay: T_ARRIVE + 700, easing: SPRING });
  capsule?.classList.add('cz-hx-shine');

  const timer = window.setTimeout(cleanup, TOTAL);
  function hideUntil(el: Element | null, frames: Keyframe[], o: KeyframeAnimationOptions) {
    return push(anim(el, frames, o));
  }
  function cleanup() {
    if (killed) return;
    killed = true;
    cancelAnimationFrame(raf);
    clearTimeout(timer);
    timers.forEach(clearTimeout);
    restorePlaceholder?.();
    for (const a of running) { try { a.cancel(); } catch { /* 元素已卸载 */ } }
    composer?.classList.remove('cz-hx-lit');
    capsule?.classList.remove('cz-hx-shine');
    stage.classList.remove('cz-hx-entering');
    layer.remove();
  }
  return cleanup;
}
