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

type Send = (method: string, params: Record<string, unknown>) => Promise<unknown>;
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
      : /^(username|email)$/.test(el.autocomplete) || el.type === 'email' || /user|email|login/i.test(key) ? 'username' : '';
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
    || all('button,[role=button]').find(el => /^(下一步|登录|Next|Sign in|Log in|Verify|继续)$/i.test(el.innerText.trim()));
  const el = groups['${field ?? ''}']?.[${index}];
  if (el) { el.focus(); el.select(); }
  return { fields, choices, submit: button && point(button), focused: !!el && document.activeElement === el,
    ready: document.readyState !== 'loading' && !!document.body && !document.hidden,
    iframe: !!all('iframe,frame').length, captcha: !!all('[id*=captcha i],[class*=captcha i],iframe[src*=captcha i]').length,
    finalUrl: location.href, title: document.title, text: document.body?.innerText.slice(0,3000) || '',
    status: performance.getEntriesByType('navigation')[0]?.responseStatus || null };
})()`;

export async function runLoginSteps(send: Send, plan: LoginPlan, signal: AbortSignal,
  wait = (ms: number) => sleep(ms, undefined, { signal })): Promise<KeepLoginLoginResult> {
  const delay = () => wait(400 + Math.floor(Math.random() * 801));
  const hosts = [plan.expectHost, ...DEFAULT_LOGOUT_HOSTS, ...plan.logoutHosts];
  let contextId: number;
  let origin: string;
  let blocked: KeepLoginLoginResult | undefined;
  const read = async (field?: Field, index?: number): Promise<LoginPage> => {
    signal.throwIfAborted();
    const reply = await send('Runtime.evaluate', { expression: inspect(field, index), contextId, returnByValue: true });
    const page = (reply as { result: { value: LoginPage } }).result.value;
    const url = new URL(page.finalUrl);
    if (url.protocol !== 'https:' || !hosts.some(h => hostMatches(url.hostname, h)) || (origin && origin !== url.origin)) {
      blocked = stop('host', '当前页面不在允许的登录域名内');
    } else {
      const loginHost = hosts.slice(1).some(h => hostMatches(url.hostname, h));
      const risk = detectRisk({ url: loginHost ? undefined : page.finalUrl, status: page.status ?? undefined,
        body: '<title>' + page.title + '</title>' + page.text });
      const challenge = /captcha|challenge|security-check/i.test(url.pathname) &&
        !(url.hostname === 'accounts.google.com' && /\/challenge\/(pwd|totp)(\/|$)/.test(url.pathname));
      if (risk || challenge || page.captcha || /complete the captcha|verify you are human|请完成人机验证/i.test(page.text)) blocked = stop('risk', '需要你在浏览器里手动完成验证');
      else if (page.iframe) blocked = stop('iframe', '页面包含嵌入框架，请手动登录');
      else if (!page.ready || (field && !page.focused)) blocked = stop('focus');
    }
    if (blocked) throw new Error('stop');
    origin = url.origin;
    return page;
  };
  const click = async ({ x, y }: Point) => {
    for (const type of ['mousePressed', 'mouseReleased']) {
      signal.throwIfAborted();
      await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    }
  };
  const used = new Set<string>();
  try {
    for (let step = 0; step < 6; step++) {
      await delay();
      signal.throwIfAborted();
      const tree = await send('Page.getFrameTree', {}) as { frameTree: { frame: { id: string } } };
      const world = await send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'keep-login' }) as { executionContextId: number };
      contextId = world.executionContextId;
      origin = '';
      const page = await read();
      if (page.choices.length) {
        if (used.has('choice')) return stop('choice');
        used.add('choice');
        const choice = page.choices.find(c => c.label.trim().toLowerCase() === plan.username.toLowerCase());
        if (!choice) return stop('choice');
        await click(choice);
        continue;
      }
      const fields = (['username', 'password', 'otp'] as const).filter(k => page.fields[k]?.length);
      if (!fields.length) {
        if (evaluateKeepLoginPage(page, plan).result === 'ok' && page.text.trim()) {
          return { ok: true, step: 'done', message: '登录成功' };
        }
        return stop('page');
      }
      for (const field of fields) {
        if (used.has(field)) return stop(field);
        used.add(field);
        let text: string;
        if (field === 'otp') {
          if (!plan.getCode) return stop('otp');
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
          await read(field, i);
          signal.throwIfAborted();
          await send('Input.insertText', { text: count > 1 ? text[i] : text });
        }
      }
      await delay();
      const current = await read();
      if (current.submit) await click(current.submit);
      else for (const type of ['keyDown', 'keyUp']) {
        signal.throwIfAborted();
        await send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      }
    }
    return stop('limit');
  } catch { return blocked ?? stop(signal.aborted ? 'timeout' : 'page'); }
}
