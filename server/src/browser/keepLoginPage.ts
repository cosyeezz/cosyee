import type { CdpConn } from './cdpConn.js';
import type { BackgroundTab } from './cdpTab.js';

export interface PageSnapshot {
  finalUrl: string;
  title: string;
  text: string;
  status: number | null;
  complete?: boolean;
  signedIn?: boolean;
  account?: string;
  userId?: string;
}

export const WAITING_FOR_VERIFICATION = '临时验证页尚未完成';
const waitingTitle = /^(?:just a moment|checking your browser(?: before accessing .+)?|please wait while we verify you|请稍候|正在验证您的浏览器)[.。…!！\s]*$/i;

export function isWaitingPage(page: PageSnapshot): boolean {
  if (![null, 200, 403, 503].includes(page.status)) return false;
  return waitingTitle.test(page.title.trim()) ||
    /^(?:checking your browser before accessing|verifying you are human|正在验证您是否是真人)/i.test(page.text.trim());
}

export function wasWaiting(error?: string, title?: string): boolean {
  // 兼容旧版只有 403 与标题的记录，不能把普通 403 或 429 当成临时页。
  return error === WAITING_FOR_VERIFICATION ||
    (error === 'HTTP 403 访问被拒绝' && waitingTitle.test(title?.trim() ?? ''));
}

export interface LoadedPage extends PageSnapshot {
  startedAt: number;
  complete: boolean;
  signedIn: boolean;
  account: string;
  userId?: string;
}

// 同一文档中一次读取：仅采集导航/页头当前身份可见控件与脱敏摘要，
// 绝不读取 Cookie、表单密文、公开主页正文里的任意邮箱或正文数据属性。
const pageExpression = String.raw`(() => {
  const nav = performance.getEntriesByType('navigation')[0];
  const visible = el => el && el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible' && getComputedStyle(el).opacity !== '0';
  const label = el => (el.getAttribute('aria-label') || el.title || el.innerText || '').trim();
  const chromeScope = 'header,nav,[role="banner"],[role="navigation"],#current-user';
  const controls = Array.from(document.querySelectorAll(
    'header button,nav button,header a,nav a,[role="banner"] button,[role="banner"] a,[role="navigation"] button,[role="navigation"] a,[role="menuitem"],a[href*="logout"],button[name="logout"],#current-user'
  ));
  const menu = controls.find(el => (el.id === 'current-user' ||
    /^(?:退出登录|登出|注销登录|log out|sign out|通知和帐户|notifications and account|Google Account:|Google 账号：|Account menu$|账户菜单$|帐号菜单$)/i.test(label(el))) && visible(el));
  const guest = controls.some(el => /^(?:登录|登入|sign in|log in)$/i.test(label(el)) && visible(el));
  const signedIn = !!menu && !guest;
  const scopedIdentityControls = signedIn
    ? Array.from(document.querySelectorAll(
        'header [data-username],nav [data-username],[role="banner"] [data-username],[role="navigation"] [data-username],' +
        'header [data-user-id],nav [data-user-id],[role="banner"] [data-user-id],[role="navigation"] [data-user-id],' +
        'header [data-userid],nav [data-userid],[role="banner"] [data-userid],[role="navigation"] [data-userid],' +
        'header [data-uid],nav [data-uid],[role="banner"] [data-uid],[role="navigation"] [data-uid],#current-user'
      )).filter(visible)
    : [];
  const identityEl = scopedIdentityControls[0] || (signedIn ? menu : null);
  const metaUser = signedIn ? (document.querySelector('meta[name="user-login"],meta[name="octolytics-actor-login"]')?.getAttribute('content') || '').trim() : '';
  const dataUsername = identityEl ? (identityEl.getAttribute('data-username') || '').trim() : '';
  const dataUserId = identityEl ? (identityEl.getAttribute('data-user-id') || identityEl.getAttribute('data-userid') || identityEl.getAttribute('data-uid') || '').trim() : '';
  const spaceLink = signedIn ? controls.find(el => visible(el) && el.tagName === 'A' && /space\.bilibili\.com\/(\d+)/i.test(el.href || '')) : null;
  const biliUid = spaceLink ? (spaceLink.href.match(/space\.bilibili\.com\/(\d+)/i)?.[1] || '') : '';
  const menuLabel = menu ? label(menu) : '';
  const menuEmail = menuLabel.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/)?.[0] || '';
  const rawAccount = dataUsername || metaUser || menuEmail;
  const account = signedIn ? rawAccount.slice(0, 200) : '';
  const userId = signedIn ? (dataUserId || biliUid).slice(0, 80) : '';
  return {
    finalUrl: location.href,
    title: document.title,
    text: (document.body?.innerText || '').slice(0, 3000),
    status: nav?.responseStatus || null,
    startedAt: performance.timeOrigin,
    complete: document.readyState === 'complete' || nav?.domContentLoadedEventEnd > 0,
    signedIn,
    account,
    ...(userId ? { userId } : {}),
  };
})()`;

export async function settledPage(tab: BackgroundTab): Promise<PageSnapshot> {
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
