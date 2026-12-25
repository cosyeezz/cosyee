import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserDisplay, KeepLoginGroup, KeepLoginRuleSpec } from '@cosyee/shared';
import { createHandler, type HttpDeps } from '../http.js';
import { StateStore, Workspaces } from '../workspaces.js';
import { TestStores } from '../../test-setup/state-stores.js';
import type { InternalJob } from '../scheduler/types.js';
import { ensureRestoreOnStartup } from './chrome.js';
import {
  KeepLoginConflict,
  KeepLoginService,
  evaluateWithRule,
  riskBackoffHours,
  type KeepLoginSessionLike,
  type LoginRow,
  type LoginStoreLike,
  type PageSnapshot,
  type RuleSuggestContext,
} from './keepLogin.js';
import {
  createRuleVersionId,
  resolveSiteRule,
  RULE_FORMAT_VERSION,
  sanitizeErrorText,
  validateRuleSpec,
} from './keepLoginRules.js';
import { settledPage, wasWaiting } from './keepLoginPage.js';
import type { BackgroundTab } from './cdpTab.js';

const stores = new TestStores();
const tmpDirs: string[] = [];

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-keep-login-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await stores.close();
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

class FakeLoginStore implements LoginStoreLike {
  rows: LoginRow[] = [];
  groupList: KeepLoginGroup[] = [];
  ruleMap = new Map<string, Record<string, unknown>[]>();
  migratedCalls: Array<{ file: string; profiles: string[]; mail?: unknown[] }> = [];
  reportData: Record<string, unknown> | null = null;
  private rev = 1;
  private seq = 1;

  seed(row: Partial<LoginRow> & Pick<LoginRow, 'id' | 'url' | 'account'>): LoginRow {
    const full: LoginRow = {
      vaultItemId: row.vaultItemId ?? 'v_' + row.id,
      rowId: row.rowId ?? 'r_' + row.id,
      siteId: row.siteId ?? new URL(row.url).hostname.replace(/^www\./, ''),
      profile: row.profile ?? '',
      logicalId: row.logicalId ?? '',
      revision: row.revision ?? `rev_${this.rev++}`,
      conflict: row.conflict ?? false,
      paused: row.paused ?? false,
      ...(row.conflictDetails ? { conflictDetails: row.conflictDetails } : {}),
      ...(row.verifiedId ? { verifiedId: row.verifiedId } : {}),
      ...(row.local ? { local: row.local } : {}),
      ...(row.name ? { name: row.name } : {}),
      ...row,
    };
    this.rows.push(full);
    return full;
  }

  list(): LoginRow[] {
    return this.rows.map(r => ({ ...r, ...(r.local ? { local: { ...r.local } } : {}) }));
  }

  save(input: {
    id?: string;
    url?: string;
    account?: string;
    profile?: string;
    localOnly?: boolean;
    paused?: boolean;
    verifiedId?: string;
    name?: string;
  }): LoginRow {
    const existing = input.id ? this.rows.find(r => r.id === input.id) : undefined;
    if (existing) {
      let bumpRevision = false;
      if (input.url !== undefined && input.url !== existing.url) {
        existing.url = input.url;
        existing.siteId = new URL(input.url).hostname.replace(/^www\./, '');
        bumpRevision = true;
      }
      if (input.account !== undefined && input.account !== existing.account) {
        existing.account = input.account;
        bumpRevision = true;
      }
      if (input.profile !== undefined) {
        existing.profile = input.profile;
        if (!input.localOnly) {
          existing.logicalId = input.profile ? `lg_${input.profile}` : '';
          bumpRevision = true;
        }
      }
      if (input.paused !== undefined) existing.paused = input.paused;
      if (input.verifiedId !== undefined && input.verifiedId !== existing.verifiedId) {
        existing.verifiedId = input.verifiedId;
        bumpRevision = true;
      }
      if (input.name !== undefined) existing.name = input.name;
      if (bumpRevision) existing.revision = `rev_${this.rev++}`;
      return { ...existing };
    }
    const id = input.id ?? `row_${this.seq++}`;
    const url = input.url ?? 'https://example.com';
    const profile = input.profile ?? '';
    return this.seed({
      id,
      url,
      account: input.account ?? '',
      profile,
      logicalId: profile ? `lg_${profile}` : '',
      paused: input.paused ?? false,
      ...(input.verifiedId ? { verifiedId: input.verifiedId } : {}),
      ...(input.name ? { name: input.name } : {}),
    });
  }

  writeLocal(id: string, revision: string, local: Record<string, unknown>): void {
    const row = this.rows.find(r => r.id === id);
    if (!row || row.revision !== revision) return;
    row.local = { ...local };
  }

  removeProfile(profile: string): void {
    for (const row of this.rows) {
      if (row.profile === profile) {
        row.profile = '';
      }
    }
  }

  groups(): KeepLoginGroup[] {
    return this.groupList.map(g => ({ ...g, sites: [...g.sites] }));
  }

  saveGroups(groups: KeepLoginGroup[]): KeepLoginGroup[] {
    this.groupList = groups.map(g => ({ ...g, sites: [...g.sites] }));
    return this.groups();
  }

  async migrate(file: string, profiles: string[], mail?: unknown[]): Promise<unknown> {
    this.migratedCalls.push({ file, profiles, mail });
    return { ok: true, imported: 0 };
  }

  migrationReport(): Record<string, unknown> | null {
    return this.reportData ? { ...this.reportData } : null;
  }

  rules(siteId: string): Record<string, unknown>[] {
    return (this.ruleMap.get(siteId) ?? []).map(v => ({ ...v }));
  }

  appendRule(siteId: string, version: Record<string, unknown>): void {
    const list = this.ruleMap.get(siteId) ?? [];
    list.push({ ...version });
    this.ruleMap.set(siteId, list);
  }
}

function fakeSession(display: BrowserDisplay = 'hidden', userControl = false): KeepLoginSessionLike {
  return {
    isUserControl: () => userControl,
    displayState: () => display,
    cdpUrl: async () => 'ws://127.0.0.1:9222/fake',
  };
}

function fakeScheduler() {
  const jobs = new Map<string, { spec: InternalJob; paused: boolean }>();
  return {
    jobs,
    upsertKeyed: (spec: InternalJob, key: string) => {
      const id = `${spec.id}:${key}`;
      jobs.set(id, { spec, paused: false });
      return id;
    },
    pause: (id: string) => { const j = jobs.get(id); if (j) j.paused = true; },
    resume: (id: string) => { const j = jobs.get(id); if (j) j.paused = false; },
    unregister: (id: string) => jobs.delete(id),
    reschedule: () => {},
  };
}

describe('ensureRestoreOnStartup', () => {
  it('Default 目录和 Preferences 均不存在时创建目录与只含 session.restore_on_startup=1 的文件', () => {
    const profileDir = mkTmp();
    const ok = ensureRestoreOnStartup(profileDir);
    expect(ok).toBe(true);
    const prefPath = path.join(profileDir, 'Default', 'Preferences');
    expect(fs.existsSync(prefPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(prefPath, 'utf8'))).toEqual({
      session: { restore_on_startup: 1 },
    });
    expect(fs.readdirSync(path.join(profileDir, 'Default'))).toEqual(['Preferences']);
  });

  it('已有 Preferences 时只改 session.restore_on_startup=1，保留其他所有键', () => {
    const profileDir = mkTmp();
    const defaultDir = path.join(profileDir, 'Default');
    fs.mkdirSync(defaultDir, { recursive: true });
    const prefPath = path.join(defaultDir, 'Preferences');
    fs.writeFileSync(prefPath, JSON.stringify({
      profile: { name: 'Person 1' },
      session: { restore_on_startup: 4, startup_urls: ['https://example.com'] },
    }));
    expect(ensureRestoreOnStartup(profileDir)).toBe(true);
    expect(JSON.parse(fs.readFileSync(prefPath, 'utf8'))).toEqual({
      profile: { name: 'Person 1' },
      session: { restore_on_startup: 1, startup_urls: ['https://example.com'] },
    });
  });

  it('Preferences JSON 解析失败时记日志并放弃，绝不覆盖原文件', () => {
    const profileDir = mkTmp();
    const defaultDir = path.join(profileDir, 'Default');
    fs.mkdirSync(defaultDir, { recursive: true });
    const prefPath = path.join(defaultDir, 'Preferences');
    fs.writeFileSync(prefPath, '{ broken json !!!', 'utf8');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(ensureRestoreOnStartup(profileDir)).toBe(false);
    expect(fs.readFileSync(prefPath, 'utf8')).toBe('{ broken json !!!');
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });
});

describe('evaluateWithRule 与安全规则引擎', () => {
  const googleRule = resolveSiteRule('google.com', []).spec;

  it('严格区分五种状态，绝不凭正文任意邮箱或公开主页判已登录', () => {
    // in: 仅当可见身份控件提供匹配账号
    expect(evaluateWithRule({
      finalUrl: 'https://myaccount.google.com/',
      title: 'Google Account',
      text: 'Security & sign-in',
      status: 200,
      complete: true,
      signedIn: true,
      account: 'alice@example.org',
    }, 'alice@example.org', undefined, googleRule).status).toBe('in');

    // 正文里出现目标邮箱但无可见身份控件：严禁判 in
    expect(evaluateWithRule({
      finalUrl: 'https://myaccount.google.com/',
      title: 'Google Account',
      text: 'Contact support at alice@example.org for help',
      status: 200,
      complete: true,
      signedIn: false,
      account: '',
    }, 'alice@example.org', undefined, googleRule).status).toBe('unknown');

    // 公开主页 / 跨子域主机：严禁判 in
    expect(evaluateWithRule({
      finalUrl: 'https://evil.google.com/',
      title: 'Google',
      text: 'Dashboard',
      status: 200,
      complete: true,
      signedIn: true,
      account: 'alice@example.org',
    }, 'alice@example.org', undefined, googleRule).status).toBe('unknown');

    // mismatch
    const mis = evaluateWithRule({
      finalUrl: 'https://myaccount.google.com/',
      title: 'Google Account',
      text: 'Security',
      status: 200,
      complete: true,
      signedIn: true,
      account: 'bob@example.org',
    }, 'alice@example.org', undefined, googleRule);
    expect(mis.status).toBe('mismatch');
    expect(mis.actual).toBe('bob@example.org');

    // out
    expect(evaluateWithRule({
      finalUrl: 'https://accounts.google.com/signin',
      title: 'Sign in - Google Accounts',
      text: 'Please sign in to continue',
      status: 200,
      complete: true,
      signedIn: false,
    }, 'alice@example.org', undefined, googleRule).status).toBe('out');

    // error: 429 风控限流
    const err = evaluateWithRule({
      finalUrl: 'https://myaccount.google.com/',
      title: 'Too Many Requests',
      text: 'Rate limit exceeded',
      status: 429,
      complete: true,
    }, 'alice@example.org', undefined, googleRule);
    expect(err.status).toBe('error');
    expect(err.risk).toBe(true);
  });

  it('严格白名单、精确主机、禁止危险正则(ReDoS)与硬编码邮箱，错误文本脱敏', () => {
    expect(validateRuleSpec({ hosts: ['example.com'], script: 'alert(1)' }, 'example.com').ok).toBe(false);
    expect(validateRuleSpec({ hosts: ['evil.com'] }, 'example.com').ok).toBe(false);
    expect(validateRuleSpec({ hosts: ['sub.example.com'] }, 'example.com').ok).toBe(false);
    expect(validateRuleSpec({ hosts: ['*.example.com'] }, 'example.com').ok).toBe(false);
    expect(validateRuleSpec({ hosts: ['example.com'], loggedInTextPatterns: ['alice@example.com'] }, 'example.com').ok).toBe(false);
    expect(validateRuleSpec({ hosts: ['example.com'], loggedInTextPatterns: ['(a+)+$'] }, 'example.com').ok).toBe(false);
    expect(validateRuleSpec({ hosts: ['example.com'], loggedInTextPatterns: ['Dashboard'] }, 'example.com').ok).toBe(true);

    const sanitized = sanitizeErrorText(new Error('Failed for alice@example.org?token=secret123456789012345678901234'));
    expect(sanitized).not.toContain('alice@example.org');
    expect(sanitized).not.toContain('secret123456');
  });

  it('分叉检测、合并多头收敛与不兼容格式版本回退', () => {
    const v1 = {
      id: 'rv_1',
      parent: 'generic:1',
      siteId: 'example.com',
      formatVersion: RULE_FORMAT_VERSION,
      summary: 'v1',
      createdAt: 100,
      source: 'user',
      rule: { hosts: ['example.com'], loggedInTextPatterns: ['Dashboard'] },
    };
    const v2a = { ...v1, id: 'rv_2a', parent: 'rv_1', createdAt: 200 };
    const v2b = { ...v1, id: 'rv_2b', parent: 'rv_1', createdAt: 201 };

    const forked = resolveSiteRule('example.com', [v1, v2a, v2b]);
    expect(forked.forked).toBe(true);
    expect(forked.fallbackSource).toBe('generic');
    expect(forked.heads.map(h => h.id)).toEqual(['rv_2a', 'rv_2b']);

    // 合并版本带 mergedParents 收敛为单一头
    const merged = {
      ...v1,
      id: createRuleVersionId(),
      parent: 'rv_2a',
      mergedParents: ['rv_2a', 'rv_2b'],
      source: 'merge',
      createdAt: 300,
    };
    const resolved = resolveSiteRule('example.com', [v1, v2a, v2b, merged]);
    expect(resolved.forked).toBe(false);
    expect(resolved.version).toBe(merged.id);
    expect(resolved.heads).toHaveLength(1);

    const future = resolveSiteRule('example.com', [{ ...v1, id: 'rv_future', formatVersion: 99 }]);
    expect(future.error).toContain('99');
  });

  it('riskBackoffHours 递增 6h / 24h / 72h', () => {
    expect(riskBackoffHours(1)).toBe(6);
    expect(riskBackoffHours(2)).toBe(24);
    expect(riskBackoffHours(3)).toBe(72);
    expect(riskBackoffHours(10)).toBe(72);
  });

  it('settledPage 等待临时验证页完成', async () => {
    let calls = 0;
    const tab = {
      status: () => (calls === 1 ? 403 : 200),
      evaluate: async () => {
        calls++;
        if (calls === 1) {
          return { finalUrl: 'https://linux.do', title: 'Just a moment...', text: 'Checking your browser', status: 403, startedAt: 1, complete: true, signedIn: false, account: '' };
        }
        return { finalUrl: 'https://linux.do', title: 'LINUX DO', text: '社区内容', status: 200, startedAt: 2, complete: true, signedIn: true, account: 'u1' };
      },
    } as unknown as BackgroundTab;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => { fn(); return 0 as unknown as NodeJS.Timeout; }) as typeof setTimeout);
    const snap = await settledPage(tab);
    expect(snap.status).toBe(200);
    expect(wasWaiting('临时验证页尚未完成')).toBe(true);
  });
});

describe('KeepLoginService 核心验收场景', () => {
  it('冲突优先于本机缺少映射，并透出 conflictDetails', () => {
    const store = new FakeLoginStore();
    store.seed({
      id: 'c1',
      siteId: 'github.com',
      url: 'https://github.com',
      account: 'alice@example.org',
      profile: '',
      logicalId: 'lg_1',
      conflict: true,
      conflictDetails: [
        { account: 'alice@example.org', profile: 'p1', device: 'MacBook' },
        { account: 'bob@example.org', profile: 'p1', device: 'Windows' },
      ],
    });
    store.seed({
      id: 'c2',
      siteId: 'example.com',
      url: 'https://example.com',
      account: 'carol@example.org',
      profile: 'p2',
      logicalId: 'lg_2',
      conflict: true,
    });

    const svc = new KeepLoginService({
      store,
      listProfiles: () => ['p2'],
      getSession: () => fakeSession(),
      scheduler: fakeScheduler(),
    });

    const item1 = svc.get('c1');
    expect(item1.status).toBe('unknown');
    expect(item1.reason).toContain('冲突');
    expect(item1.conflictDetails).toHaveLength(2);
    expect(item1.conflictDetails?.[0]?.device).toBe('MacBook');

    const item2 = svc.get('c2');
    expect(item2.conflictDetails?.[0]?.account).toBe('carol@example.org');
  });

  it('verifyId 强校验候选 ID，拒绝伪造或非当前检查候选的 verifiedId', async () => {
    const store = new FakeLoginStore();
    store.seed({
      id: 'b1',
      siteId: 'bilibili.com',
      url: 'https://www.bilibili.com',
      account: 'my_nick',
      profile: 'default',
      logicalId: 'lg_default',
    });

    const svc = new KeepLoginService({
      store,
      listProfiles: () => ['default'],
      getSession: () => fakeSession(),
      visitTab: async () => ({
        finalUrl: 'https://www.bilibili.com/',
        title: 'Bilibili',
        text: '首页',
        status: 200,
        complete: true,
        signedIn: true,
        userId: 'uid_9527',
      }),
      scheduler: fakeScheduler(),
    });

    // 尚未检查前无 candidateUserId，拒绝任意 verifyId
    await expect(svc.action('b1', 'verifyId', { verifiedId: 'uid_9527' })).rejects.toThrow(KeepLoginConflict);

    const checked = await svc.checkNow('b1');
    expect(checked.status).toBe('unknown');
    expect(checked.candidateUserId).toBe('uid_9527');

    // 与候选不一致的 ID 被拒绝
    await expect(svc.action('b1', 'verifyId', { verifiedId: 'uid_forged' })).rejects.toThrow(KeepLoginConflict);

    // 与候选一致时允许确认
    const verified = await svc.action('b1', 'verifyId', { verifiedId: 'uid_9527' });
    expect(verified.verifiedId).toBe('uid_9527');
  });

  it('Linux.do 冷却展示三个独立时间，24 小时到期自动广播 browser.login.changed', async () => {
    vi.useFakeTimers();
    let now = 1_700_000_000_000;
    const store = new FakeLoginStore();
    store.seed({
      id: 'ld1',
      siteId: 'linux.do',
      url: 'https://linux.do',
      account: 'dev_user',
      profile: 'default',
      logicalId: 'lg_default',
    });

    const onChanged = vi.fn();
    let mode: 'in' | 'risk' = 'in';
    const visitTab = vi.fn(async (): Promise<PageSnapshot> => {
      if (mode === 'in') {
        return { finalUrl: 'https://linux.do/', title: 'LINUX DO', text: 'ok', status: 200, complete: true, signedIn: true, account: 'dev_user' };
      }
      return { finalUrl: 'https://linux.do/', title: 'Rate limit', text: '429', status: 429, complete: true };
    });

    const svc = new KeepLoginService({
      store,
      listProfiles: () => ['default'],
      getSession: () => fakeSession(),
      visitTab,
      scheduler: fakeScheduler(),
      onChanged,
      now: () => now,
      random: () => 0,
    });
    svc.start();

    const first = await svc.checkNow('ld1');
    expect(first.status).toBe('in');
    const callsBeforeExpiry = onChanged.mock.calls.length;

    // 推进 24 小时后触发到期广播且状态转为 unknown
    now += 24 * 3_600_000 + 20;
    await vi.advanceTimersByTimeAsync(24 * 3_600_000 + 20);
    expect(onChanged.mock.calls.length).toBeGreaterThan(callsBeforeExpiry);
    expect(svc.get('ld1').status).toBe('unknown');
    expect(svc.get('ld1').reason).toContain('24 小时');

    // 触发 429 冷却后拒绝手动检查
    mode = 'risk';
    const risked = await svc.checkNow('ld1');
    expect(risked.status).toBe('error');
    expect(risked.cooldownUntil).toBe(now + 6 * 3_600_000);
    await expect(svc.checkNow('ld1')).rejects.toThrow(KeepLoginConflict);
    svc.stop();
  });

  it('旧检查发起前复核：排队期间目标换绑时直接取消且不访问站点', async () => {
    const store = new FakeLoginStore();
    store.seed({ id: 'q1', url: 'https://example.com', account: 'a@example.org', profile: 'p1', logicalId: 'lg_p1' });
    store.seed({ id: 'q2', url: 'https://example.com', account: 'b@example.org', profile: 'p2', logicalId: 'lg_p2' });

    let releaseFirst!: (s: PageSnapshot) => void;
    const visitTab = vi.fn((_cdp: string, _url: string) => {
      if (visitTab.mock.calls.length === 1) {
        return new Promise<PageSnapshot>(r => { releaseFirst = r; });
      }
      return Promise.resolve({ finalUrl: 'https://example.com/', title: 'OK', text: 'ok', status: 200, complete: true, signedIn: true, account: 'b@example.org' });
    });

    const svc = new KeepLoginService({
      store,
      listProfiles: () => ['p1', 'p2', 'p3'],
      getSession: () => fakeSession(),
      visitTab,
      scheduler: fakeScheduler(),
    });

    const p1 = svc.checkNow('q1');
    const p2 = svc.checkNow('q2');
    await new Promise(r => setTimeout(r, 0));

    // q2 还在队列中等待时被换绑到 p3
    svc.upsert({ id: 'q2', profile: 'p3' });
    releaseFirst({ finalUrl: 'https://example.com/', title: 'OK', text: 'ok', status: 200, complete: true, signedIn: true, account: 'a@example.org' });

    await p1;
    await expect(p2).rejects.toThrow(KeepLoginConflict);
    // q2 绝未触发第二次 visitTab
    expect(visitTab).toHaveBeenCalledTimes(1);
  });

  it('RuleButton 协议 rulePropose({expected,marker,parent})：服务端模型建议、草稿持久化、父版本校验与分叉合并', async () => {
    const store = new FakeLoginStore();
    store.seed({ id: 's1', siteId: 'demo.test', url: 'https://demo.test', account: 'alice@example.org', profile: 'p1', logicalId: 'lg_p1' });
    store.seed({ id: 's2', siteId: 'demo.test', url: 'https://demo.test', account: 'bob@example.org', profile: 'p2', logicalId: 'lg_p2' });

    const seenContexts: RuleSuggestContext[] = [];
    const suggestRule = vi.fn(async (ctx: RuleSuggestContext) => {
      seenContexts.push(ctx);
      return {
        summary: `添加退出标志「${ctx.marker}」`,
        rule: {
          hosts: ['demo.test'],
          loggedOutTitlePatterns: ['sign in'],
          loggedOutTextPatterns: [ctx.marker],
          accountMatch: 'verified_id_first',
        } satisfies KeepLoginRuleSpec,
      };
    });

    const svc = new KeepLoginService({
      store,
      listProfiles: () => ['p1', 'p2'],
      getSession: () => fakeSession(),
      suggestRule,
      visitTab: async () => ({
        finalUrl: 'https://demo.test/gate',
        title: 'Demo Portal',
        text: 'Session Expired Please Re-Auth',
        status: 200,
        complete: true,
        signedIn: false,
      }),
      scheduler: fakeScheduler(),
      now: () => 1_700_000_000_000,
    });

    // 未检查前缺少服务端脱敏证据：失败并保存安全草稿，绝不自动生效
    const beforeCheck = await svc.action('s1', 'rulePropose', {
      expected: 'out',
      marker: 'Session Expired',
      parent: 'generic:1',
    });
    expect(beforeCheck.ok).toBe(false);
    expect(beforeCheck.autoSaved).toBe(false);
    expect(beforeCheck.draft?.summary).toContain('Session Expired');

    const histDraft = await svc.action('s1', 'ruleHistory');
    expect(histDraft.fallbackSource).toBe('generic');
    expect(histDraft.draft?.summary).toContain('Session Expired');
    // 绝不暴露账号原文给模型路由
    expect(JSON.stringify(seenContexts[0])).not.toContain('alice@example.org');

    // 先执行一次真实检查，记录服务端脱敏证据
    const checked = await svc.checkNow('s1');
    expect(checked.status).toBe('unknown');

    // 父版本不匹配（含首次 generic:1）被拒绝
    const wrongParent = await svc.action('s1', 'rulePropose', {
      expected: 'out',
      marker: 'Session Expired',
      parent: 'wrong_parent',
    });
    expect(wrongParent.ok).toBe(false);
    expect(wrongParent.validation.gaps.some((g: string) => g.includes('父版本'))).toBe(true);

    // 使用正确父版本 generic:1：服务端模型建议 + 脱敏当前证据 + 固定四分支回归全部通过，自动保存并清除草稿
    const saved = await svc.action('s1', 'rulePropose', {
      expected: 'out',
      marker: 'Session Expired',
      parent: 'generic:1',
    });
    expect(saved.ok).toBe(true);
    expect(saved.autoSaved).toBe(true);
    expect(saved.version.parent).toBe('generic:1');
    expect(svc.get('s1').ruleSource).toBe('user');
    expect(svc.get('s2').ruleVersion).toBe(saved.version.id);
    expect((await svc.action('s1', 'ruleHistory')).draft).toBeUndefined();

    // 模拟多端同步产生分叉：不传 merge: true 禁止回滚，传 merge: true 合并收敛为单头
    const forkB = {
      id: 'rv_fork_b',
      parent: 'generic:1',
      siteId: 'demo.test',
      formatVersion: RULE_FORMAT_VERSION,
      summary: 'remote branch',
      createdAt: 1_700_000_000_500,
      source: 'user',
      rule: { hosts: ['demo.test'], loggedOutTitlePatterns: ['sign in'], loggedOutTextPatterns: ['Session Expired'] },
    };
    store.appendRule('demo.test', forkB);
    expect(svc.get('s1').ruleForked).toBe(true);

    await expect(svc.action('s1', 'ruleRollback', { targetVersionId: saved.version.id })).rejects.toThrow(KeepLoginConflict);
    const merged = await svc.action('s1', 'ruleRollback', { targetVersionId: saved.version.id, merge: true });
    expect(merged.ok).toBe(true);
    expect(merged.version.source).toBe('merge');
    expect(merged.version.mergedParents).toHaveLength(2);
    expect(svc.get('s1').ruleForked).toBeUndefined();
  });

  it('不能在本机打开的身份不自动保活并给出原因，放开后恢复', () => {
    const store = new FakeLoginStore();
    store.seed({ id: 'n1', url: 'https://example.com', account: 'a@example.org', profile: 'default', logicalId: 'lg_default' });
    const sched = fakeScheduler();
    let blocked: string | undefined = '这个浏览器身份选了节点';
    const svc = new KeepLoginService({
      store, listProfiles: () => ['default'], getSession: () => fakeSession(), scheduler: sched, profileBlocked: () => blocked,
    });
    svc.start();
    expect(sched.jobs.size).toBe(0);
    expect(svc.get('n1').nextReason).toBe(blocked);
    blocked = undefined;
    svc.onStoreChanged();
    expect(sched.jobs.size).toBe(1);
    expect(svc.get('n1').nextReason).not.toContain('节点');
    blocked = '这个浏览器身份选了节点';
    svc.onStoreChanged();
    expect(sched.jobs.size).toBe(0);
    svc.stop();
  });

  it('迁移完成前不调度，快照离线复核期间禁止调度与检查', async () => {
    const store = new FakeLoginStore();
    store.seed({ id: 'm1', url: 'https://example.com', account: 'a@example.org', profile: 'default', logicalId: 'lg_default' });
    const sched = fakeScheduler();
    let restoring = false;

    const svc = new KeepLoginService({
      store,
      listProfiles: () => ['default'],
      getSession: () => fakeSession(),
      scheduler: sched,
      awaitMigration: true,
      isSnapshotRestoring: () => restoring,
      visitTab: async () => ({ finalUrl: 'https://example.com/', title: 'OK', text: 'ok', status: 200, complete: true, signedIn: true, account: 'a@example.org' }),
    });
    svc.start();
    // 迁移未完成前不注册自动调度任务
    expect(sched.jobs.size).toBe(0);
    expect(svc.get('m1').nextReason).toContain('迁移');

    await svc.migrateFromLegacy('/tmp/nonexistent-keep-login.json');
    expect(sched.jobs.size).toBe(1);

    // 快照恢复/离线复核期间停止调度且拒绝 checkNow
    restoring = true;
    svc.onStoreChanged();
    expect(sched.jobs.size).toBe(0);
    await expect(svc.checkNow('m1')).rejects.toThrow(KeepLoginConflict);
    svc.stop();
  });

  it('HTTP 路由支持 action、migration(脱敏去 backup)、agent rule propose 与 /api/vault/snapshots，旧路由已移除', async () => {
    const store = new FakeLoginStore();
    store.seed({ id: 'k1', siteId: 'demo.test', url: 'https://demo.test', account: 'a@example.org', profile: 'default', logicalId: 'lg_default' });
    store.reportData = {
      version: 1,
      dryRun: false,
      total: 3,
      merged: 2,
      imported: 1,
      skipped: 0,
      pending: [],
      groups: 1,
      backup: { vaultBackupPath: '/secret/vault.bak', legacyBackupPath: '/secret/legacy.bak' },
      verified: { ok: true, accountCount: 3, groupCount: 1, pendingCount: 0, conflictCount: 0 },
    };
    const keepLogin = new KeepLoginService({
      store,
      listProfiles: () => ['default'],
      getSession: () => fakeSession(),
      visitTab: async () => ({
        finalUrl: 'https://demo.test/gate',
        title: 'Demo',
        text: 'Session Expired',
        status: 200,
        complete: true,
        signedIn: false,
      }),
      scheduler: fakeScheduler(),
    });
    await keepLogin.checkNow('k1');
    const snapshotReq = vi.fn(async (input: unknown) => ({ ok: true, echo: input }));

    const dir = mkTmp();
    const stateStore = stores.track(new StateStore(path.join(dir, 'state.json')));
    const workspaces = new Workspaces(stateStore);
    let port = 0;
    const handler = createHandler({
      port: () => port,
      version: '0.0.0-test',
      webDist: dir,
      workspaces,
      store: stateStore,
      sessions: {} as HttpDeps['sessions'],
      manager: {} as HttpDeps['manager'],
      host: '127.0.0.1',
      browser: { status: () => ({ profiles: [{ id: 'default', name: '默认', running: false, url: null }] }) } as unknown as HttpDeps['browser'],
      keepLogin,
      vaultSnapshots: { request: snapshotReq },
    } as unknown as HttpDeps);

    const server = http.createServer(handler);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
    const req = async (method: string, p: string, body?: unknown, extraHeaders?: Record<string, string>) => {
      const res = await fetch(`http://127.0.0.1:${port}${p}`, {
        method,
        headers: {
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...(extraHeaders ?? {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, json: await res.json().catch(() => ({})) };
    };

    try {
      const openRes = await req('POST', '/api/browser/keep-login/action', { id: 'k1', action: 'open' });
      expect(openRes.status).toBe(200);
      expect(openRes.json).toEqual({ url: 'https://demo.test', profile: 'default' });

      // 迁移报告暴露并清除 backup 字段
      const migRes = await req('GET', '/api/browser/keep-login/migration');
      expect(migRes.status).toBe(200);
      expect(migRes.json.report.total).toBe(3);
      expect('backup' in migRes.json.report).toBe(false);

      // 主会话共用非敏感规则优化入口
      const agentRule = await req('POST', '/api/browser/agent/login-rules/propose', {
        siteId: 'demo.test',
        expected: 'out',
        marker: 'Session Expired',
        parent: 'generic:1',
      });
      expect(agentRule.status).toBe(200);
      expect(agentRule.json.ok).toBe(true);
      expect(agentRule.json.autoSaved).toBe(true);
      expect(JSON.stringify(agentRule.json)).not.toContain('a@example.org');

      // 无同源头访问快照接口被拒绝
      const snapDenied = await req('POST', '/api/vault/snapshots', { action: 'status' });
      expect(snapDenied.status).toBe(403);

      // 带同源头允许转发至 snapshotService.request
      const snapOk = await req('POST', '/api/vault/snapshots', { action: 'status' }, { 'sec-fetch-site': 'same-origin' });
      expect(snapOk.status).toBe(200);
      expect(snapshotReq).toHaveBeenCalledWith({ action: 'status' });

      // 旧路由已彻底移除
      expect((await req('POST', '/api/browser/keep-login/login', { id: 'k1' })).status).toBe(404);
      expect((await req('GET', '/api/browser/keep-login/candidates?url=https://demo.test')).status).toBe(404);
    } finally {
      server.close();
    }
  });

  it('锁库清草稿、动作校验 revision、模型前后门禁、回滚核对绑定与冷却、迁移报告去 URL/路径', async () => {
    let now = 1_700_000_000_000;
    let locked = false;
    const store = new FakeLoginStore();
    store.seed({ id: 'a1', siteId: 'demo.test', url: 'https://demo.test', account: 'alice@example.org', profile: 'p1', logicalId: 'lg_p1' });
    store.seed({ id: 'u1', siteId: 'unbound.test', url: 'https://unbound.test', account: 'bob@example.org', profile: '', logicalId: '' });
    store.seed({ id: 'cf1', siteId: 'conflict.test', url: 'https://conflict.test', account: 'carol@example.org', profile: 'p1', logicalId: 'lg_p1', conflict: true });

    let onModelHook: (() => void) | undefined;
    const suggestRule = vi.fn(async (ctx: RuleSuggestContext) => {
      onModelHook?.();
      return {
        summary: `添加退出标志「${ctx.marker}」`,
        rule: {
          hosts: [ctx.siteId],
          loggedOutTitlePatterns: ['sign in'],
          loggedOutTextPatterns: [ctx.marker],
          accountMatch: 'verified_id_first',
        } satisfies KeepLoginRuleSpec,
      };
    });

    const svc = new KeepLoginService({
      store,
      listProfiles: () => ['p1'],
      getSession: () => fakeSession(),
      isVaultLocked: () => locked,
      suggestRule,
      visitTab: async () => ({
        finalUrl: 'https://demo.test/gate',
        title: 'Demo',
        text: 'Session Expired',
        status: 200,
        complete: true,
        signedIn: false,
      }),
      scheduler: fakeScheduler(),
      now: () => now,
    });

    // 1. action 传入过期 revision 时拒绝
    await expect(svc.action('a1', 'open', { revision: 'stale_rev' })).rejects.toThrow(KeepLoginConflict);

    // 2. 锁库清空 ruleDrafts
    const failedDraft = await svc.action('a1', 'rulePropose', {
      expected: 'out',
      marker: 'Session Expired',
      parent: 'generic:1',
    });
    expect(failedDraft.ok).toBe(false);
    expect((await svc.action('a1', 'ruleHistory')).draft?.summary).toContain('Session Expired');
    locked = true;
    svc.onVaultLocked();
    locked = false;
    svc.onVaultUnlocked();
    expect((await svc.action('a1', 'ruleHistory')).draft).toBeUndefined();

    // 3. 未绑定 / 冲突 / 冷却时不调用模型
    suggestRule.mockClear();
    await svc.action('u1', 'rulePropose', { expected: 'out', marker: 'Sign in', parent: 'generic:1' });
    await svc.action('cf1', 'rulePropose', { expected: 'out', marker: 'Sign in', parent: 'generic:1' });
    expect(suggestRule).not.toHaveBeenCalled();

    // 先检查 a1 获得脱敏证据
    await svc.checkNow('a1');

    // 4. 模型返回后复查：证据过期（>= 24h）拒绝自动保存
    now += 24 * 3_600_000 + 1;
    const staleRes = await svc.action('a1', 'rulePropose', {
      expected: 'out',
      marker: 'Session Expired',
      parent: 'generic:1',
    });
    expect(staleRes.ok).toBe(false);
    expect(staleRes.autoSaved).toBe(false);
    expect(staleRes.validation.gaps.some((g: string) => g.includes('24 小时'))).toBe(true);

    // 刷新证据后，模型调用期间账号换绑（revision 变更）、暂停、规则版本变化均被拦截
    await svc.checkNow('a1');
    onModelHook = () => {
      svc.upsert({ id: 'a1', account: 'alice2@example.org' });
    };
    const revChanged = await svc.action('a1', 'rulePropose', {
      expected: 'out',
      marker: 'Session Expired',
      parent: 'generic:1',
    });
    expect(revChanged.ok).toBe(false);
    expect(revChanged.autoSaved).toBe(false);
    onModelHook = undefined;

    await svc.checkNow('a1');
    onModelHook = () => {
      svc.upsert({ id: 'a1', paused: true });
    };
    const pausedRes = await svc.action('a1', 'rulePropose', {
      expected: 'out',
      marker: 'Session Expired',
      parent: 'generic:1',
    });
    expect(pausedRes.ok).toBe(false);
    expect(pausedRes.autoSaved).toBe(false);
    onModelHook = undefined;
    svc.upsert({ id: 'a1', paused: false });

    // 模型调用期间锁库（lockEpoch 变更）抛出 KeepLoginConflict 且不留草稿
    onModelHook = () => {
      locked = true;
      svc.onVaultLocked();
    };
    await expect(svc.action('a1', 'rulePropose', {
      expected: 'out',
      marker: 'Session Expired',
      parent: 'generic:1',
    })).rejects.toThrow(KeepLoginConflict);
    onModelHook = undefined;
    locked = false;
    svc.onVaultUnlocked();
    expect((await svc.action('a1', 'ruleHistory')).draft).toBeUndefined();

    // 5. ruleRollback 核对绑定与冷却
    await expect(svc.action('u1', 'ruleRollback', { targetVersionId: 'generic' })).rejects.toThrow(KeepLoginConflict);
    await expect(svc.action('cf1', 'ruleRollback', { targetVersionId: 'generic' })).rejects.toThrow(KeepLoginConflict);

    const rowA1 = store.rows.find(r => r.id === 'a1')!;
    rowA1.local = { ...(rowA1.local ?? {}), cooldownUntil: now + 60_000 };
    suggestRule.mockClear();
    const cooledPropose = await svc.action('a1', 'rulePropose', {
      expected: 'out',
      marker: 'Session Expired',
      parent: 'generic:1',
    });
    expect(cooledPropose.ok).toBe(false);
    expect(suggestRule).not.toHaveBeenCalled();
    await expect(svc.action('a1', 'ruleRollback', { targetVersionId: 'generic' })).rejects.toThrow(KeepLoginConflict);

    // 6. migrationReport 只返回必要字段，去除 backup 与 pending[].url
    store.reportData = {
      version: 1,
      dryRun: false,
      total: 2,
      merged: 1,
      imported: 1,
      skipped: 0,
      pending: [{
        sourceId: 'legacy_1',
        source: 'keep-login',
        siteId: 'demo.test',
        url: 'https://demo.test/secret-token?a=1',
        account: 'alice@example.org',
        profile: 'p1',
        reason: '需确认',
      }],
      groups: 1,
      backup: { vaultBackupPath: '/secret/vault.db', legacyBackupPath: '/secret/legacy.json' },
      extraPath: '/secret/extra',
      verified: { ok: true, accountCount: 2, groupCount: 1, pendingCount: 1, conflictCount: 0 },
    };
    const report = svc.migrationReport() as Record<string, unknown>;
    expect(report.total).toBe(2);
    expect('backup' in report).toBe(false);
    expect('extraPath' in report).toBe(false);
    const pending = report.pending as Array<Record<string, unknown>>;
    expect(pending).toHaveLength(1);
    expect(pending[0]?.siteId).toBe('demo.test');
    expect('url' in (pending[0] ?? {})).toBe(false);
    expect('account' in (pending[0] ?? {})).toBe(false);
  });
});
