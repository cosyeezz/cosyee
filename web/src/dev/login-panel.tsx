import { siteKey } from '../ui/login/loginFormat';
import { LoginTab } from '../ui/login/LoginTab';
import type { LoginClient } from '../ui/login/loginClient';
// 登录态面板真实组件验收页（?dev=login-panel）
// ?scene=list|empty|error 切换数据，?detail=<id> 选中某条，?add=1 打开添加表单，?theme=dark|light 切换主题。
// 假 client 只改内存里的列表；一键登录 / 立即刷新延迟 600ms 返回，便于看加载态。
import { useLayoutEffect, useMemo, useState } from 'react';
import type { KeepLoginCredentialCandidate, KeepLoginGroup, KeepLoginItem, MailAccount, ScheduleRunRecord } from '@cosyee/shared';
import { VaultHub } from '../ui/vault/hub/VaultHub';
import { useVaultPreview } from './vault-hub-live';

type Scene = 'list' | 'empty' | 'error';
const SCENES: Scene[] = ['list', 'empty', 'error'];

const NOW = Date.now();
const M = 60_000;
const H = 60 * M;
const D = 24 * H;

const base = (p: Partial<KeepLoginItem> & Pick<KeepLoginItem, 'id' | 'url' | 'expectHost'>): KeepLoginItem => ({
  profile: 'default',
  name: p.expectHost,
  logoutHosts: [],
  intervalHours: 24,
  enabled: true,
  source: 'manual',
  ...p,
});

const social = (platform: NonNullable<KeepLoginItem['platform']>, name: string, home: string, host: string, p: Partial<KeepLoginItem> = {}) =>
  base({ id: `social_${platform}`, url: home, expectHost: host, name, siteLabel: name, source: 'social', platform, socialLoggedIn: false, ...p });

const SOCIAL: KeepLoginItem[] = [
  social('bilibili', 'B站', 'https://www.bilibili.com/', 'bilibili.com', {
    socialLoggedIn: true, lastResult: 'ok', expiryKind: 'cookie', detectedCookie: 'SESSDATA', cookieExpiresAt: NOW + 178 * D,
    lastCheckAt: NOW - 5 * H, lastRefreshAt: NOW - 5 * H, nextDueAt: NOW + 19 * H,
    cookies: [{ name: 'SESSDATA', domain: '.bilibili.com', expiresAt: NOW + 178 * D, httpOnly: true },
      { name: 'bili_jct', domain: '.bilibili.com', expiresAt: NOW + 178 * D, httpOnly: false }],
  }),
  social('douyin', '抖音', 'https://www.douyin.com/', 'douyin.com', {
    socialLoggedIn: true, lastResult: 'risk', error: '出现滑块验证', cooldownUntil: NOW + 42 * M, backoffUntil: NOW + 6 * H,
    lastCheckAt: NOW - 18 * M, lastRefreshAt: NOW - 18 * M, nextDueAt: NOW + 6 * H,
  }),
  social('xiaohongshu', '小红书', 'https://www.xiaohongshu.com/', 'xiaohongshu.com', { error: '未登录', lastResult: 'logged_out' }),
  social('youtube', 'YouTube', 'https://www.youtube.com/', 'youtube.com', {
    socialLoggedIn: true, lastResult: 'ok', expiryKind: 'cookie', detectedCookie: '__Secure-1PSID', cookieExpiresAt: NOW + 20 * H,
    lastCheckAt: NOW - 2 * D, lastRefreshAt: NOW - 2 * D, nextDueAt: NOW + 19 * H + 50 * M,
  }),
  social('tiktok', 'TikTok', 'https://www.tiktok.com/', 'tiktok.com'),
  social('x', 'X', 'https://x.com/home', 'x.com', { enabled: false, socialLoggedIn: true, lastResult: 'ok', lastCheckAt: NOW - 3 * D }),
  social('linuxdo', 'linux.do', 'https://linux.do/', 'linux.do'),
];

const ITEMS: KeepLoginItem[] = [
  ...SOCIAL,
  { ...SOCIAL[0]!, id: 'bili-work', profile: 'Work', lastResult: 'logged_out', socialLoggedIn: false },
  { ...SOCIAL[0]!, id: 'bili-home', profile: 'home', enabled: false, profileNote: '生活号' },
  { ...SOCIAL[1]!, id: 'douyin-work', profile: 'Work', enabled: false },
  base({
    id: 'g1',
    url: 'https://mail.google.com/mail/u/0/',
    expectHost: 'mail.google.com',
    siteLabel: 'Google',
    account: 'dane.work@gmail.com',
    source: 'mail',
    mailAccountId: 'm1',
    lastResult: 'ok',
    expiryKind: 'cookie',
    detectedCookie: '__Secure-1PSID',
    cookieExpiresAt: NOW + 395 * D,
    lastCheckAt: NOW - 3 * H,
    lastRefreshAt: NOW - 3 * H,
    renewState: 'extended',
    nextDueAt: NOW + 21 * H + 40 * M,
    title: '收件箱 - dane.work@gmail.com - Gmail',
    cookies: [
      { name: '__Secure-1PSID', domain: '.google.com', expiresAt: NOW + 395 * D, httpOnly: true },
      { name: 'SID', domain: '.google.com', expiresAt: NOW + 395 * D, httpOnly: false },
      { name: 'SAPISID', domain: '.google.com', expiresAt: NOW + 395 * D, httpOnly: false },
      { name: 'NID', domain: '.google.com', expiresAt: NOW + 180 * D, httpOnly: true },
      { name: '_ga', domain: '.google.com', expiresAt: NOW + 2 * H, httpOnly: false },
      { name: 'COMPASS', domain: 'mail.google.com', expiresAt: null, httpOnly: true },
    ],
  }),
  base({
    id: 'ic',
    url: 'https://www.icloud.com/mail/',
    expectHost: 'www.icloud.com',
    siteLabel: 'iCloud',
    account: 'packet.bit6q@icloud.com',
    source: 'mail',
    mailAccountId: 'm2',
    lastResult: 'logged_out',
    expiryKind: 'session',
    lastCheckAt: NOW - 30 * M,
    nextDueAt: NOW + 23 * H,
  }),
  base({
    id: 'gh',
    url: 'https://github.com/',
    expectHost: 'github.com',
    siteLabel: 'GitHub',
    account: 'octo-dane',
    lastResult: 'ok',
    expiryKind: 'cookie',
    loginCookie: 'user_session',
    cookieExpiresAt: NOW + 5 * H + 12 * M,
    lastCheckAt: NOW - 40 * M,
    lastRefreshAt: NOW - 40 * M,
    nextDueAt: NOW + 5 * H + 2 * M,
    vaultItemId: 'v-gh',
    cookies: [
      { name: 'user_session', domain: 'github.com', expiresAt: NOW + 5 * H + 12 * M, httpOnly: true },
      { name: '__Host-user_session_same_site', domain: 'github.com', expiresAt: NOW + 5 * H + 12 * M, httpOnly: true },
      { name: 'logged_in', domain: '.github.com', expiresAt: NOW + 300 * D, httpOnly: true },
      { name: '_octo', domain: '.github.com', expiresAt: NOW + 300 * D, httpOnly: false },
    ],
  }),
  base({
    id: 'ms',
    profile: 'Work',
    url: 'https://outlook.live.com/mail/',
    expectHost: 'outlook.live.com',
    siteLabel: 'Microsoft',
    account: 'dane@outlook.com',
    lastResult: 'logged_out',
    expiryKind: 'cookie',
    detectedCookie: 'ESTSAUTHPERSISTENT',
    cookieExpiresAt: NOW - 2 * H,
    lastCheckAt: NOW - 20 * M,
    lastRefreshAt: NOW - 20 * M,
    nextDueAt: NOW + 23 * H,
    vaultItemId: 'v-ms',
    cookies: [{ name: 'ESTSAUTHPERSISTENT', domain: '.login.live.com', expiresAt: NOW - 2 * H, httpOnly: true }],
  }),
  base({
    id: 'x',
    url: 'https://x.com/home',
    expectHost: 'x.com',
    siteLabel: 'X',
    account: '@dane_dev',
    lastResult: 'risk',
    error: '出现人机验证',
    backoffUntil: NOW + 5 * H,
    expiryKind: 'cookie',
    detectedCookie: 'auth_token',
    cookieExpiresAt: NOW + 160 * D,
    lastCheckAt: NOW - H,
    nextDueAt: NOW + 5 * H,
    cookies: [{ name: 'auth_token', domain: '.x.com', expiresAt: NOW + 160 * D, httpOnly: true }],
  }),
  base({
    id: 'bank',
    profile: 'Work',
    url: 'https://console.example-cloud.com/',
    expectHost: 'console.example-cloud.com',
    siteLabel: '云控制台',
    lastResult: 'ok',
    expiryKind: 'session',
    lastCheckAt: NOW - 6 * H,
    nextDueAt: NOW + 18 * H,
    deferredSince: NOW - 2 * M,
    cookies: [{ name: 'SESSIONID', domain: 'console.example-cloud.com', expiresAt: null, httpOnly: true }],
  }),
  base({
    id: 'off',
    url: 'https://www.bilibili.com/',
    expectHost: 'www.bilibili.com',
    siteLabel: 'B站',
    account: 'dane',
    enabled: false,
    lastResult: 'ok',
    expiryKind: 'cookie',
    detectedCookie: 'SESSDATA',
    cookieExpiresAt: NOW + 170 * D,
    lastCheckAt: NOW - 2 * D,
  }),
];

const CANDS: Record<string, KeepLoginCredentialCandidate[]> = {
  gh: [
    { id: 'v-gh', title: 'GitHub', username: 'octo-dane', hasPassword: true, hasOtp: false, kind: 'login' },
    { id: 'v-gh2', title: 'GitHub 工作号', username: 'dane-corp', hasPassword: true, hasOtp: true, kind: 'login' },
    { id: 'o-gh', title: 'GitHub', username: 'octo-dane', hasPassword: false, hasOtp: true, kind: 'otp' },
  ],
  ms: [{ id: 'v-ms', title: 'Microsoft', username: 'dane@outlook.com', hasPassword: true, hasOtp: true, kind: 'login' }],
  x: [],
  g1: [{ id: 'm1', title: 'dane.work@gmail.com', username: 'dane.work@gmail.com', hasPassword: true, hasOtp: true, kind: 'mail' }],
  ic: [{ id: 'm2', title: 'packet.bit6q@icloud.com', username: 'packet.bit6q@icloud.com', hasPassword: false, hasOtp: false, kind: 'mail' }],
};

const MAIL: Record<string, MailAccount> = {
  m1: { id: 'm1', email: 'dane.work@gmail.com', hasWebPassword: true, otpItemId: 'o-g' } as MailAccount,
  m2: { id: 'm2', email: 'packet.bit6q@icloud.com', hasWebPassword: false } as MailAccount,
};

const HISTORY: ScheduleRunRecord[] = [
  { startedAt: NOW - 2 * D, endedAt: NOW - 2 * D + 4200, status: 'ok' },
  { startedAt: NOW - D, endedAt: NOW - D + 3800, status: 'skipped' },
  { startedAt: NOW - 3 * H, endedAt: NOW - 3 * H + 5100, status: 'ok' },
];

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function makeClient(scene: Scene): LoginClient {
  let groups: KeepLoginGroup[] = [{ id: 'social', name: '社交站点', sites: SOCIAL.map(i => 'social:' + i.platform) }];
  let items = scene === 'list' ? ITEMS.map((i) => ({ ...i })) : [];
  return {
    groups: async () => groups,
    saveGroups: async (next) => {
      groups = next;
      return groups;
    },
    list: async () => {
      if (scene === 'error') throw new Error('连接服务端失败：ECONNREFUSED 127.0.0.1:4317');
      return items;
    },
    upsert: async (input) => {
      const cur = items.find((i) => i.id === input.id);
      if (cur) {
        const next = { ...cur } as KeepLoginItem & Record<string, unknown>;
        for (const [k, v] of Object.entries(input)) if (v !== undefined) next[k] = v === '' ? undefined : v;
        next.alias = input.alias === undefined ? cur.alias : input.alias.trim() || undefined;
        items = items.map((i) => (i.id === cur.id ? next : i));
        return next;
      }
      const host = new URL(input.url).host;
      const added = base({ id: `n${items.length}`, url: input.url, profile: input.profile ?? 'default', expectHost: host, siteLabel: host, account: input.account, alias: input.alias?.trim() || undefined, name: input.name || host });
      items = [...items, added];
      return added;
    },
    saveProfileNote: async (id, note) => {
      const cur = items.find((i) => i.id === id);
      if (!cur) return;
      const key = siteKey(cur);
      const nextNote = note.trim() || undefined;
      items = items.map((i) => (siteKey(i) === key && i.profile === cur.profile
        ? { ...i, profileNote: nextNote }
        : i));
    },
    remove: async (id) => { items = items.filter((i) => i.id !== id); },
    check: async (id) => { await delay(600); return items.find((i) => i.id === id)!; },
    login: async () => { await delay(600); return { ok: false, step: 'otp', message: '出现人机验证，已停在这一步，请在浏览器里手动完成' }; },
    candidates: async (id) => CANDS[id] ?? [],
    history: async (id) => (id === 'g1' || id === 'gh' ? HISTORY : []),
    mailAccount: async (id) => MAIL[id] ?? null,
    mailUpdate: async (id, input) => {
      await delay(400);
      const cur = MAIL[id]!;
      const next = { ...cur } as MailAccount;
      if (input.webUsername !== undefined) next.webUsername = input.webUsername || undefined;
      if (input.webPassword === null) next.hasWebPassword = false;
      else if (input.webPassword) next.hasWebPassword = true;
      MAIL[id] = next;
      for (const list of Object.values(CANDS)) for (const c of list) if (c.id === id) { c.hasPassword = next.hasWebPassword; c.username = next.webUsername || next.email; }
      return next;
    },
  };
}

export default function LoginPanelDevPage() {
  const params = new URLSearchParams(location.search);
  const [scene, setScene] = useState<Scene>(() => (SCENES.includes(params.get('scene') as Scene) ? (params.get('scene') as Scene) : 'list'));
  const [theme, setTheme] = useState<'dark' | 'light'>(() => (params.get('theme') === 'light' ? 'light' : 'dark'));
  const detail = params.get('detail') ?? undefined;
  const add = params.get('add') === '1';
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  const client = useMemo(() => makeClient(scene), [scene]);

  const { open, renderTab } = useVaultPreview();

  useLayoutEffect(() => {
    if (!add) return;
    const t = window.setTimeout(() => {
      Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.getAttribute('aria-label') === '添加登录态')?.click();
    }, 300);
    return () => window.clearTimeout(t);
  }, [add, scene]);

  return (
    <div style={{ padding: 16, display: 'flex', gap: 8, fontSize: 12 }}>
      {SCENES.map((s) => (
        <button key={s} type="button" aria-pressed={scene === s} onClick={() => setScene(s)}>{s}</button>
      ))}
      <button type="button" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? '浅色' : '深色'}</button>
      <VaultHub key={scene} open={open} mode="dock" onClose={() => undefined}
        target={{ tab: 'sessions', loginId: detail, seq: 1 }}
        renderTab={(tab, ctx) => tab === 'sessions'
          ? <LoginTab ctx={ctx} client={client} onOpenUrl={() => undefined} />
          : renderTab(tab, ctx)} />
    </div>
  );
}
