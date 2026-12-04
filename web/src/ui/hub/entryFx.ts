// 进入管家的入场特效（穿越 + 点亮）。由 modeTransition.ts 在 View Transition 回调里、新画面挂好后调用。
//   0–0.8s  穿越：星流以核心为消失点冲出，旧画面迎面穿过（CSS：::view-transition-old），随后刹停；
//   0.8–1.3s 星流反向被吸回核心，接上四周光丝汇聚；
//   1.3s    点亮：核心炸开，三道冲击波带出点阵网格；核心拉成横条、落成输入框；
//   之后    输入框亮边绕一圈、占位文字逐字打出、发送键弹出；标题对焦浮现，胶囊扫光。
// 全部 WAAPI + 两张 canvas；叠层带 view-transition-name，绘在过渡快照之上。样式见 modeTransition.css。
const EASE_OUT = 'cubic-bezier(.16, 1, .3, 1)';
const EASE_IO = 'cubic-bezier(.7, 0, .2, 1)';
const SPRING = 'cubic-bezier(.2, .9, .25, 1.18)';
/** 核心点亮时刻（相对调用时） */
const T_ARRIVE = 1300;
/** 整段结束、清理叠层的时刻 */
const TOTAL = 3300;

let registered = false;
function registerProps() {
  if (registered) return;
  registered = true;
  const reg = (name: string, syntax: string, initialValue: string) => {
    try { CSS.registerProperty({ name, syntax, inherits: false, initialValue }); } catch { /* 已注册 */ }
  };
  reg('--cz-hx-r', '<length>', '0px');
  reg('--cz-hx-a', '<angle>', '0deg');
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

/** 新画面（.cz-hub）已挂好后调用；返回取消函数（立即收尾、移除叠层） */
export function playHubEntry(stage: HTMLElement): () => void {
  registerProps();
  const light = document.documentElement.dataset.theme === 'light';
  const glow = cssVar('--dot-attention') || '#ff8a3d';
  const ink = cssVar('--text') || '#fff';
  // 小屏（手机）粒子减量，保帧率
  const density = Math.min(1, Math.max(0.4, (innerWidth * innerHeight) / (1280 * 800)));

  const layer = document.createElement('div');
  layer.className = 'cz-hx-layer';
  layer.setAttribute('aria-hidden', 'true');
  const dpr = Math.min(devicePixelRatio || 1, 2);
  const mkCanvas = () => {
    const c = document.createElement('canvas');
    c.className = 'cz-hx-canvas';
    c.width = innerWidth * dpr;
    c.height = innerHeight * dpr;
    layer.appendChild(c);
    const ctx = c.getContext('2d')!;
    ctx.scale(dpr, dpr);
    return ctx;
  };
  const ctxStars = mkCanvas();
  const ctx = mkCanvas();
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

  const running: Animation[] = [];
  const push = (a: Animation | null) => { if (a) running.push(a); return a; };
  const timers: number[] = [];
  let rafStars = 0;
  let raf = 0;
  let killed = false;
  let restorePlaceholder: (() => void) | undefined;

  // ── 0) 穿越：星流冲出 → 刹停 → 反向吸回核心 ──
  type S = { x: number; y: number; z: number; pz: number; w: number; warm: boolean };
  const spread = Math.max(innerWidth, innerHeight);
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
  const s0 = performance.now();
  let last = s0;
  const drawStars = (now: number) => {
    if (killed) return;
    const t = now - s0;
    const dt = Math.min(40, now - last);
    last = now;
    const v = speedAt(t) * dt;
    ctxStars.clearRect(0, 0, innerWidth, innerHeight);
    ctxStars.globalCompositeOperation = light ? 'source-over' : 'lighter';
    ctxStars.lineCap = 'round';
    const fade = Math.min(1, t / 120) * (t < 900 ? 1 : Math.max(0, 1 - (t - 900) / 320));
    for (const st of stars) {
      st.pz = st.z;
      st.z -= v * 1.6;
      if (st.z <= 0.04 || st.z > 2.2) { st.z = st.pz = st.z <= 0.04 ? 2 : 0.3; reseed(st); continue; }
      const sx = core.x + st.x / st.z * 0.5, sy = core.y + st.y / st.z * 0.5;
      const px = core.x + st.x / st.pz * 0.5, py = core.y + st.y / st.pz * 0.5;
      const near = Math.min(1, 0.4 / st.z);
      ctxStars.globalAlpha = fade * (light ? 0.55 : 0.85) * (0.3 + near * 0.7);
      ctxStars.strokeStyle = st.warm ? glow : ink;
      ctxStars.lineWidth = st.w * (0.5 + near * 1.6);
      ctxStars.beginPath();
      ctxStars.moveTo(px, py);
      ctxStars.lineTo(sx, sy);
      ctxStars.stroke();
    }
    ctxStars.globalAlpha = 1;
    if (t < 1240) rafStars = requestAnimationFrame(drawStars);
    else ctxStars.clearRect(0, 0, innerWidth, innerHeight);
  };
  rafStars = requestAnimationFrame(drawStars);

  // ── 1) 核心、冲击波、点阵 ──
  const orb = document.createElement('div');
  orb.className = 'cz-hx-orb';
  orb.style.left = `${core.x}px`;
  orb.style.top = `${core.y}px`;
  layer.appendChild(orb);
  const grid = document.createElement('div');
  grid.className = 'cz-hx-grid';
  grid.style.setProperty('--cx', `${core.x}px`);
  grid.style.setProperty('--cy', `${core.y}px`);
  layer.appendChild(grid);
  const ringBase = Math.min(720, Math.max(innerWidth, innerHeight) * 0.9);
  const rings = [0, 1, 2].map(() => {
    const r = document.createElement('div');
    r.className = 'cz-hx-shock';
    r.style.left = `${core.x}px`;
    r.style.top = `${core.y}px`;
    layer.appendChild(r);
    return r;
  });
  push(anim(orb, [
    { transform: 'translate(-50%,-50%) scale(0)', opacity: 0 },
    { transform: 'translate(-50%,-50%) scale(.35)', opacity: 1, offset: .55 },
    { transform: 'translate(-50%,-50%) scale(1.9)', opacity: 1, offset: .8 },
    { transform: 'translate(-50%,-50%) scale(1)', opacity: 1 },
  ], { duration: T_ARRIVE + 220, easing: 'ease-out' }));
  // 改宽高而不是 scale：圈线保持细
  rings.forEach((r, i) => push(anim(r, [
    { width: '8px', height: '8px', opacity: 0 },
    { width: '40px', height: '40px', opacity: .9, offset: .08 },
    { width: `${ringBase + i * 160}px`, height: `${ringBase + i * 160}px`, opacity: .25, offset: .6 },
    { width: `${ringBase * 1.25 + i * 200}px`, height: `${ringBase * 1.25 + i * 200}px`, opacity: 0 },
  ], { duration: 1000 + i * 160, delay: T_ARRIVE + i * 110, easing: 'cubic-bezier(.1,.6,.3,1)' })));
  push(anim(grid, [
    { '--cz-hx-r': '0px', opacity: 0 },
    { '--cz-hx-r': '120px', opacity: light ? .55 : .7, offset: .15 },
    { '--cz-hx-r': `${Math.hypot(innerWidth, innerHeight)}px`, opacity: 0 },
  ], { duration: 1500, delay: T_ARRIVE, easing: 'cubic-bezier(.15,.6,.35,1)' }));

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

  // ── 4) 光丝向核心汇聚（接在星流吸回之后） ──
  type P = { a: number; d0: number; t0: number; dur: number; w: number; hue: number };
  const diag = Math.hypot(innerWidth, innerHeight);
  const ps: P[] = Array.from({ length: Math.round(170 * density) }, () => ({
    a: Math.random() * Math.PI * 2,
    d0: diag * (0.32 + Math.random() * 0.4),
    t0: 560 + Math.random() * 340,
    dur: 420 + Math.random() * 160,
    w: 0.6 + Math.random() * 1.6,
    hue: Math.random(),
  }));
  const start = performance.now();
  const draw = (now: number) => {
    if (killed) return;
    const t = now - start;
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    ctx.globalCompositeOperation = light ? 'source-over' : 'lighter';
    ctx.lineCap = 'round';
    for (const p of ps) {
      const k = (t - p.t0) / p.dur;
      if (k <= 0 || k >= 1) continue;
      const d = p.d0 * (1 - k * k * k); // 越近越快
      const dTail = p.d0 * (1 - Math.max(0, k - 0.16) ** 3);
      const cos = Math.cos(p.a), sin = Math.sin(p.a);
      const g = ctx.createLinearGradient(core.x + cos * dTail, core.y + sin * dTail, core.x + cos * d, core.y + sin * d);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(1, p.hue > 0.7 ? ink : glow);
      ctx.strokeStyle = g;
      ctx.globalAlpha = Math.min(1, k * 3) * (light ? 0.7 : 0.9);
      ctx.lineWidth = p.w;
      ctx.beginPath();
      ctx.moveTo(core.x + cos * dTail, core.y + sin * dTail);
      ctx.lineTo(core.x + cos * d, core.y + sin * d);
      ctx.stroke();
    }
    // 汇聚处的辉光
    const bloom = Math.max(0, 1 - Math.abs(t - T_ARRIVE) / 380);
    if (bloom > 0) {
      const rg = ctx.createRadialGradient(core.x, core.y, 0, core.x, core.y, 260);
      rg.addColorStop(0, glow);
      rg.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.globalAlpha = bloom * (light ? 0.25 : 0.5);
      ctx.fillStyle = rg;
      ctx.fillRect(core.x - 260, core.y - 260, 520, 520);
    }
    ctx.globalAlpha = 1;
    if (t < T_ARRIVE + 560) raf = requestAnimationFrame(draw);
    else ctx.clearRect(0, 0, innerWidth, innerHeight);
  };
  raf = requestAnimationFrame(draw);

  const timer = window.setTimeout(cleanup, TOTAL);
  function hideUntil(el: Element | null, frames: Keyframe[], o: KeyframeAnimationOptions) {
    return push(anim(el, frames, o));
  }
  function cleanup() {
    if (killed) return;
    killed = true;
    cancelAnimationFrame(rafStars);
    cancelAnimationFrame(raf);
    clearTimeout(timer);
    timers.forEach(clearTimeout);
    restorePlaceholder?.();
    for (const a of running) { try { a.cancel(); } catch { /* 元素已卸载 */ } }
    composer?.classList.remove('cz-hx-lit');
    capsule?.classList.remove('cz-hx-shine');
    layer.remove();
  }
  return cleanup;
}
