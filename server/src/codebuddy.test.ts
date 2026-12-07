import { type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CODEBUDDY_CRED_FILE,
  CODEBUDDY_DENIED_TOOLS,
  codebuddyAccountEnv,
  credFileIn,
  ensureCodeBuddySettings,
} from './accounts/codebuddy-env.js';
import { cleanAuthUrl, CodeBuddyAccounts, hashUid, planName, readCredFile } from './accounts/codebuddy.js';
import { Manager } from './claude/manager.js';
import { CodeBuddyCli } from './delegate/codebuddyCli.js';
import { codebuddySpawnSpec, isNodeScript, parseCodeBuddyVersion, resolveCodeBuddyInfo } from './delegate/codebuddy.js';
import {
  codebuddyAcpFlavor,
  isCodeBuddyCompactMarker,
  nearestEffort,
  parseCodeBuddyModels,
  toDelegateModels,
  withSystemPrompt,
} from './delegate/codebuddyAcp.js';
import { CodeBuddyUsageAdapter, parseCodeBuddyQuota } from './delegate/usage/codebuddyUsage.js';
import { createHandler } from './http.js';
import { Pins } from './pins.js';
import { Previews } from './preview.js';
import { Sessions } from './sessions.js';
import { DotState } from './state.js';
import { Trash } from './trash.js';
import { StateStore, Workspaces } from './workspaces.js';

let tmp: string;
const savedRoot = process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-codebuddy-'));
  process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR = path.join(tmp, 'accs');
});
afterEach(() => {
  if (savedRoot === undefined) delete process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR;
  else process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR = savedRoot;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const SECRET = 'secret-access-token-xyz';

function writeCred(file: string, o: { uid?: string; nickname?: string; type?: string; token?: boolean; refreshExp?: number } = {}): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      account: { uid: o.uid ?? 'uid-1', nickname: o.nickname ?? '小明', type: o.type ?? 'personal', phoneNumber: '13800000000' },
      auth: {
        ...(o.token === false ? {} : { accessToken: SECRET }),
        refreshToken: 'secret-refresh-token',
        ...(o.refreshExp ? { refreshExpiresAt: o.refreshExp } : {}),
      },
    }),
  );
}

// ───────────── 定位 / 启动 ─────────────

describe('CodeBuddy CLI 定位与启动', () => {
  it('npm 垫片穿透到 <pkg>/bin/codebuddy；COSYEE_CODEBUDDY 指向不存在的文件返回 null', () => {
    const npmDir = path.join(tmp, 'npm');
    const pkgBin = path.join(npmDir, 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin');
    fs.mkdirSync(pkgBin, { recursive: true });
    fs.writeFileSync(path.join(pkgBin, 'codebuddy'), '#!/usr/bin/env node\nconsole.log(1)\n');
    const shim = path.join(npmDir, process.platform === 'win32' ? 'codebuddy.cmd' : 'codebuddy');
    fs.writeFileSync(shim, '@echo off\n');
    const info = resolveCodeBuddyInfo({ PATH: npmDir }, { homedir: tmp });
    expect(info?.rawPath).toBe(shim);
    expect(info?.execPath).toBe(path.join(pkgBin, 'codebuddy'));
    expect(info?.installKind).toBe('npm');

    expect(resolveCodeBuddyInfo({ PATH: npmDir, COSYEE_CODEBUDDY: path.join(tmp, 'nope.exe') })).toBeNull();
    const custom = path.join(tmp, 'cb.exe');
    fs.writeFileSync(custom, '');
    expect(resolveCodeBuddyInfo({ COSYEE_CODEBUDDY: custom })?.installKind).toBe('custom');
    expect(resolveCodeBuddyInfo({ PATH: path.join(tmp, 'empty') }, { homedir: path.join(tmp, 'h'), platform: 'linux' })).toBeNull();
  });

  it('node 脚本用 node 直接启动；版本号解析', () => {
    const script = path.join(tmp, 'codebuddy');
    fs.writeFileSync(script, '#!/usr/bin/env node\n');
    expect(isNodeScript(script)).toBe(true);
    expect(isNodeScript(path.join(tmp, 'x.exe'))).toBe(false);
    const spec = codebuddySpawnSpec(script, ['--acp']);
    expect(spec.args).toEqual([script, '--acp']);
    expect(spec.verbatim).toBe(false);
    expect(parseCodeBuddyVersion('2.187.0\n')).toBe('2.187.0');
    expect(parseCodeBuddyVersion('CodeBuddy Code v2.190.1-beta.3')).toBe('2.190.1-beta.3');
    expect(parseCodeBuddyVersion('nothing')).toBeNull();
  });
});

// ───────────── 账号隔离 ─────────────

describe('账号隔离环境', () => {
  it('Windows 换 USERPROFILE，其它平台换 HOME；剥离会绕过账号目录的变量；CODEBUDDY_CONFIG_DIR 指向 <home>/.codebuddy', () => {
    const home = path.join(tmp, 'acct');
    const base = {
      PATH: '/bin',
      USERPROFILE: 'C:\\Users\\real',
      HOME: '/home/real',
      CODEBUDDY_API_KEY: 'leak',
      codebuddy_auth_token: 'leak2',
      CODEBUDDY_CONFIG_DIR: '/x',
      CODEBUDDY_SOMETHING_FILE_DESCRIPTOR: '3',
    };
    const win = codebuddyAccountEnv(home, base, 'win32');
    expect(win.USERPROFILE).toBe(path.resolve(home));
    expect(win.HOME).toBe('/home/real');
    expect(win.CODEBUDDY_CONFIG_DIR).toBe(path.join(path.resolve(home), '.codebuddy'));
    expect(win.CODEBUDDY_DISABLE_AUTO_MEMORY).toBe('1');
    for (const k of Object.keys(win)) {
      expect(k.toUpperCase()).not.toBe('CODEBUDDY_API_KEY');
      expect(k.toUpperCase()).not.toBe('CODEBUDDY_AUTH_TOKEN');
      expect(k).not.toMatch(/FILE_DESCRIPTOR/);
    }
    const nix = codebuddyAccountEnv(home, base, 'linux');
    expect(nix.HOME).toBe(path.resolve(home));
    expect(nix.CODEBUDDY_DISABLE_AUTO_MEMORY).toBe('1');
    const none = codebuddyAccountEnv(null, base, 'win32');
    expect(none.CODEBUDDY_CONFIG_DIR).toBeUndefined();
    expect(none.USERPROFILE).toBe('C:\\Users\\real');
    expect(none.CODEBUDDY_DISABLE_AUTO_MEMORY).toBe('1');
  });

  it('ensureCodeBuddySettings 补齐 permissions.deny，保留用户设置，幂等', () => {
    const home = path.join(tmp, 'acct');
    const file = path.join(home, '.codebuddy', 'settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ model: 'x', permissions: { deny: ['Bash(rm:*)'], allow: ['Read'] } }));
    ensureCodeBuddySettings(home);
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(j.model).toBe('x');
    expect(j.permissions.allow).toEqual(['Read']);
    expect(j.permissions.deny[0]).toBe('Bash(rm:*)');
    expect(CODEBUDDY_DENIED_TOOLS).toContain('Skill');
    for (const t of CODEBUDDY_DENIED_TOOLS) expect(j.permissions.deny).toContain(t);
    const m = fs.statSync(file).mtimeMs;
    ensureCodeBuddySettings(home);
    expect(fs.statSync(file).mtimeMs).toBe(m);
  });

  it('readCredFile：只取 uid 哈希 / 昵称 / 类型，登出标记与 refresh 过期都算未登录', () => {
    const f = path.join(tmp, 'c', CODEBUDDY_CRED_FILE);
    writeCred(f, { refreshExp: 2_000 });
    const info = readCredFile(f, 1_000);
    expect(info).toEqual({ loggedIn: true, uidHash: hashUid('uid-1'), nickname: '小明', type: 'personal' });
    expect(JSON.stringify(info)).not.toContain(SECRET);
    expect(JSON.stringify(info)).not.toContain('13800000000');
    expect(readCredFile(f, 3_000).loggedIn).toBe(false);
    fs.writeFileSync(`${f}.logged-out`, '');
    expect(readCredFile(f, 1_000).loggedIn).toBe(false);
    expect(readCredFile(path.join(tmp, 'none'), 1).loggedIn).toBe(false);
    expect(planName('personal')).toBe('个人版');
    expect(planName('enterprise')).toBe('企业版');
    expect(planName('personal', '某某公司')).toBe('某某公司');
  });

  it('cleanAuthUrl 只认 https 的腾讯 / CodeBuddy 域名', () => {
    expect(cleanAuthUrl('https://www.codebuddy.ai/login?x=1')).toBe('https://www.codebuddy.ai/login?x=1');
    expect(cleanAuthUrl('https://copilot.tencent.com/a')).toBeTruthy();
    expect(cleanAuthUrl('http://www.codebuddy.ai/login')).toBeNull();
    expect(cleanAuthUrl('https://evil.com/codebuddy.ai')).toBeNull();
    expect(cleanAuthUrl('https://codebuddy.ai.evil.com/')).toBeNull();
    expect(cleanAuthUrl(42)).toBeNull();
  });
});

// ───────────── ACP flavor ─────────────

describe('codebuddyAcpFlavor', () => {
  const MODELS = {
    currentModelId: 'hy4flash-free',
    availableModels: [
      { modelId: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits', _meta: { maxInputTokens: 960000, effortOptions: [{ value: 'enabled' }] } },
      { modelId: 'hy4flash', name: 'Hy4 flash', description: 'x0.29 credits', _meta: { effortOptions: [{ value: 'high' }, { value: 'low' }, { value: 'medium' }, { value: 'bogus' }] } },
      { modelId: '', name: 'bad' },
      null,
    ],
  };

  it('parseModels：解析模型与档位，同名模型带积分倍率区分', () => {
    const raw = parseCodeBuddyModels(MODELS);
    expect(raw.map((m) => m.id)).toEqual(['hy4flash-free', 'hy4flash']);
    expect(raw[0]!.efforts).toEqual([]);
    expect(raw[0]!.maxInputTokens).toBe(960000);
    expect(raw[1]!.efforts).toEqual(['low', 'medium', 'high']);
    const dm = toDelegateModels(raw);
    expect(dm[0]!.displayName).toBe('Hy4 flash · x0.00 积分');
    expect(dm[1]!.displayName).toBe('Hy4 flash · x0.29 积分');
    const parsed = codebuddyAcpFlavor.parseModels!(MODELS, 5);
    expect(parsed?.currentModelId).toBe('hy4flash-free');
    expect(parsed?.list.current).toEqual({ model: 'hy4flash-free', effort: null });
    expect(codebuddyAcpFlavor.parseModels!({ availableModels: [] }, 5)).toBeNull();
  });

  it('spawnEnv：去掉原生自动压缩窗口覆盖（沿用 CLI 默认 92% 兜底），保留账号隔离变量', () => {
    const dir = path.join(tmp, 'acct');
    vi.stubEnv('CODEBUDDY_AUTO_COMPACT_WINDOW', '123456');
    vi.stubEnv('CODEBUDDY_AUTOCOMPACT_PCT_OVERRIDE', '50');
    try {
      const env = codebuddyAcpFlavor.spawnEnv!({ id: 'acct', dir, label: '' } as never) as NodeJS.ProcessEnv;
      expect(env.CODEBUDDY_AUTO_COMPACT_WINDOW).toBeUndefined();
      expect(env.CODEBUDDY_AUTOCOMPACT_PCT_OVERRIDE).toBeUndefined();
      expect(env.CODEBUDDY_CONFIG_DIR).toBe(path.join(path.resolve(dir), '.codebuddy'));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('isCodeBuddyCompactMarker：识别 /compact 完成标记，拒绝普通消息或非 user-command', () => {
    expect(
      isCodeBuddyCompactMarker({
        sessionUpdate: 'agent_message_chunk',
        _meta: { 'codebuddy.ai/isCompactInternal': true, compactType: 'user-command' },
      }),
    ).toBe(true);
    expect(
      isCodeBuddyCompactMarker({
        sessionUpdate: 'agent_message_chunk',
        _meta: { 'codebuddy.ai/isCompactInternal': true, compactType: 'auto' },
      }),
    ).toBe(false);
    expect(
      isCodeBuddyCompactMarker({
        sessionUpdate: 'agent_message_chunk',
        _meta: { 'codebuddy.ai/isCompactInternal': false, compactType: 'user-command' },
      }),
    ).toBe(false);
    expect(
      isCodeBuddyCompactMarker({
        sessionUpdate: 'usage_update',
        _meta: { 'codebuddy.ai/isCompactInternal': true, compactType: 'user-command' },
      }),
    ).toBe(false);
  });

  it('nearestEffort / withSystemPrompt', () => {
    expect(nearestEffort(['low', 'medium', 'high'], 'xhigh')).toBe('high');
    expect(nearestEffort(['low', 'high'], 'medium')).toBe('low');
    expect(nearestEffort([], 'high')).toBeNull();
    expect(withSystemPrompt('  ', 'hi')).toBe('hi');
    expect(withSystemPrompt('be brief', 'hi')).toBe('<system-instructions>\nbe brief\n</system-instructions>\n\nhi');
  });

  it('系统提示词只拼在新会话首条；取消竞态才 reload 重试；只认登录类 stderr', () => {
    const prep = codebuddyAcpFlavor.preparePromptText!;
    const ro = { systemPrompt: 'SP' } as any;
    expect(prep('x', { runOptions: ro, isNewSession: true, isCrashRetry: false } as any)).toContain('SP');
    expect(prep('x', { runOptions: ro, isNewSession: false, isCrashRetry: false } as any)).toBe('x');
    expect(prep('x', { runOptions: ro, isNewSession: true, isCrashRetry: true } as any)).toBe('x');
    // /compact 绝不加系统提示前缀
    expect(prep('/compact', { runOptions: ro, isNewSession: true, isCrashRetry: false } as any)).toBe('/compact');
    // 只读不额外拼说明（只读要求由智能体提示词自己带）
    const rdo = { systemPrompt: 'SP', agentReadOnly: true } as any;
    expect(prep('x', { runOptions: rdo, isNewSession: true, isCrashRetry: false } as any)).toBe('<system-instructions>\nSP\n</system-instructions>\n\nx');
    expect(prep('x', { runOptions: rdo, isNewSession: false, isCrashRetry: false } as any)).toBe('x');
    const retry = codebuddyAcpFlavor.shouldReloadAndRetry!;
    expect(retry({ stopReason: 'cancelled', toolCalls: 0 } as any, { reloaded: false } as any)).toBe(true);
    expect(retry({ stopReason: 'cancelled', toolCalls: 2 } as any, { reloaded: false } as any)).toBe(false);
    expect(retry({ stopReason: 'cancelled', toolCalls: 0 } as any, { reloaded: true } as any)).toBe(false);
    expect(retry({ stopReason: 'end_turn', toolCalls: 0 } as any, { reloaded: false } as any)).toBe(false);
    expect(codebuddyAcpFlavor.isAuthStderr!('Error: Authentication required')).toBe(true);
    expect(codebuddyAcpFlavor.isAuthStderr!('some other error')).toBe(false);
  });

  it('configureSession：只读也用 fullAccess 并放行权限；新会话设模型与就近档位', async () => {
    const calls: [string, any][] = [];
    const session: any = {
      sessionId: 's1',
      model: 'hy4flash-free',
      account: { id: 'a1', dir: null },
      request: async (m: string, p: any) => {
        calls.push([m, p]);
        return {};
      },
    };
    const raw = parseCodeBuddyModels(MODELS);
    const onModel = vi.fn();
    await codebuddyAcpFlavor.configureSession!({
      session,
      runOptions: { readOnly: true, defaults: { model: 'hy4flash', effort: 'xhigh' }, onModel } as any,
      isNewSession: true,
      getCachedModels: () => ({ raw } as any),
      ensureModels: async () => null,
    } as any);
    expect(calls[0]).toEqual(['session/set_mode', { sessionId: 's1', modeId: 'fullAccess' }]);
    expect(calls[1]).toEqual(['session/set_model', { sessionId: 's1', modelId: 'hy4flash' }]);
    expect(calls[2]).toEqual(['session/set_config_option', { sessionId: 's1', configId: 'thought_level', value: 'high' }]);
    expect(onModel).toHaveBeenCalledWith({ model: 'hy4flash', effort: 'high' });
    const perm = codebuddyAcpFlavor.handlePermissionRequest!(
      { options: [{ kind: 'allow_once', optionId: 'a' }, { kind: 'reject_once', optionId: 'r' }] },
      { sessionId: 's1' } as any,
    );
    expect(perm).toEqual({ outcome: { outcome: 'selected', optionId: 'a' } });

    // 不查列表直接设配置模型（即使不在缓存列表里）；权限仍放行
    calls.length = 0;
    await codebuddyAcpFlavor.configureSession!({
      session,
      runOptions: { defaults: { model: 'unknown-model', effort: null } } as any,
      isNewSession: true,
      getCachedModels: () => ({ raw } as any),
      ensureModels: async () => null,
    } as any);
    expect(calls).toEqual([
      ['session/set_mode', { sessionId: 's1', modeId: 'fullAccess' }],
      ['session/set_model', { sessionId: 's1', modelId: 'unknown-model' }],
    ]);
    const perm2 = codebuddyAcpFlavor.handlePermissionRequest!(
      { options: [{ kind: 'allow_once', optionId: 'a' }, { kind: 'reject_once', optionId: 'r' }] },
      { sessionId: 's1' } as any,
    ) as any;
    expect(perm2.outcome.optionId).toBe('a');
  });
});

// ───────────── 用量 ─────────────

describe('CodeBuddyUsageAdapter', () => {
  it('跳过开头帧和估算帧；cached 记为读缓存；tool_call 归到之后的用量点；同一 messageId 覆盖；额度回调', () => {
    const quotas: any[] = [];
    const ad = new CodeBuddyUsageAdapter({ sessionId: 'S', model: 'hy4flash-free', onQuota: (q) => quotas.push(q) });
    expect(ad.push({ sessionUpdate: 'usage_update', used: 0, size: 960000 })).toEqual([]);
    expect(ad.window()).toBe(960000);
    expect(ad.push({ sessionUpdate: 'usage_update', used: 1200, size: 960000, _meta: { 'codebuddy.ai/requestId': 'r1', usageByCategory: {} } })).toEqual([]);
    ad.push({ sessionUpdate: 'tool_call', toolCallId: 't1' });
    ad.push({ sessionUpdate: 'tool_call', toolCallId: 't1' });
    const frame = {
      sessionUpdate: 'usage_update',
      used: 15000,
      size: 960000,
      _meta: {
        'codebuddy.ai/messageId': 'm1',
        usage: {
          prompt_tokens: 15000,
          completion_tokens: 300,
          prompt_tokens_details: { cached_tokens: 12000 },
          prompt_cache_hit_tokens: 11000,
          completion_tokens_details: { reasoning_tokens: 120 },
          quota: { model: 'hy4-flash', percent: 12.5, reset_at: 1_800_000_000 },
        },
      },
    };
    const [p] = ad.push(frame);
    expect(p).toMatchObject({ id: 'codebuddy:S:m1', input: 3000, read: 12000, create: 0, output: 300, tools: ['t1'], model: 'hy4flash-free' });
    expect(p!.rate).toBeCloseTo(80);
    expect(ad.reasoningOf('codebuddy:S:m1')).toBe(120);
    expect(quotas).toEqual([{ model: 'hy4-flash', percent: 12.5, resetAt: 1_800_000_000_000 }]);
    const [again] = ad.push(frame);
    expect(again!.id).toBe('codebuddy:S:m1');
    expect(again!.tools).toEqual(['t1']);
  });

  it('quota 不依赖 messageId：没 messageId 的帧也回调，null / 空 quota 忽略', () => {
    const quotas: any[] = [];
    const ad = new CodeBuddyUsageAdapter({ sessionId: 'S', onQuota: (q) => quotas.push(q) });
    ad.push({ sessionUpdate: 'usage_update', _meta: { usage: { quota: { model: 'm1', percent: 30, reset_at: '1800000000' } } } });
    ad.push({ sessionUpdate: 'usage_update', _meta: { usage: { quota: null } } });
    ad.push({ sessionUpdate: 'usage_update', _meta: { usage: { quota: {} } } });
    expect(quotas).toEqual([{ model: 'm1', percent: 30, resetAt: 1_800_000_000_000 }]);
  });

  it('积分：顶层 cost.amount / usage.credit 记入 credits；original_credit 不计；cost-only 帧并入上一个点重发且同 key 覆盖', () => {
    const ad = new CodeBuddyUsageAdapter({ sessionId: 'S', model: 'glm-5' });
    const usageFrame = (mid: string, usage: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
      sessionUpdate: 'usage_update',
      size: 960000,
      ...extra,
      _meta: { 'codebuddy.ai/messageId': mid, usage: { prompt_tokens: 100, completion_tokens: 10, ...usage } },
    });
    // 免费模型：credit 0 + original_credit 原价，不计
    const [free] = ad.push(usageFrame('f1', { credit: 0, original_credit: 0.22 }));
    expect(free!.credits).toBeUndefined();
    // 顶层 cost
    const [a] = ad.push(usageFrame('m1', {}, { cost: { amount: 0.5, currency: '' } }));
    expect(a).toMatchObject({ id: 'codebuddy:S:m1', credits: 0.5 });
    // usage.credit 兜底（也认 credits）
    expect(ad.push(usageFrame('m2', { credit: 1.25 }))[0]!.credits).toBe(1.25);
    expect(ad.push(usageFrame('m3', { credits: 2 }))[0]!.credits).toBe(2);
    // 重发覆盖
    expect(ad.push(usageFrame('m3', { credits: 2 }))[0]!.credits).toBe(2);
    // cost-only 工具帧：并入最近的点 m3，重发；同 key 覆盖，不同 key 累加
    const tool = { sessionUpdate: 'usage_update', used: 0, size: 0, cost: { amount: 0.3 }, _meta: { 'codebuddy.ai/messageId': 'img1' } };
    const [t1] = ad.push(tool);
    expect(t1).toMatchObject({ id: 'codebuddy:S:m3', credits: 2.3, input: 100 });
    expect(ad.push(tool)[0]!.credits).toBe(2.3);
    expect(ad.push({ ...tool, cost: { amount: 0.4 }, _meta: { 'codebuddy.ai/messageId': 'img2' } })[0]!.credits).toBe(2.7);
    // key 就是已有点的 messageId：覆盖该点自己的积分
    expect(ad.push({ sessionUpdate: 'usage_update', cost: { amount: 0.75 }, _meta: { 'codebuddy.ai/messageId': 'm1' } })[0]).toMatchObject({ id: 'codebuddy:S:m1', credits: 0.75 });
  });

  it('积分：没有任何请求点时 cost-only 帧生成独立零 token 点', () => {
    const ad = new CodeBuddyUsageAdapter({ sessionId: 'S' });
    const [p] = ad.push({ sessionUpdate: 'usage_update', used: 0, size: 0, cost: { amount: 0.6, currency: '' }, _meta: { requestId: 'q1', messageId: 'x' } });
    expect(p).toMatchObject({ id: 'codebuddy:S:credit:x', input: 0, read: 0, output: 0, credits: 0.6 });
    expect(ad.push({ sessionUpdate: 'usage_update', cost: { amount: 0 } })).toEqual([]);
  });

  it('parseCodeBuddyQuota 校验与夹紧', () => {
    expect(parseCodeBuddyQuota({ model: 'm', percent: 150 })).toEqual({ model: 'm', percent: 100, resetAt: null });
    expect(parseCodeBuddyQuota({ model: 'm', percent: '30', reset_at: 1_800_000_000_000 })).toEqual({ model: 'm', percent: 30, resetAt: 1_800_000_000_000 });
    expect(parseCodeBuddyQuota({ percent: 1 })).toBeNull();
    expect(parseCodeBuddyQuota('x')).toBeNull();
  });
});

// ───────────── 账号管理 ─────────────

type Json = Record<string, any>;

/** 假的 codebuddy --acp：按 handler 回应 JSON-RPC 请求 */
function fakeAcp(handler: (m: Json, send: (o: Json) => void, child: any) => Json | 'none' | undefined) {
  const ee = new EventEmitter() as any;
  ee.stdin = new PassThrough();
  ee.stdout = new PassThrough();
  ee.stderr = new PassThrough();
  ee.exitCode = null;
  ee.signalCode = null;
  ee.pid = 0;
  ee.kill = vi.fn(() => {
    if (ee.exitCode === null) {
      ee.exitCode = 1;
      ee.emit('close', 1);
    }
  });
  const send = (o: Json) => ee.stdout.write(JSON.stringify(o) + '\n');
  let buf = '';
  ee.stdin.on('data', (c: Buffer) => {
    buf += c.toString('utf8');
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      const m = JSON.parse(line);
      const r = handler(m, send, ee);
      if (r === 'none' || r === undefined) continue;
      send({ jsonrpc: '2.0', id: m.id, result: r });
    }
  });
  return ee as ChildProcess;
}

const userInfoAcp = (envs: NodeJS.ProcessEnv[]) => (_bin: string, env: NodeJS.ProcessEnv) => {
  envs.push(env);
  return fakeAcp((m) => {
    if (m.method === 'initialize') return { protocolVersion: 1, authMethods: [{ id: 'internal' }] };
    if (m.method === '_codebuddy.ai/getUserInfo') return { userInfo: { userId: 'uid-1', userNickname: '小明', enterpriseName: null, token: SECRET } };
    return {};
  });
};

function setup(over: Partial<ConstructorParameters<typeof CodeBuddyAccounts>[0]> = {}) {
  const store = new StateStore(path.join(tmp, 'state.json'));
  const local = path.join(tmp, 'localhome', 'auth', CODEBUDDY_CRED_FILE);
  const envs: NodeJS.ProcessEnv[] = [];
  let running = 0;
  const changed = vi.fn();
  const acc = new CodeBuddyAccounts({
    store,
    resolveCodeBuddy: () => 'C:\\codebuddy.js',
    localCredFile: () => local,
    spawnAcp: userInfoAcp(envs),
    running: () => running,
    onChanged: changed,
    ...over,
  });
  return { store, acc, local, envs, changed, setRunning: (n: number) => { running = n; } };
}

const until = async (fn: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('CodeBuddyAccounts', () => {
  it('没装 CLI：列表为空，不能登录', () => {
    const { acc } = setup({ resolveCodeBuddy: () => null });
    expect(acc.list()).toMatchObject({ installed: false, list: [], login: null });
    expect(() => acc.startLogin({ method: 'importLocal' })).toThrow(/没有安装/);
  });

  it('复制本机登录：立即完成、复制凭据不改本机文件、判重、探测在隔离 home 里起进程且不泄露令牌', async () => {
    const { acc, local, store, envs } = setup();
    expect(acc.list().localImport).toEqual({ available: false, nickname: null, added: false });
    await expect(acc.startLogin({ method: 'importLocal' })).rejects.toMatchObject({ status: 400 });

    writeCred(local);
    const before = fs.readFileSync(local, 'utf8');
    expect(acc.list().localImport).toEqual({ available: true, nickname: '小明', added: false });
    const l = await acc.startLogin({ method: 'importLocal', label: ' 工作 ' });
    expect(l.status).toBe('done');
    const id = l.accountId!;
    expect(fs.readFileSync(local, 'utf8')).toBe(before);
    const a = store.state.codebuddyAccounts.list[0]!;
    expect(a).toMatchObject({ id, label: '工作', source: 'importLocal', identityHash: hashUid('uid-1') });
    expect(fs.readFileSync(credFileIn(a.dir), 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(a.dir, '.codebuddy', 'settings.json'))).toBe(true);
    expect(JSON.stringify(store.state)).not.toContain(SECRET);

    const list = acc.list();
    expect(list.localImport.added).toBe(true);
    expect(list.list[0]).toMatchObject({ id, label: '工作', nickname: '小明', plan: '个人版', loggedIn: true, active: true, source: 'importLocal', quota: [] });
    expect(JSON.stringify(list)).not.toContain(SECRET);
    expect(acc.activeAccount()).toEqual({ id, dir: a.dir, label: '工作' });

    await until(() => envs.length > 0);
    const env = envs[0]!;
    const homeVar = process.platform === 'win32' ? env.USERPROFILE : env.HOME;
    expect(homeVar).toBe(path.resolve(a.dir));
    expect(env.CODEBUDDY_CONFIG_DIR).toBe(path.join(path.resolve(a.dir), '.codebuddy'));

    await expect(acc.startLogin({ method: 'importLocal' })).rejects.toMatchObject({ status: 409 });
    // 重新登录（覆盖已有账号）可以
    const r = await acc.startLogin({ method: 'importLocal', accountId: id });
    expect(r).toMatchObject({ status: 'done', accountId: id });
    expect(store.state.codebuddyAccounts.list).toHaveLength(1);
  });

  it('登出标记：未登录；重新复制登录后清掉标记', async () => {
    const { acc, local, store } = setup();
    writeCred(local);
    const { accountId: id } = await acc.startLogin({ method: 'importLocal' });
    const dir = store.state.codebuddyAccounts.list[0]!.dir;
    fs.writeFileSync(`${credFileIn(dir)}.logged-out`, '');
    expect(acc.loggedIn(id!)).toBe(false);
    expect(acc.activeLoggedIn()).toBe(false);
    await acc.startLogin({ method: 'importLocal', accountId: id });
    expect(fs.existsSync(`${credFileIn(dir)}.logged-out`)).toBe(false);
    expect(acc.loggedIn(id!)).toBe(true);
  });

  it('网页登录：在空目录里 authenticate，链接经 _codebuddy.ai/authUrl 给出，完成后加入列表', async () => {
    const envs: NodeJS.ProcessEnv[] = [];
    let finish: (() => void) | null = null;
    const { acc, store } = setup({
      spawnAcp: (_bin, env) => {
        envs.push(env);
        const home = (process.platform === 'win32' ? env.USERPROFILE : env.HOME)!;
        return fakeAcp((m, send) => {
          if (m.method === 'initialize') return { authMethods: [{ id: 'internal' }] };
          if (m.method === 'authenticate') {
            expect(fs.existsSync(credFileIn(home))).toBe(false);
            send({ jsonrpc: '2.0', method: '_codebuddy.ai/authUrl', params: { authUrl: 'https://www.codebuddy.ai/login?state=abc' } });
            finish = () => {
              writeCred(credFileIn(home), { uid: 'uid-2', nickname: '小红' });
              send({ jsonrpc: '2.0', id: m.id, result: {} });
            };
            return 'none';
          }
          if (m.method === '_codebuddy.ai/getUserInfo') return { userInfo: { userId: 'uid-2', userNickname: '小红' } };
          return {};
        });
      },
    });
    const l = acc.startLogin({ method: 'browser', label: 'B' }) as any;
    expect(l.status).toBe('starting');
    await until(() => acc.getLogin(l.loginId).status === 'waiting');
    expect(acc.getLogin(l.loginId).url).toBe('https://www.codebuddy.ai/login?state=abc');
    expect(() => acc.startLogin({ method: 'browser' })).toThrow(/已有一个登录/);
    finish!();
    await until(() => acc.getLogin(l.loginId).status === 'done');
    const got = acc.getLogin(l.loginId);
    expect(store.state.codebuddyAccounts.list).toHaveLength(1);
    expect(store.state.codebuddyAccounts.list[0]).toMatchObject({ id: got.accountId, label: 'B', source: 'browser' });
    expect(acc.list().list[0]).toMatchObject({ nickname: '小红', loggedIn: true });
  });

  it('网页登录取消：删掉登录目录，不加账号', async () => {
    const { acc, store } = setup({
      spawnAcp: () => fakeAcp((m, send) => {
        if (m.method === 'initialize') return { authMethods: [{ id: 'internal' }] };
        if (m.method === 'authenticate') {
          send({ jsonrpc: '2.0', method: '_codebuddy.ai/authUrl', params: { authUrl: 'https://www.codebuddy.ai/login' } });
          return 'none';
        }
        return {};
      }),
    });
    const l = acc.startLogin({ method: 'browser' }) as any;
    await until(() => acc.getLogin(l.loginId).status === 'waiting');
    acc.cancelLogin(l.loginId);
    await until(() => acc.getLogin(l.loginId).status === 'failed');
    expect(acc.getLogin(l.loginId).error).toBe('已取消');
    expect(store.state.codebuddyAccounts.list).toHaveLength(0);
    await until(() => (fs.existsSync(process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR!) ? fs.readdirSync(process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR!).length === 0 : true));
  });

  it('额度观测持久化：落盘只含观测、重启读回并丢弃过期项、同模型较新者覆盖', async () => {
    const quotaFile = path.join(tmp, 'codebuddy-quota.json');
    let now = 1_000_000;
    const { acc, local, store } = setup({ quotaFile, now: () => now });
    writeCred(local);
    const { accountId: a1 } = await acc.startLogin({ method: 'importLocal' });
    acc.noteQuota(a1!, { model: 'm-live', percent: 40, resetAt: 5_000_000 });
    acc.noteQuota(a1!, { model: 'm-soon', percent: 90, resetAt: 2_000_000 });
    now = 1_500_000;
    acc.noteQuota(a1!, { model: 'm-live', percent: 55, resetAt: 5_000_000 });
    const saved = JSON.parse(fs.readFileSync(quotaFile, 'utf8'));
    expect(Object.keys(saved)).toEqual([a1]);
    expect(saved[a1!].find((q: any) => q.model === 'm-live')).toEqual({ model: 'm-live', percent: 55, resetAt: 5_000_000, at: 1_500_000 });
    expect(JSON.stringify(saved)).not.toContain(SECRET);

    // 重启：m-soon 在 now=2_500_000 时已过期，不读回、也不输出
    now = 2_500_000;
    const again = new CodeBuddyAccounts({ store, resolveCodeBuddy: () => 'C:\\codebuddy.js', localCredFile: () => local, quotaFile, now: () => now });
    expect(again.list().list.find((x) => x.id === a1)?.quota?.map((q) => q.model)).toEqual(['m-live']);
    // 运行中过期也不再输出
    now = 6_000_000;
    expect(again.list().list.find((x) => x.id === a1)?.quota).toEqual([]);
  });

  it('transcript 回填：每个模型取最新非空 quota，跳过 null / 过期项，并入后持久化并推 onChanged', async () => {
    const quotaFile = path.join(tmp, 'codebuddy-quota.json');
    const now = Date.now();
    const { acc, local, store, changed } = setup({ quotaFile });
    writeCred(local);
    const { accountId: a1 } = await acc.startLogin({ method: 'importLocal' });
    const dir = store.state.codebuddyAccounts.list.find((x) => x.id === a1)!.dir;
    const proj = path.join(dir, '.codebuddy', 'projects', 'p1');
    fs.mkdirSync(proj, { recursive: true });
    const sec = (ms: number) => String(Math.floor(ms / 1000));
    const row = (ts: number, quota: unknown) => JSON.stringify({ timestamp: ts, providerData: { rawUsage: { quota } } });
    fs.writeFileSync(
      path.join(proj, 's1.jsonl'),
      [
        row(now - 5000, { model: 'ds-flash', percent: 10, reset_at: sec(now + 3_600_000), shared_models: [] }),
        row(now - 4000, null),
        row(now - 3000, { model: 'ds-flash', percent: 20, reset_at: sec(now + 3_600_000), shared_models: [] }),
        row(now - 2000, { model: 'hy4-flash', percent: 5, reset_at: sec(now + 7_200_000), shared_models: [] }),
        row(now - 1000, { model: 'old-model', percent: 99, reset_at: sec(now - 60_000), shared_models: [] }),
        row(now - 500, null),
        '{broken json "quota":{',
      ].join('\n') + '\n',
    );
    const stale = path.join(proj, 'stale.jsonl');
    fs.writeFileSync(stale, row(now, { model: 'stale-file', percent: 1, reset_at: sec(now + 3_600_000) }) + '\n');
    const old = new Date(now - 10 * 24 * 3600_000);
    fs.utimesSync(stale, old, old);

    changed.mockClear();
    acc.list();
    await until(() => acc.list().list.find((x) => x.id === a1)?.quota?.length === 2);
    const quota = acc.list().list.find((x) => x.id === a1)!.quota!;
    expect(quota.map((q) => [q.model, q.percent]).sort()).toEqual([['ds-flash', 20], ['hy4-flash', 5]]);
    expect(quota.find((q) => q.model === 'ds-flash')).toMatchObject({ resetAt: Math.floor((now + 3_600_000) / 1000) * 1000, at: now - 3000 });
    await until(() => changed.mock.calls.length > 0);
    expect(Object.keys(JSON.parse(fs.readFileSync(quotaFile, 'utf8')))).toEqual([a1]);
  });

  it('额度观测、切换、改名、执行中不能移除、移除删目录', async () => {
    const { acc, local, store, changed, setRunning } = setup();
    writeCred(local);
    const { accountId: a1 } = await acc.startLogin({ method: 'importLocal' });
    // 第二个账号：直接写一个不同 uid 的凭据
    writeCred(local, { uid: 'uid-9', nickname: '另一个' });
    const { accountId: a2 } = await acc.startLogin({ method: 'importLocal' });
    expect(acc.activeId()).toBe(a1);

    changed.mockClear();
    acc.noteQuota(a1!, { model: 'hy4-flash', percent: 20, resetAt: null });
    expect(changed).toHaveBeenCalledTimes(1);
    acc.noteQuota(a1!, { model: 'hy4-flash', percent: 20, resetAt: null });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(acc.list().list.find((x) => x.id === a1)?.quota).toMatchObject([{ model: 'hy4-flash', percent: 20 }]);
    acc.noteQuota('nope', { model: 'm', percent: 1, resetAt: null });

    await acc.switchTo(a2!);
    expect(acc.activeId()).toBe(a2);
    await expect(acc.switchTo('missing')).rejects.toMatchObject({ status: 404 });
    acc.setLabel(a2!, '  备用\n');
    expect(acc.list().list.find((x) => x.id === a2)?.label).toBe('备用');

    setRunning(1);
    await expect(acc.remove(a1!)).rejects.toMatchObject({ status: 409 });
    setRunning(0);
    const dir1 = store.state.codebuddyAccounts.list.find((x) => x.id === a1)!.dir;
    await acc.remove(a1!);
    expect(fs.existsSync(dir1)).toBe(false);
    expect(store.state.codebuddyAccounts.list.map((x) => x.id)).toEqual([a2]);
  });

  it('同一身份重复的账号被隐藏，dedupe 删掉', async () => {
    const { acc, local, store } = setup();
    writeCred(local);
    await acc.startLogin({ method: 'importLocal' });
    // 模拟旧数据里的重复条目
    const dup = path.join(process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR!, 'dup0000001');
    writeCred(credFileIn(dup));
    store.state.codebuddyAccounts.list.push({ id: 'dup0000001', label: '', dir: dup, createdAt: Date.now() + 1000 });
    expect(acc.list().duplicates).toBe(1);
    expect(acc.list().list).toHaveLength(1);
    expect(await acc.dedupe()).toEqual({ removed: 1, skipped: 0 });
    expect(fs.existsSync(dup)).toBe(false);
  });

  it('探测说凭据失效：显示未登录，凭据文件变了以后作废这个结论', async () => {
    let valid = true;
    const { acc, local, store } = setup({
      spawnAcp: () => fakeAcp((m) => {
        if (m.method === 'initialize') return {};
        if (m.method === '_codebuddy.ai/getUserInfo') return valid ? { userInfo: { userId: 'uid-1', userNickname: '小明' } } : {};
        return {};
      }),
    });
    writeCred(local);
    valid = false;
    const { accountId: id } = await acc.startLogin({ method: 'importLocal' });
    await acc.triggerRefresh(id!);
    await until(() => acc.loggedIn(id!) === false);
    const dir = store.state.codebuddyAccounts.list[0]!.dir;
    await new Promise((r) => setTimeout(r, 20));
    writeCred(credFileIn(dir), { nickname: '小明2' });
    expect(acc.loggedIn(id!)).toBe(true);
  });
});

// ───────────── HTTP 路由 ─────────────

describe('HTTP /api/codebuddy-accounts*', () => {
  it('列表、复制登录、切换、改名、移除；不返回令牌', async () => {
    const { acc, local, store } = setup();
    writeCred(local);
    const workspaces = new Workspaces(store);
    const dots = new DotState(store);
    const sessions = new Sessions(dots);
    const pins = new Pins(store);
    const trash = new Trash(store, dots, pins);
    const manager = new Manager({
      dots,
      sessions,
      pins,
      subagents: { get: () => store.state.subagents, set: () => {} },
    });
    let port = 0;
    const handler = createHandler({
      port: () => port,
      version: '0.0.0',
      webDist: null,
      workspaces,
      sessions,
      manager,
      account: { get: async () => null },
      codebuddyAccounts: acc,
      usage: { get: async () => null },
      store,
      previews: new Previews(),
      pins,
      trash,
      pricing: { table: () => ({ source: 'builtin', fetchedAt: 0, models: [] }) },
    } as any);
    const srv = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    port = (srv.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const post = (p: string, body: unknown) =>
      fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    try {
      const l0 = (await (await fetch(`${base}/api/codebuddy-accounts`)).json()) as any;
      expect(l0).toMatchObject({ installed: true, list: [], localImport: { available: true, added: false } });

      const r1 = await post('/api/codebuddy-accounts/login', { method: 'importLocal', label: 'W' });
      expect(r1.status).toBe(200);
      const login = (await r1.json()) as any;
      expect(login.status).toBe('done');
      const id = login.accountId;
      expect((await fetch(`${base}/api/codebuddy-accounts/login/${login.loginId}`)).status).toBe(200);
      expect((await post('/api/codebuddy-accounts/login', { method: 'importLocal' })).status).toBe(409);
      expect((await post('/api/codebuddy-accounts/login', { method: 'nope' })).status).toBe(400);

      const l1 = (await (await fetch(`${base}/api/codebuddy-accounts?refresh=1`)).json()) as any;
      expect(l1.list[0]).toMatchObject({ id, label: 'W', loggedIn: true, active: true });
      expect(JSON.stringify(l1)).not.toContain(SECRET);

      expect((await post('/api/codebuddy-accounts/label', { id, label: 'X' })).status).toBe(200);
      expect((await post('/api/codebuddy-accounts/switch', { id })).status).toBe(200);
      expect((await post('/api/codebuddy-accounts/switch', { id: 'zzzzzz' })).status).toBe(404);
      expect((await fetch(`${base}/api/codebuddy-accounts/login/abcdef`)).status).toBe(404);
      expect((await post('/api/codebuddy-accounts/dedupe', {})).status).toBe(200);
      expect((await post('/api/codebuddy-accounts/remove', { id })).status).toBe(200);
      const l2 = (await (await fetch(`${base}/api/codebuddy-accounts`)).json()) as any;
      expect(l2.list).toEqual([]);
    } finally {
      acc.dispose();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});

// ───────────── 组件：版本 / 升级 ─────────────

describe('CodeBuddyCli', () => {
  const info = { execPath: 'C:\npm\node_modules\@tencent-ai\codebuddy-code\bin\codebuddy', rawPath: 'C:\npm\codebuddy.cmd', installKind: 'npm' as const };
  const mk = (over: Partial<ConstructorParameters<typeof CodeBuddyCli>[0]> = {}) => {
    let ver = '2.187.0';
    const retireAll = vi.fn();
    const onUpdated = vi.fn();
    const runCommand = vi.fn(async (_cmd: string, args: string[]) => {
      if (args.includes('--version')) return { code: 0, stdout: `${ver}\n`, stderr: '' };
      ver = '2.190.0';
      return { code: 0, stdout: 'added 1 package', stderr: '' };
    });
    let stat = 1;
    const cli = new CodeBuddyCli({
      resolveCodeBuddy: () => info,
      env: () => ({ PATH: '' }),
      statFile: () => ({ mtimeMs: stat, size: 1 }),
      runCommand,
      findNpm: () => 'C:\nodejs\npm.cmd',
      fetch: (async () => new Response(JSON.stringify({ version: '2.190.0' }), { status: 200, headers: { 'content-type': 'application/json' } })) as any,
      pool: { stats: () => ({ processes: 2, sessions: 3, busy: 1 }), runningCount: () => 1, retireAll, stopAll: () => ({ stopped: true, running: 0 }) },
      onUpdated,
      ...over,
    });
    return { cli, runCommand, retireAll, onUpdated, bump: () => { stat++; } };
  };

  it('状态、查最新版、用 npm 升级后回收空闲进程', async () => {
    const { cli, runCommand, retireAll, onUpdated, bump } = mk();
    const s0 = await cli.status();
    expect(s0).toMatchObject({ installed: true, custom: false, installKind: 'npm', version: '2.187.0', updateAvailable: false, processes: 2, busy: 1 });
    const s1 = await cli.check();
    expect(s1).toMatchObject({ latest: '2.190.0', updateAvailable: true, checkError: null });
    bump();
    await cli.update();
    await cli.waitForJob();
    const npmCall = runCommand.mock.calls.find((c) => c[1][0] === 'install')!;
    expect(npmCall[0]).toBe('C:\nodejs\npm.cmd');
    expect(npmCall[1]).toEqual(['install', '-g', '@tencent-ai/codebuddy-code@latest']);
    expect(retireAll).toHaveBeenCalled();
    expect(onUpdated).toHaveBeenCalled();
    expect((await cli.status()).version).toBe('2.190.0');
    cli.dispose();
  });

  it('自定义程序不升级；找不到 npm 失败', async () => {
    const custom = mk({ resolveCodeBuddy: () => ({ ...info, installKind: 'custom' }) });
    await expect(custom.cli.update()).rejects.toMatchObject({ status: 409 });
    const noNpm = mk({ findNpm: () => null });
    await noNpm.cli.update();
    await noNpm.cli.waitForJob();
    expect((await noNpm.cli.status()).job).toMatchObject({ state: 'failed' });
    expect((await noNpm.cli.status()).job?.error).toMatch(/找不到 npm/);
  });
});
