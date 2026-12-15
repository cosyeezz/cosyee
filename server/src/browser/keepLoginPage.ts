import type { CdpConn } from './cdpConn.js';
import type { BackgroundTab } from './cdpTab.js';
import type { PageCheckSnapshot } from './keepLogin.js';

export const WAITING_FOR_VERIFICATION = '临时验证页尚未完成';
const waitingTitle = /^(?:just a moment|checking your browser(?: before accessing .+)?|please wait while we verify you|请稍候|正在验证您的浏览器)[.。…!！\s]*$/i;

export function isWaitingPage(page: PageCheckSnapshot): boolean {
  if (![null, 200, 403, 503].includes(page.status)) return false;
  return waitingTitle.test(page.title.trim()) ||
    /^(?:checking your browser before accessing|verifying you are human|正在验证您是否是真人)/i.test(page.text.trim());
}

export function wasWaiting(error?: string, title?: string): boolean {
  // 兼容旧版只有 403 与标题的记录，不能把普通 403 或 429 当成临时页。
  return error === WAITING_FOR_VERIFICATION ||
    (error === 'HTTP 403 访问被拒绝' && waitingTitle.test(title?.trim() ?? ''));
}

export interface LoadedPage extends PageCheckSnapshot {
  startedAt: number;
  complete: boolean;
  signedIn: boolean;
  account: string;
}

// 同一文档中一次读取，避免将前一个文档的 403 与跳转后的标题拼在一起。
const pageExpression = String.raw`(() => {
  const nav = performance.getEntriesByType('navigation')[0];
  const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible';
  const label = el => (el.getAttribute('aria-label') || el.title || el.innerText || '').trim();
  const controls = Array.from(document.querySelectorAll(
    'header button,nav button,header a,nav a,[role="menuitem"],[aria-label],a[href*="logout"],button[name="logout"],#current-user'
  ));
  const menu = controls.find(el => (el.id === 'current-user' ||
    /^(?:退出登录|登出|注销登录|log out|sign out|通知和帐户|notifications and account|Google Account:|Google 账号：|Account menu$|账户菜单$|帐号菜单$)/i.test(label(el))) && visible(el));
  const guest = controls.some(el => /^(?:登录|登入|sign in|log in)$/i.test(label(el)) && visible(el));
  return { finalUrl: location.href, title: document.title, text: (document.body?.innerText || '').slice(0, 3000),
    status: nav?.responseStatus || null, startedAt: performance.timeOrigin,
    complete: document.readyState === 'complete' || nav?.domContentLoadedEventEnd > 0,
    signedIn: !!menu && !guest, account: menu ? label(menu).slice(0, 200) : '' };
})()`;

export async function settledPage(tab: BackgroundTab): Promise<PageCheckSnapshot> {
  const read = async () => {
    const page = await tab.evaluate<LoadedPage>(pageExpression);
    return { ...page, status: page.status ?? tab.status() };
  };
  const first = await read();
  if (!isWaitingPage(first)) return first;
  // 只等当前导航自然完成，不重新发起访问。过渡中读取失败时保留第一次的风控信号。
  await new Promise(resolve => setTimeout(resolve, 5000));
  const last = await read().catch(() => null);
  if (!last || !last.status) return first;
  if ([403, 412, 429, 461].includes(last.status)) return last;
  if (!last.complete || last.status < 200 || last.status >= 300 || !last.text.trim()) return first;
  return last;
}

export async function readLoadedPage(cdp: CdpConn, targetId: string): Promise<LoadedPage | undefined> {
  const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
  try {
    const result = await cdp.send<{ result?: { value?: LoadedPage } }>('Runtime.evaluate',
      { expression: pageExpression, returnByValue: true }, sessionId);
    return result.result?.value;
  } finally {
    await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
  }
}
