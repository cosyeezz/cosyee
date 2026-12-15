import { setTimeout as sleep } from 'node:timers/promises';
import type { KeepLoginLoginResult } from '@cosyee/shared';
import { detectRisk } from '../video/risk.js';
import { DEFAULT_LOGOUT_HOSTS, evaluateKeepLoginPage, type PageCheckSnapshot } from './keepLogin.js';
import { hostMatches } from './keepLoginCookies.js';

export interface LoginPlan {
  expectHost: string;
  logoutHosts: string[];
  username: string;
  password: string;
  getCode?: () => { code: string; remaining: number };
}

type Field = 'username' | 'password' | 'otp';
interface Point { x: number; y: number }
interface LoginPage extends PageCheckSnapshot {
  iframe: boolean;
  captcha: boolean;
  ready: boolean;
  fields: Partial<Record<Field, Point[]>>;
  choices: (Point & { label: string })[];
  submit?: Point;
  focused?: boolean;
}

/** session 省略 = 页面会话；子帧（跨站 OOPIF）会话由 FrameAccess.attach 取得 */
type Send = (method: string, params: Record<string, unknown>, session?: string) => Promise<unknown>;
/** 跨站 iframe（OOPIF）需要单独挂会话才能在帧里执行脚本 */
export interface FrameAccess {
  attach(frameId: string): Promise<string>;
  detach(session: string): Promise<void>;
}
interface FrameNode { frame: { id: string; url?: string }; childFrames?: FrameNode[] }
/** 一次读取的执行位置：页面主帧，或白名单主机的直接子 iframe（坐标加上 iframe 在页面里的偏移） */
interface Ctx { contextId: number; session?: string; offset: Point; origin: string; frame: boolean }
const stop = (step: string, message = '请在浏览器里手动完成登录'): KeepLoginLoginResult => ({ ok: false, step, message });

// 在主框架的隔离环境中执行。参数只能是固定字段类型和数字索引。
const inspect = (field?: Field, index = 0) => `(() => {
  const visible = el => {
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility === 'visible' && s.opacity !== '0' && !el.disabled;
  };
  const all = selector => Array.from(document.querySelectorAll(selector)).filter(visible);
  const point = el => {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  };
  const google = location.hostname === 'accounts.google.com';
  const inputs = all('input').filter(el => !el.readOnly && /^(text|email|tel|number|password)$/.test(el.type));
  const groups = {};
  const cells = inputs.filter(el => el.maxLength === 1);
  if (cells.length === 6) groups.otp = cells;
  for (const el of inputs) {
    const key = el.name + ' ' + el.id;
    const type = el.type === 'password' || el.autocomplete === 'current-password' || /pass/i.test(key) ? 'password'
      : el.autocomplete === 'one-time-code' || /otp|code|2fa/i.test(key) ? 'otp'
      : /^(username|email)$/.test(el.autocomplete) || el.type === 'email' || /user|email|login|account/i.test(key) ? 'username' : '';
    if (type && !groups[type]) groups[type] = [el];
  }
  if (google) {
    for (const [key, selector] of Object.entries({username:'#identifierId', password:'input[name=Passwd]', otp:'#totpPin,input[name=totpPin]'})) {
      const el = all(selector)[0];
      if (el) groups[key] = [el];
    }
  }
  const fields = Object.fromEntries(Object.entries(groups).map(([k,v]) => [k,v.map(point)]));
  const choices = google ? all('[data-identifier]').map(el => ({...point(el), label:el.dataset.identifier || el.innerText})) : [];
  const button = (google && all('#identifierNext,#passwordNext,#totpNext')[0]) || all('button[type=submit],input[type=submit]')[0]
    || all('button,[role=button]').find(el => /^(下一步|登录|Next|Sign in|Log in|Verify|继续|Continue)$/i.test(el.innerText.trim()));
  const el = groups['${field ?? ''}']?.[${index}];
  if (el) { el.focus(); el.select(); }
  return { fields, choices, submit: button && point(button), focused: !!el && document.activeElement === el,
    ready: document.readyState !== 'loading' && !!document.body && !document.hidden,
    iframe: !!all('iframe,frame').length, captcha: !!all('[id*=captcha i],[class*=captcha i],iframe[src*=captcha i]').length,
    finalUrl: location.href, title: document.title, text: document.body?.innerText.slice(0,3000) || '',
    status: performance.getEntriesByType('navigation')[0]?.responseStatus || null };
})()`;

export async function runLoginSteps(send: Send, plan: LoginPlan, signal: AbortSignal,
  wait = (ms: number) => sleep(ms, undefined, { signal }), frames?: FrameAccess): Promise<KeepLoginLoginResult> {
  const delay = () => wait(400 + Math.floor(Math.random() * 801));
  const hosts = [plan.expectHost, ...DEFAULT_LOGOUT_HOSTS, ...plan.logoutHosts];
  const allowed = (raw?: string) => {
    try {
      const u = new URL(raw ?? '');
      return u.protocol === 'https:' && hosts.some(h => hostMatches(u.hostname, h));
    } catch { return false; }
  };
  const sessions = new Map<string, string>();
  let blocked: KeepLoginLoginResult | undefined;
  const world = async (frameId: string, session?: string) =>
    (await send('Page.createIsolatedWorld', { frameId, worldName: 'keep-login' }, session) as { executionContextId: number }).executionContextId;
  // probe：主帧首次探测时先不因 iframe 停，交给下面挑白名单子帧
  const read = async (ctx: Ctx, field?: Field, index?: number, probe = false): Promise<LoginPage> => {
    signal.throwIfAborted();
    const reply = await send('Runtime.evaluate', { expression: inspect(field, index), contextId: ctx.contextId, returnByValue: true }, ctx.session);
    const page = (reply as { result: { value: LoginPage } }).result.value;
    const url = new URL(page.finalUrl);
    if (url.protocol !== 'https:' || !hosts.some(h => hostMatches(url.hostname, h)) || (ctx.origin && ctx.origin !== url.origin)) {
      blocked = stop('host', '当前页面不在允许的登录域名内');
    } else {
      const loginHost = hosts.slice(1).some(h => hostMatches(url.hostname, h));
      const risk = detectRisk({ url: loginHost ? undefined : page.finalUrl, status: page.status ?? undefined,
        body: '<title>' + page.title + '</title>' + page.text });
      const challenge = /captcha|challenge|security-check/i.test(url.pathname) &&
        !(url.hostname === 'accounts.google.com' && /\/challenge\/(pwd|totp)(\/|$)/.test(url.pathname));
      if (risk || challenge || page.captcha || /complete the captcha|verify you are human|请完成人机验证/i.test(page.text)) blocked = stop('risk', '需要你在浏览器里手动完成验证');
      else if (page.iframe && !(probe && frames && !ctx.frame)) blocked = stop('iframe', '页面包含嵌入框架，请手动登录');
      else if (!page.ready || (field && !page.focused)) blocked = stop('focus');
    }
    if (blocked) throw new Error('stop');
    ctx.origin = url.origin;
    return page;
  };
  const hasInput = (p: LoginPage) => p.choices.length > 0 || Object.values(p.fields).some(v => v?.length);
  // 只看主帧的直接子 iframe，且必须是 HTTPS + 白名单主机；同进程帧直接建隔离环境，跨站帧单独挂会话
  const findFrame = async (root: FrameNode): Promise<{ ctx: Ctx; page: LoginPage } | null> => {
    if (!frames) return null;
    for (const child of root.childFrames ?? []) {
      const frameId = child.frame.id;
      if (!allowed(child.frame.url)) continue;
      let offset: Point;
      try {
        await send('DOM.enable', {}).catch(() => {});
        const owner = await send('DOM.getFrameOwner', { frameId }) as { backendNodeId: number };
        const box = await send('DOM.getBoxModel', { backendNodeId: owner.backendNodeId }) as { model: { content: number[] } };
        offset = { x: box.model.content[0], y: box.model.content[1] };
      } catch { continue; }
      let session: string | undefined;
      let contextId: number;
      try { contextId = await world(frameId); } catch {
        try {
          session = sessions.get(frameId) ?? await frames.attach(frameId);
          sessions.set(frameId, session);
          contextId = await world(frameId, session);
        } catch { continue; }
      }
      const ctx: Ctx = { contextId, session, offset, origin: '', frame: true };
      const page = await read(ctx);
      if (hasInput(page)) return { ctx, page };
    }
    return null;
  };
  const click = async ({ x, y }: Point, ctx: Ctx) => {
    for (const type of ['mousePressed', 'mouseReleased']) {
      signal.throwIfAborted();
      await send('Input.dispatchMouseEvent', { type, x: x + ctx.offset.x, y: y + ctx.offset.y, button: 'left', clickCount: 1 });
    }
  };
  const done = (p: LoginPage) => evaluateKeepLoginPage(p, plan).result === 'ok' && !!p.text.trim();
  const used = new Set<string>();
  try {
    for (let step = 0; step < 6; step++) {
      await delay();
      signal.throwIfAborted();
      const tree = await send('Page.getFrameTree', {}) as { frameTree: FrameNode };
      const top: Ctx = { contextId: await world(tree.frameTree.frame.id), offset: { x: 0, y: 0 }, origin: '', frame: false };
      let ctx = top;
      let page = await read(top, undefined, undefined, true);
      if (page.iframe) {
        const found = await findFrame(tree.frameTree);
        if (found) ({ ctx, page } = found);
        else if (!hasInput(page) && done(page)) return { ok: true, step: 'done', message: '登录成功' };
        else return stop('iframe', '页面包含嵌入框架，请手动登录');
      }
      if (page.choices.length) {
        if (used.has('choice')) return stop('choice');
        used.add('choice');
        const choice = page.choices.find(c => c.label.trim().toLowerCase() === plan.username.toLowerCase());
        if (!choice) return stop('choice');
        await click(choice, ctx);
        continue;
      }
      const fields = (['username', 'password', 'otp'] as const).filter(k => page.fields[k]?.length);
      if (!fields.length) {
        if (done(page)) return { ok: true, step: 'done', message: '登录成功' };
        // 未登录的落地页（如 iCloud）要先点一次「登录」才出现表单
        if (!ctx.frame && page.submit && !used.has('entry')) {
          used.add('entry');
          await click(page.submit, ctx);
          continue;
        }
        return stop('page');
      }
      for (const field of fields) {
        if (used.has(field)) return stop(field);
        used.add(field);
        let text: string;
        if (field === 'otp') {
          if (!plan.getCode) {
            return stop('otp', /(^|\.)apple\.com$/.test(new URL(ctx.origin).hostname)
              ? '需要在你的 Apple 设备上确认登录，再把验证码输入浏览器' : '需要两步验证码，请在浏览器里手动输入');
          }
          let otp = plan.getCode();
          if (otp.remaining < 5) {
            await wait((otp.remaining + 1) * 1000);
            otp = plan.getCode();
          }
          text = otp.code;
        } else text = plan[field];
        const count = page.fields[field]!.length;
        if (!text || (count > 1 && count !== text.length)) return stop(field);
        for (let i = 0; i < count; i++) {
          await delay();
          // 子帧里的输入框要先点一下，焦点才会进到 iframe
          if (ctx.frame) {
            await click(page.fields[field]![i], ctx);
            await delay();
          }
          await read(ctx, field, i);
          signal.throwIfAborted();
          await send('Input.insertText', { text: count > 1 ? text[i] : text });
        }
      }
      await delay();
      const current = await read(ctx);
      if (current.submit) await click(current.submit, ctx);
      else for (const type of ['keyDown', 'keyUp']) {
        signal.throwIfAborted();
        await send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      }
    }
    return stop('limit');
  } catch { return blocked ?? stop(signal.aborted ? 'timeout' : 'page'); } finally {
    for (const session of sessions.values()) await frames?.detach(session).catch(() => {});
  }
}
