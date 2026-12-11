// 账号菜单 + 账号对话框调试页：http://127.0.0.1:5273/?dev=account&w=240
// 不连后端：替换 api 里账号相关的方法，返回假数据。
// w = 侧栏宽度；dlg=claude|api|edit|kiro|codex|agy|pi|dsh|codebuddy|mmap 直接打开对话框；state=form|waiting|failed 切换表单/等待/失败态；agy/codex/pi=open|none|missing 控制分组状态；remote=1 模拟远程访问。
import { useState } from 'react';
import {
  type AccountEntry, type AccountList, type AccountLogin, type AgyAccountEntry, type AgyAccountList, type CodeBuddyAccountList, type CodexAccountEntry, type CodexAccountList, type CodexLoginMethod, type ComponentList, type DshAccountList, type PiAccountEntry, type PiAccountList, type PiLoginMethod, type KiroBalance, type KiroStatus, type UsageInfo,
} from '@cosyee/shared';
import '../styles/tokens.css';
import '../styles/motion.css';
import '../ui/layout/AppShell.css';
import '../ui/sidebar/Sidebar.css';
import { api } from '../core/api';
import { AccountDialog } from '../ui/sidebar/AccountDialog';
import { AccountMenu } from '../ui/sidebar/AccountMenu';
import { AddTargetSeg, type AddTarget } from '../ui/sidebar/AddTargetSeg';
import { AgyAccountDialog } from '../ui/sidebar/AgyAccountDialog';
import { ApiAccountDialog, type AddKind } from '../ui/sidebar/ApiAccountDialog';
import { CodeBuddyAccountDialog } from '../ui/sidebar/CodeBuddyAccountDialog';
import { CodexAccountDialog } from '../ui/sidebar/CodexAccountDialog';
import { DshAccountDialog } from '../ui/sidebar/DshAccountDialog';
import { KiroAccountDialog } from '../ui/sidebar/KiroAccountDialog';
import { ModelMapDialog } from '../ui/sidebar/ModelMapDialog';
import { PiAccountDialog } from '../ui/sidebar/PiAccountDialog';

const params = new URLSearchParams(location.search);
const agyParam = params.get('agy');
const codexParam = params.get('codex');
const piParam = params.get('pi');
const remoteParam = params.get('remote') === '1';
const stateParam = params.get('state') ?? 'form';

const H = 3_600_000;
const D = 24 * H;
const now = Date.now();
const list: AccountEntry[] = [
  // 正常：订阅推算 + 登录有效期正常（超过 7 天）
  {
    id: 'default', label: '', name: 'cosyeey', plan: 'Pro', loggedIn: true, active: true, isDefault: true,
    subscribedAt: new Date(2026, 10, 9, 10, 0).getTime(),
    loginExpiresAt: now + 22 * D,
  },
  // 7 天内失效（--warn）
  {
    id: 'a1', label: '', name: 'cosyeex', plan: 'Pro', loggedIn: true, active: false, isDefault: false,
    subscribedAt: new Date(2026, 9, 15, 10, 0).getTime(),
    loginExpiresAt: now + 3.2 * D,
  },
  // 已过期（--danger）
  {
    id: 'a4', label: '主力', name: 'team-max', plan: 'Max', loggedIn: true, active: false, isDefault: false,
    subscribedAt: new Date(2026, 7, 31, 10, 0).getTime(),
    loginExpiresAt: now - 2 * H,
  },
  // 缺项：没有订阅时间与登录到期时间
  {
    id: 'a5', label: '备用', name: 'backup-acct', plan: 'Pro', loggedIn: true, active: false, isDefault: false,
    disabled: true,
    subscribedAt: null,
    loginExpiresAt: null,
  },
  { id: 'a3', label: '公司', name: 'someone-with-a-really-long-display-name', plan: 'Max', loggedIn: false, active: false, isDefault: false },
  {
    id: 'a2', label: 'RS', name: null, plan: null, loggedIn: true, active: false, isDefault: false,
    api: {
      baseUrl: 'http://100.64.0.10:8990', authType: 'authToken', keyHint: 'abcd',
      models: { alias: { opus: { id: 'glm-4.6', label: 'GLM 4.6', m1: true }, haiku: { id: 'glm-4.5-air' } }, extra: [{ id: 'kimi-k2-turbo-preview', label: 'Kimi' }] },
    },
  },
  {
    id: 'k1', label: 'Kiro 个人', name: 'Kiro 个人', plan: null, loggedIn: true, active: false, isDefault: false,
    kiro: { method: 'builderId', proxy: 'ready', error: null, credential: 'ok', kirocli: true, kirocliReason: null },
  },
  // 额度用完：名字长短不一（邮箱差一个字符），用来检查同组的标签、额度是否对齐
  ...['dev.team@example.com', 'dev.team2@example.com', 'ops@example.com'].map((email, i): AccountEntry => ({
    id: `kq${i}`, label: '', name: email, plan: 'Kiro', loggedIn: true, active: false, isDefault: false,
    kiro: { method: 'idc', proxy: 'ready', error: null, credential: 'quota', credentialReason: 'QuotaExceeded', email, kirocli: true, kirocliReason: '本月额度已用完' },
  })),
];
const kiroBalances: Record<string, KiroBalance> = {
  k1: { subscription: 'Kiro Pro', used: 120, limit: 500, resetsAt: now + 6 * D },
  kq0: { subscription: 'KIRO PRO+', used: 2000, limit: 2000, resetsAt: now + 4 * D },
  kq1: { subscription: 'KIRO PRO+', used: 2000, limit: 2000, resetsAt: now + 4 * D },
  kq2: { subscription: 'KIRO PRO+', used: 1000, limit: 1000, resetsAt: now + 4 * D },
};
const usage: Record<string, UsageInfo> = {
  default: { at: now, limits: [
    { kind: 'session', percent: 71, severity: 'normal', resetsAt: now + 2 * H + 29 * 60_000 },
    { kind: 'weekly', percent: 37, severity: 'normal', resetsAt: now + 3 * 24 * H },
  ] },
  a1: { at: now, limits: [
    { kind: 'session', percent: 94, severity: 'critical', resetsAt: now + 49 * 60_000 },
    { kind: 'weekly', percent: 80, severity: 'warning', resetsAt: now + 5 * 24 * H },
    { kind: 'scoped', model: 'Opus', percent: 12, severity: 'normal', resetsAt: now + 5 * 24 * H },
  ] },
  a4: { at: now, limits: [
    { kind: 'session', percent: 18, severity: 'normal', resetsAt: now + 4 * H + 12 * 60_000 },
    { kind: 'weekly', percent: 55, severity: 'normal', resetsAt: null },
  ] },
  a5: { at: now, limits: [
    { kind: 'session', percent: 5, severity: 'normal', resetsAt: now + 4 * H + 50 * 60_000 },
  ] },
};

const agyInstalled = agyParam !== 'missing';
const agyList: AgyAccountEntry[] = agyParam === 'none' || agyParam === 'missing' ? [] : [
  { id: 'agy-main', label: '', email: 'alex.chen@example.com', quota: null, plan: null, loggedIn: true, active: true, isDefault: false, running: 0 },
  { id: 'agy-work', label: '工作', email: 'alex@studio-example.dev', quota: null, plan: null, loggedIn: true, active: false, isDefault: false, running: 2 },
  { id: 'agy-mail', label: '', email: 'a.very.long.mailbox.name@example-workspace.com', quota: null, plan: null, loggedIn: true, active: false, isDefault: false, running: 0 },
  { id: 'agy-2', label: '备用账号', plan: null, loggedIn: false, active: false, isDefault: false, running: 0 },
];
let agyLoginState: AccountLogin | null = null;
let agyLoginSeq = 0;
let agyPendingMeta: { label: string; accountId?: string } = { label: '' };
let agySubmitCount = 0;

const delay = <T,>(v: T, ms = 150) => new Promise<T>((r) => setTimeout(() => r(v), ms));
const a = api as unknown as Record<string, unknown>;
// dup=N：模拟 N 个被隐藏的重复账号（清理入口）
let dupCount = Number(params.get('dup') ?? 0);
const buildAccountList = (): AccountList => ({
  list: list.map((e) => ({ ...e })),
  login: null,
  duplicates: dupCount,
});
a.accounts = () => delay<AccountList>(buildAccountList());
a.dedupeAccounts = () => {
  const r = { removed: Math.max(0, dupCount - 1), skipped: dupCount > 0 ? 1 : 0 };
  dupCount = r.skipped;
  return delay(r);
};
a.usage = (_f: boolean, _s: unknown, id: string) => delay(usage[id] ?? null, 300);
a.removeAccount = () => delay({ ok: true });
a.setAccountDisabled = (_f: string, id: string, disabled: boolean) => { for (const e of list) if (e.id === id) e.disabled = disabled || undefined; return delay({ ok: true }); };
a.saveApiAccount = () => delay({ ok: true, id: 'a2' });
a.apiModelList = () => delay({ url: 'http://100.64.0.10:8990/v1/models', models: ['glm-4.6', 'glm-4.5-air', 'kimi-k2-turbo-preview', 'deepseek-v3.2-exp', 'qwen3-coder-plus-2025-09-23'] }, 400);

let kiroState: KiroStatus = {
  service: { enabled: true, accounts: 4, running: 1, failed: 0, busySessions: 0, outdated: 0, usable: 1 },
  imports: { kiroIde: true, kiroCli: false },
  login: null,
};
a.kiroStatus = () => delay<KiroStatus>({ ...kiroState });
a.components = () => delay<ComponentList>({ list: [{
  id: 'kiro', name: 'kiro.rs', installed: true, custom: false, version: '0.9.9', latest: '0.9.9', updateAvailable: false,
  checkedAt: now - 10 * 60_000, checkError: null, autoUpdate: true, busy: 0, pending: false, updatedBy: 'server', installable: true, job: null,
  service: { state: 'ready', error: null, enabled: true, outdated: false, port: 21395, accounts: { total: 4, usable: 1 } },
}, {
  id: 'kirocli', name: 'Kiro CLI', installed: true, custom: false, version: '1.21.0', latest: '1.21.0', updateAvailable: false,
  checkedAt: now - 10 * 60_000, checkError: null, autoUpdate: true, busy: 0, pending: false, updatedBy: 'server', installable: true, job: null,
}] });
a.kiroLogin = () => delay<AccountLogin>({ loginId: 'k-L1', status: 'waiting', userCode: 'ABCD-1234', url: 'https://view.awsapps.com/start/#/device', accountId: null, error: null });
a.kiroLoginStatus = () => delay<AccountLogin>({ loginId: 'k-L1', status: 'waiting', userCode: 'ABCD-1234', url: 'https://view.awsapps.com/start/#/device', accountId: null, error: null });
a.kiroLoginCancel = () => delay({ ok: true });
a.kiroBalance = (id: string) => delay<KiroBalance>(kiroBalances[id] ?? kiroBalances.k1!);

a.agyAccounts = () => delay<AgyAccountList>({
  installed: agyInstalled,
  list: agyList.map((e) => ({ ...e })),
  login: agyLoginState && (agyLoginState.status === 'starting' || agyLoginState.status === 'waiting') ? { ...agyLoginState } : null,
});
a.switchAgyAccount = (id: string) => {
  for (const e of agyList) e.active = e.id === id;
  return delay({ ok: true });
};
a.startAgyLogin = (o: { label?: string; accountId?: string }) => {
  agyLoginSeq += 1;
  agyPendingMeta = { label: o.label ?? '', accountId: o.accountId };
  agyLoginState = {
    loginId: `agy-L${agyLoginSeq}`,
    status: 'waiting',
    url: `https://accounts.google.com/o/oauth2/v2/auth?client_id=mock-agy&state=${agyLoginSeq}`,
    accountId: null,
    error: null,
  };
  return delay({ ...agyLoginState });
};
a.agyLogin = () => delay(agyLoginState ? { ...agyLoginState } : { loginId: 'none', status: 'failed', url: null, accountId: null, error: '登录不存在' });
a.submitAgyCode = () => {
  agySubmitCount += 1;
  if (agyLoginState) {
    if (agySubmitCount === 1) {
      // 第一次提交模拟授权码错误，agy 直接退出（status='failed'）
      agyLoginState = { ...agyLoginState, status: 'failed', error: '授权码无效或已过期，请重新登录' };
    } else {
      const target = agyPendingMeta.accountId ? agyList.find((x) => x.id === agyPendingMeta.accountId) : undefined;
      let id: string;
      if (target) {
        target.loggedIn = true;
        id = target.id;
      } else {
        id = `agy-new-${agyLoginSeq}`;
        agyList.push({
          id,
          label: agyPendingMeta.label,
          email: `new.user${agyLoginSeq}@example.com`,
          quota: null,
          plan: null,
          loggedIn: true,
          active: false,
          isDefault: false,
          running: 0,
        });
      }
      agyLoginState = { ...agyLoginState, status: 'done', accountId: id, error: null };
    }
  }
  return delay({ ok: true }, 120);
};
a.cancelAgyLogin = () => {
  agyLoginState = null;
  return delay({ ok: true });
};
a.removeAgyAccount = (id: string) => {
  const i = agyList.findIndex((e) => e.id === id);
  if (i >= 0) agyList.splice(i, 1);
  return delay({ ok: true });
};
a.setAgyLabel = (id: string, label: string) => {
  const hit = agyList.find((e) => e.id === id);
  if (hit) hit.label = label;
  return delay({ ok: true });
};

const codexInstalled = codexParam !== 'missing';
const codexList: CodexAccountEntry[] = codexParam === 'none' || codexParam === 'missing' ? [] : [
  {
    id: 'default', label: '', email: 'dev@openai.com', plan: 'plus', planType: 'plus', authMode: 'chatgpt',
    loggedIn: true, active: true, isDefault: true, running: 0,
    quota: {
      fetchedAt: now,
      planType: 'plus',
      groups: [{
        limitId: 'codex',
        primary: { usedPercent: 42, windowMins: 300, resetsAt: now + 2.4 * H },
        secondary: { usedPercent: 18, windowMins: 10080, resetsAt: now + 4 * D },
      }],
    },
  },
  {
    id: 'codex-pro', label: '主力 Pro', email: 'pro@studio.dev', plan: 'pro', planType: 'pro', authMode: 'chatgpt',
    loggedIn: true, active: false, isDefault: false, running: 1,
    quota: {
      fetchedAt: now,
      planType: 'pro',
      groups: [{
        limitId: 'codex',
        primary: { usedPercent: 86, windowMins: 300, resetsAt: now + 55 * 60_000 },
        secondary: { usedPercent: 92, windowMins: 10080, resetsAt: now + 2.5 * D },
      }],
    },
  },
  {
    id: 'codex-api', label: 'API 备用', email: null, plan: null, planType: null, authMode: 'apiKey',
    loggedIn: true, active: false, isDefault: false, running: 0, quota: null,
  },
  {
    id: 'codex-off', label: '过期账号', email: 'old@example.com', plan: 'free', planType: 'free', authMode: 'chatgpt',
    loggedIn: false, active: false, isDefault: false, running: 0, quota: null,
  },
];
let codexLoginState: AccountLogin | null = null;
let codexLoginSeq = 0;

a.codexAccounts = () => delay<CodexAccountList>({
  installed: codexInstalled,
  list: codexList.map((e) => ({ ...e })),
  login: codexLoginState && (codexLoginState.status === 'starting' || codexLoginState.status === 'waiting') ? { ...codexLoginState } : null,
});
a.switchCodexAccount = (id: string) => {
  for (const e of codexList) e.active = e.id === id;
  return delay({ ok: true });
};
a.startCodexLogin = (o: { method: CodexLoginMethod; label?: string; accountId?: string; apiKey?: string }) => {
  codexLoginSeq += 1;
  if (o.method === 'apiKey') {
    const id = o.accountId ?? `codex-api-${codexLoginSeq}`;
    if (!o.accountId) {
      codexList.push({
        id, label: o.label || `API ${codexLoginSeq}`, email: null, plan: null, planType: null, authMode: 'apiKey',
        loggedIn: true, active: false, isDefault: false, running: 0, quota: null,
      });
    }
    codexLoginState = { loginId: `codex-L${codexLoginSeq}`, method: 'apiKey', status: 'done', url: null, accountId: id, error: null };
    return delay({ ...codexLoginState });
  }
  codexLoginState = o.method === 'deviceAuth'
    ? {
        loginId: `codex-L${codexLoginSeq}`,
        method: 'deviceAuth',
        status: 'waiting',
        url: 'https://auth.openai.com/codex/device',
        userCode: 'WXYZ-9876',
        accountId: o.accountId ?? null,
        error: null,
      }
    : {
        loginId: `codex-L${codexLoginSeq}`,
        method: 'chatgpt',
        status: 'waiting',
        url: `https://auth.openai.com/oauth/authorize?state=${codexLoginSeq}`,
        accountId: o.accountId ?? null,
        error: null,
      };
  return delay({ ...codexLoginState });
};
a.codexLogin = () => delay(codexLoginState ? { ...codexLoginState } : { loginId: 'none', status: 'failed', url: null, accountId: null, error: '登录不存在' });
a.cancelCodexLogin = () => {
  codexLoginState = null;
  return delay({ ok: true });
};
a.removeCodexAccount = (id: string) => {
  const i = codexList.findIndex((e) => e.id === id);
  if (i >= 0) codexList.splice(i, 1);
  return delay({ ok: true });
};
a.dedupeCodexAccounts = () => delay({ removed: 0, skipped: 0 });
a.setCodexLabel = (id: string, label: string) => {
  const hit = codexList.find((e) => e.id === id);
  if (hit) hit.label = label;
  return delay({ ok: true });
};

// ---- Pi：订阅登录 / API Key / 自定义接口 三种账号；订阅登录模拟「选登录方式 → 打开链接 + 粘贴授权码」两步提问 ----
const piInstalled = piParam !== 'missing';
const piList: PiAccountEntry[] = piParam === 'none' || piParam === 'missing' ? [] : [
  {
    id: 'pi-claude', label: '', provider: 'anthropic', providerName: 'Anthropic', authType: 'oauth', plan: 'Claude Pro / Max',
    loggedIn: true, active: true, running: 1, email: 'me@studio.dev', quota: null,
  },
  {
    id: 'pi-ds', label: 'DeepSeek 备用', provider: 'deepseek', providerName: 'DeepSeek', authType: 'apiKey', plan: null,
    loggedIn: true, active: false, running: 0, email: null, quota: null,
  },
  {
    id: 'pi-gw', label: '公司网关', provider: 'cosyee-custom', providerName: 'llm.example.com', authType: 'custom', plan: null,
    loggedIn: true, active: false, running: 0, email: null, quota: null,
  },
  {
    id: 'pi-off', label: '', provider: 'openai-codex', providerName: 'ChatGPT Plus / Pro (Codex)', authType: 'oauth', plan: 'ChatGPT Plus / Pro',
    loggedIn: false, authError: '令牌已失效', active: false, running: 0, email: 'old@example.com', quota: null,
  },
];
let piLoginState: AccountLogin | null = null;
let piLoginSeq = 0;
let piLoginTimer: number | undefined;
a.piAccounts = () => delay<PiAccountList>({
  installed: piInstalled,
  list: piList.map((e) => ({ ...e })),
  login: piLoginState && (piLoginState.status === 'starting' || piLoginState.status === 'waiting') ? { ...piLoginState } : null,
});
a.switchPiAccount = (id: string) => {
  for (const e of piList) e.active = e.id === id;
  return delay({ ok: true });
};
const piFinish = (o: { provider: string; label?: string; accountId?: string; method: PiLoginMethod }) => {
  const id = o.accountId ?? `pi-${piLoginSeq}`;
  if (!piList.some((e) => e.id === id)) {
    piList.push({
      id, label: o.label ?? '', provider: o.provider, providerName: o.provider, authType: o.method, plan: null,
      loggedIn: true, active: false, running: 0, email: null, quota: null,
    });
  }
  piLoginState = { ...piLoginState!, status: 'done', accountId: id, prompt: null, progress: null };
};
a.startPiLogin = (o: { method: PiLoginMethod; provider: string; label?: string; accountId?: string }) => {
  piLoginSeq += 1;
  window.clearTimeout(piLoginTimer);
  piLoginState = { loginId: `pi-L${piLoginSeq}`, provider: o.provider, status: 'starting', url: null, accountId: o.accountId ?? null, error: null, progress: '正在启动 Pi 登录…' };
  if (o.method !== 'oauth') {
    piFinish(o);
    return delay({ ...piLoginState });
  }
  piLoginTimer = window.setTimeout(() => {
    piLoginState = {
      ...piLoginState!, status: 'waiting', progress: null,
      prompt: { id: 'p1', kind: 'select', message: '选择登录方式', options: [
        { id: 'browser', label: '浏览器登录', description: '本机打开浏览器授权' },
        { id: 'manual', label: '手动粘贴授权码', description: '远程或无浏览器时使用' },
      ] },
    };
  }, 600);
  (a as { __piStart?: typeof o }).__piStart = o;
  return delay({ ...piLoginState });
};
a.piLogin = () => delay(piLoginState ? { ...piLoginState } : { loginId: 'none', status: 'failed', url: null, accountId: null, error: '登录不存在' });
a.answerPiLogin = (_loginId: string, promptId: string) => {
  if (!piLoginState) return delay({ ok: true });
  if (promptId === 'p1') {
    piLoginState = {
      ...piLoginState, status: 'waiting',
      url: `https://claude.ai/oauth/authorize?code=true&state=mock${piLoginSeq}`,
      prompt: { id: 'p2', kind: 'code', message: '在浏览器完成授权后，把页面上显示的授权码粘贴到这里' },
    };
  } else {
    piLoginState = { ...piLoginState, prompt: null, progress: '正在换取令牌…' };
    const start = (a as { __piStart?: { provider: string; label?: string; accountId?: string; method: PiLoginMethod } }).__piStart!;
    piLoginTimer = window.setTimeout(() => piFinish(start), 900);
  }
  return delay({ ok: true });
};
a.cancelPiLogin = () => {
  window.clearTimeout(piLoginTimer);
  piLoginState = null;
  return delay({ ok: true });
};
a.removePiAccount = (id: string) => {
  const i = piList.findIndex((e) => e.id === id);
  if (i >= 0) piList.splice(i, 1);
  return delay({ ok: true });
};
a.dedupePiAccounts = () => delay({ removed: 0, skipped: 0 });
a.setPiLabel = (id: string, label: string) => {
  const hit = piList.find((e) => e.id === id);
  if (hit) hit.label = label;
  return delay({ ok: true });
};

a.dshAccounts = () => delay<DshAccountList>({ installed: true, list: [], login: null });
a.startDshLogin = () => delay<AccountLogin>({ loginId: 'dsh-L1', status: 'waiting', url: 'https://platform.deepseek.com/oauth', accountId: null, error: null });
a.dshLogin = () => delay<AccountLogin>({ loginId: 'dsh-L1', status: stateParam === 'failed' ? 'failed' : 'waiting', url: 'https://platform.deepseek.com/oauth', accountId: null, error: stateParam === 'failed' ? '授权已过期' : null });
a.cancelDshLogin = () => delay({ ok: true });

a.codebuddyAccounts = () => delay<CodeBuddyAccountList>({ installed: true, list: [], login: null, localImport: { available: false, nickname: null, added: false } });
a.startCodeBuddyLogin = () => delay<AccountLogin>({ loginId: 'cb-L1', status: 'waiting', url: 'https://codebuddy.ai/oauth/login?state=mock', accountId: null, error: null });
a.codebuddyLogin = () => delay<AccountLogin>({ loginId: 'cb-L1', status: stateParam === 'failed' ? 'failed' : 'waiting', url: 'https://codebuddy.ai/oauth/login?state=mock', accountId: null, error: stateParam === 'failed' ? '登录已超时' : null });
a.cancelCodeBuddyLogin = () => delay({ ok: true });

a.accountLogin = () => delay<AccountLogin>({ loginId: 'cl-L1', status: stateParam === 'failed' ? 'failed' : 'waiting', url: 'https://claude.ai/oauth/authorize?client_id=mock', accountId: null, error: stateParam === 'failed' ? '登录已超时，请重试' : null });
a.startAccountLogin = () => delay<AccountLogin>({ loginId: 'cl-L1', status: 'waiting', url: 'https://claude.ai/oauth/authorize?client_id=mock', accountId: null, error: null });
a.cancelAccountLogin = () => delay({ ok: true });

a.modelMapOptions = () => delay({ source: { label: 'kiro.rs', autoUpdates: true }, models: ['claude-opus-4-5', 'claude-sonnet-4-5', 'claude-haiku-4-5'] });
a.saveModelMap = () => delay({ ok: true });

if (params.get('dlg') === 'kiro' && stateParam === 'waiting') {
  kiroState = { ...kiroState, login: { loginId: 'k-L1', status: 'waiting', userCode: 'ABCD-1234', url: 'https://view.awsapps.com/start/#/device', accountId: null, error: null } };
} else if (params.get('dlg') === 'kiro' && stateParam === 'failed') {
  kiroState = { ...kiroState, login: { loginId: 'k-L1', status: 'failed', userCode: null, url: null, accountId: null, error: '用户拒绝了授权请求' } };
}

function mockResume(kind: string): AccountLogin | undefined {
  if (stateParam !== 'waiting' && stateParam !== 'failed') return undefined;
  if (stateParam === 'failed') {
    return { loginId: `${kind}-fail`, status: 'failed', url: null, accountId: null, error: '授权已过期或被取消，请重试' };
  }
  if (kind === 'codex') {
    return { loginId: 'codex-w', method: 'deviceAuth', status: 'waiting', userCode: 'WXYZ-9876', url: 'https://auth.openai.com/codex/device', accountId: null, error: null };
  }
  if (kind === 'agy') {
    return { loginId: 'agy-w', status: 'waiting', url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=mock-agy&state=1', accountId: null, error: null };
  }
  if (kind === 'pi') {
    return { loginId: 'pi-w', provider: 'anthropic', status: 'waiting', url: 'https://claude.ai/oauth/authorize?code=true&state=mock', prompt: { id: 'p2', kind: 'code', message: '在浏览器完成授权后，把页面上显示的授权码粘贴到这里' }, accountId: null, error: null };
  }
  return { loginId: `${kind}-w`, status: 'waiting', url: 'https://claude.ai/oauth/authorize?client_id=mock&scope=user', accountId: null, error: null };
}

export default function AccountDev() {
  const w = Number(params.get('w')) || 240;
  const initDlg = params.get('dlg');
  const [dlg, setDlg] = useState<string | null>(initDlg);
  const [swapped, setSwapped] = useState(false);
  const rs = list.find((e) => e.id === 'a2')!;

  const switchTarget = (t: AddTarget) => {
    setSwapped(true);
    setDlg(t);
  };
  const switchKind = (k: AddKind) => {
    setSwapped(true);
    setDlg(k === 'login' ? 'claude' : k);
  };
  const seg = (t: AddTarget) => (
    <AddTargetSeg
      target={t}
      agyDisabled={!agyInstalled}
      codexDisabled={!codexInstalled}
      piDisabled={!piInstalled}
      onChange={switchTarget}
    />
  );
  const enter = swapped ? false : undefined;

  return (
    <div style={{ height: '100dvh', display: 'flex', background: 'var(--bg)' }}>
      <aside className="cz-shell__sidebar" style={{ width: w, height: '100%' }}>
        <div className="cz-sidebar">
          <div style={{ flex: 1 }} />
          <div className="cz-sidebar__account">
            <AccountMenu account={{ name: 'cosyeey', plan: 'Pro' }} remote={remoteParam} />
          </div>
        </div>
      </aside>
      {dlg === 'claude' && (
        <AccountDialog
          resume={mockResume('claude')}
          enter={enter}
          onClose={() => setDlg(null)}
          onDone={() => {}}
          onSwitch={() => {}}
          onChangeKind={stateParam === 'form' ? switchKind : undefined}
          targetSeg={stateParam === 'form' ? seg('claude') : undefined}
        />
      )}
      {dlg === 'agy' && (
        <AgyAccountDialog
          resume={mockResume('agy')}
          enter={enter}
          onClose={() => setDlg(null)}
          onDone={() => {}}
          onSwitch={() => {}}
          targetSeg={stateParam === 'form' ? seg('agy') : undefined}
        />
      )}
      {dlg === 'codex' && (
        <CodexAccountDialog
          remote={remoteParam}
          resume={mockResume('codex')}
          enter={enter}
          onClose={() => setDlg(null)}
          onDone={() => {}}
          onSwitch={() => {}}
          targetSeg={stateParam === 'form' ? seg('codex') : undefined}
        />
      )}
      {dlg === 'pi' && (
        <PiAccountDialog
          resume={mockResume('pi')}
          enter={enter}
          onClose={() => setDlg(null)}
          onDone={() => {}}
          onSwitch={() => {}}
          targetSeg={stateParam === 'form' ? seg('pi') : undefined}
        />
      )}
      {dlg === 'dsh' && (
        <DshAccountDialog
          resume={mockResume('dsh')}
          enter={enter}
          onClose={() => setDlg(null)}
          onDone={() => {}}
          onSwitch={() => {}}
          targetSeg={stateParam === 'form' ? seg('dsh') : undefined}
        />
      )}
      {dlg === 'codebuddy' && (
        <CodeBuddyAccountDialog
          resume={mockResume('codebuddy')}
          localImport={{ available: false, nickname: null, added: false }}
          enter={enter}
          onClose={() => setDlg(null)}
          onDone={() => {}}
          onSwitch={() => {}}
          targetSeg={stateParam === 'form' ? seg('codebuddy') : undefined}
        />
      )}
      {dlg === 'kiro' && (
        <KiroAccountDialog
          enter={enter}
          onClose={() => setDlg(null)}
          onDone={() => {}}
          onSwitch={() => {}}
          onChangeKind={stateParam === 'form' ? switchKind : undefined}
          targetSeg={stateParam === 'form' ? seg('claude') : undefined}
        />
      )}
      {(dlg === 'api' || dlg === 'edit') && (
        <ApiAccountDialog
          edit={dlg === 'edit' ? { id: rs.id, label: rs.label, title: 'RS', api: rs.api! } : undefined}
          enter={enter}
          onClose={() => setDlg(null)}
          onDone={() => {}}
          onSwitch={() => {}}
          onChangeKind={dlg === 'edit' ? undefined : switchKind}
          targetSeg={dlg === 'edit' ? undefined : seg('claude')}
        />
      )}
      {dlg === 'mmap' && (
        <ModelMapDialog
          account={{
            id: 'k1',
            title: 'Kiro 个人',
            models: { alias: { opus: { id: 'claude-opus-4-5' }, sonnet: { id: 'claude-sonnet-4-5' } } },
            custom: false,
            autoUpdates: true,
          }}
          onClose={() => setDlg(null)}
          onDone={() => {}}
        />
      )}
    </div>
  );
}
