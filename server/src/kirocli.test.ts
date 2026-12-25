// Kiro CLI 子代理后端：定位 / flavor / 令牌来源 / 账号来源 / 用量 / 组件检查 的单测（不起真进程）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveKiroCliInfo, parseKiroCliVersion, kiroCliDefaultDirs } from './delegate/kirocli.js';
import { KiroCli, parseKiroCliUpdateCheck } from './delegate/kirocliCli.js';
import {
  isKiroSummarizationCompleted,
  KiroCliUsageAdapter,
  kiroContextUsageFromUpdate,
  kiroTurnCredits,
  kiroWindowFromBreakdown,
} from './delegate/usage/kirocliUsage.js';
import { KiroTokenSource, normalizeProvider, parseExpiresAt, pickExportedCredential, readKiroApiKey, toAccessToken } from './kiro/accessToken.js';
import { KirocliAccountSource, kirocliHomeOf } from './accounts/kirocli-env.js';
import { readApiConfig } from './accounts/api-config.js';
import type { AdminResponse } from './kiro/proxy.js';
import { windowRequestBackends } from './ledger/windows.js';
import { inferSourceFromPoints } from './delegate/record.js';
import { isLedgerBackend } from './ledger/collect/delegate.js';
import { cachePointToRequest } from './ledger/collect/common.js';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kirocli-test-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function touch(p: string): string {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, '');
  return p;
}

function kiroAccountDir(id: string, kiro: Record<string, unknown>): string {
  const dir = path.join(tmp, 'accounts', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'cosyee-api.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:1', apiKey: 'sk-client', authType: 'apiKey', kiro }));
  return dir;
}

describe('定位 kiro-cli', () => {
  it('COSYEE_KIROCLI 优先且标 custom；指向不存在的文件返回 null 不回退', () => {
    const exe = touch(path.join(tmp, 'custom', 'kiro-cli.exe'));
    expect(resolveKiroCliInfo({ COSYEE_KIROCLI: exe }, { platform: 'win32', homedir: tmp })).toEqual({ execPath: exe, installKind: 'custom' });
    expect(resolveKiroCliInfo({ COSYEE_KIROCLI: path.join(tmp, 'nope.exe') }, { platform: 'win32', homedir: tmp })).toBeNull();
  });

  it('PATH 优先于默认安装位置；Windows 找 %LOCALAPPDATA%\\Kiro-Cli', () => {
    const local = path.join(tmp, 'Local');
    const def = touch(path.join(local, 'Kiro-Cli', 'kiro-cli.exe'));
    expect(resolveKiroCliInfo({ LOCALAPPDATA: local, PATH: '' }, { platform: 'win32', homedir: tmp })).toEqual({ execPath: def, installKind: 'standalone' });
    const onPath = touch(path.join(tmp, 'bin', 'kiro-cli.exe'));
    expect(resolveKiroCliInfo({ LOCALAPPDATA: local, PATH: `"${path.join(tmp, 'bin')}"` }, { platform: 'win32', homedir: tmp })?.execPath).toBe(onPath);
    expect(resolveKiroCliInfo({ LOCALAPPDATA: path.join(tmp, 'none'), PATH: '' }, { platform: 'win32', homedir: path.join(tmp, 'h') })).toBeNull();
  });

  it('macOS / Linux 默认目录含 ~/.local/bin', () => {
    expect(kiroCliDefaultDirs({}, 'linux', '/home/u')[0]).toBe(path.join('/home/u', '.local', 'bin'));
    expect(kiroCliDefaultDirs({}, 'darwin', '/Users/u')).toContain('/Applications/Kiro CLI.app/Contents/MacOS');
  });

  it('版本解析', () => {
    expect(parseKiroCliVersion('kiro-cli 3.7.1\n')).toBe('3.7.1');
    expect(parseKiroCliVersion('kiro-cli 3.8.0-beta.2')).toBe('3.8.0-beta.2');
    expect(parseKiroCliVersion('nothing')).toBeNull();
  });

  it('update --check 输出解析', () => {
    expect(parseKiroCliUpdateCheck('You are on the current version (3.7.1)')).toBe('3.7.1');
    expect(parseKiroCliUpdateCheck('Update available: 3.7.1 → 3.8.0')).toBe('3.8.0');
    expect(parseKiroCliUpdateCheck('Update available: v3.7.1 -> v3.9.2\nRun kiro-cli update')).toBe('3.9.2');
    expect(parseKiroCliUpdateCheck('network error')).toBeNull();
  });
});

describe('用量', () => {
  const ctx = (usagePercentage: number, breakdown?: unknown) => ({
    sessionUpdate: 'session_info_update',
    _meta: { kiro: { kind: 'context_usage', usagePercentage, ...(breakdown ? { breakdown } : {}) } },
  });
  const done = (turnId: string, usage: number | null) => ({
    sessionUpdate: 'session_info_update',
    _meta: { kiro: { kind: 'turn_completion', turnId, status: 'success', promptTurnSummaries: usage === null ? [] : [{ unit: 'credit', usage }] } },
  });

  it('每轮一个 credits 点，按 turnId 去重；取消的轮（无计费项）不出点', () => {
    const a = new KiroCliUsageAdapter({ sessionId: 'S', model: 'auto' });
    expect(a.wants('session_info_update')).toBe(true);
    expect(a.push({ sessionUpdate: 'tool_call', toolCallId: 'c1' })).toEqual([]);
    expect(a.push(ctx(2.5))).toEqual([]);
    const pts = a.push(done('t1', 0.0474));
    expect(pts).toEqual([
      { id: 'kirocli:S:t1', turn: 0, input: 0, create: 0, read: 0, rate: 0, output: 0, credits: 0.0474, at: expect.any(Number), contextTokens: 25_000, tools: ['c1'], model: 'auto' },
    ]);
    expect(a.push(done('t1', 0.0474))).toEqual([]);
    expect(a.push(done('t2', null))).toEqual([]);
    expect(inferSourceFromPoints(pts)).toBe('kirocli');
  });

  it('窗口从 breakdown 推算并贴到常见窗口，回调记住', () => {
    expect(kiroWindowFromBreakdown({ systemPrompt: { tokens: 12_000, percent: 1.2 }, tools: { tokens: 100, percent: 0 } })).toBe(1_000_000);
    expect(kiroWindowFromBreakdown({ a: { tokens: 50_000, percent: 25 } })).toBe(200_000);
    expect(kiroWindowFromBreakdown({ a: { tokens: 500, percent: 1 } })).toBeNull();
    const seen: number[] = [];
    const a = new KiroCliUsageAdapter({ sessionId: 'S', onWindow: (w) => seen.push(w) });
    a.push(ctx(10, { a: { tokens: 20_000, percent: 10 } }));
    expect(a.window()).toBe(200_000);
    expect(seen).toEqual([200_000]);
    expect(a.push(done('t', 1))[0]!.contextTokens).toBe(20_000);
  });

  it('summarization_completed：触发回调但不产生 credits 点、不干扰工具与后续 turn_completion', () => {
    const events: Record<string, unknown>[] = [];
    const a = new KiroCliUsageAdapter({
      sessionId: 'S',
      model: 'auto',
      onSummarizationCompleted: (m) => events.push(m),
    });
    const sumEvt = {
      sessionUpdate: 'session_info_update',
      _meta: { kiro: { kind: 'summarization_completed', summaryLength: 420 } },
    };
    expect(isKiroSummarizationCompleted(sumEvt)).toBe(true);
    expect(isKiroSummarizationCompleted(done('t1', 0.1))).toBe(false);
    expect(a.push({ sessionUpdate: 'tool_call', toolCallId: 'c1' })).toEqual([]);
    expect(a.push(sumEvt)).toEqual([]);
    expect(events).toEqual([{ kind: 'summarization_completed', summaryLength: 420 }]);
    // 之后的 context_usage 与 turn_completion 仍正常记账且保留 pendingTools
    expect(kiroContextUsageFromUpdate(ctx(12.5), 200_000)).toEqual({ percent: 12.5, window: 200_000, tokens: 25_000 });
    expect(a.push(ctx(12.5))).toEqual([]);
    const pts = a.push(done('t1', 0.05));
    expect(pts).toHaveLength(1);
    expect(pts[0]).toMatchObject({ credits: 0.05, tools: ['c1'], contextTokens: 125_000 });
  });

  it('credits 合计只算 credit 单位', () => {
    expect(kiroTurnCredits([{ unit: 'credit', usage: 0.1 }, { unit: 'Credits', usage: 0.2 }, { unit: 'token', usage: 99 }])).toBeCloseTo(0.3);
    expect(kiroTurnCredits(null)).toBe(0);
  });

  it('进账本：credits 带过去；Kiro 月窗口同时统计 claude 和 kirocli', () => {
    expect(isLedgerBackend('kirocli')).toBe(true);
    const req = cachePointToRequest(
      { id: 'kirocli:S:t', turn: 0, input: 0, create: 0, read: 0, rate: 0, output: 0, credits: 0.05 },
      { backend: 'kirocli', id: 'kirocli:S:t', at: 1, account: 'k1', accountKind: 'kiro', session: null, layer: 'delegate', agent: null, toolUseId: null, effort: null } as never,
    );
    expect(req.credits).toBe(0.05);
    expect(windowRequestBackends({ backend: 'claude', accountKind: 'kiro' })).toEqual(['claude', 'kirocli']);
    expect(windowRequestBackends({ backend: 'claude', accountKind: 'subscription' })).toEqual(['claude']);
  });
});

describe('令牌来源（共用 kiro.rs 凭据）', () => {
  const NOW = Date.parse('2026-11-29T00:00:00Z');

  it('解析工具函数', () => {
    expect(parseExpiresAt('2026-11-29T01:00:00Z')).toBe(NOW + 3_600_000);
    expect(parseExpiresAt(1_800_000_000)).toBe(1_800_000_000_000);
    expect(parseExpiresAt('x')).toBeNull();
    expect(normalizeProvider('github')).toBe('Github');
    expect(normalizeProvider('IdC')).toBe('Enterprise');
    expect(normalizeProvider('weird')).toBeNull();
    expect(pickExportedCredential({ accounts: [{ id: 1 }, { id: 2, x: 1 }] }, 2)).toEqual({ id: 2, x: 1 });
    expect(pickExportedCredential([{ credentials: { id: 7 } }], 9)).toEqual({ credentials: { id: 7 } });
    expect(pickExportedCredential({}, 1)).toBeNull();
    expect(toAccessToken({ credentials: { accessToken: 'a', expiresAt: '2026-11-29T01:00:00Z', authMethod: 'social', profileArn: 'arn' } }, 'kiroIde')).toEqual({
      token: { accessToken: 'a', expiresAt: '2026-11-29T01:00:00.000Z', profileArn: 'arn', authMethod: 'social', provider: 'Google' },
      expMs: NOW + 3_600_000,
    });
    const social = { accessToken: 'a', expiresAt: NOW + 1, authMethod: 'social' };
    expect(toAccessToken(social, 'github')?.token).toMatchObject({ authMethod: 'social', provider: 'Github' });
    expect(toAccessToken(social, 'google')?.token.provider).toBe('Google');
    expect(toAccessToken({ accessToken: 'a', expiresAt: NOW + 1, authMethod: 'idc' }, 'idc')?.token).toMatchObject({ authMethod: 'IdC', provider: 'Enterprise' });
    expect(toAccessToken({ accessToken: 'a', expiresAt: NOW + 1, authMethod: 'idc' }, 'builderId')?.token.provider).toBe('BuilderId');
    expect(toAccessToken({ expiresAt: NOW }, null)).toBeNull();
  });

  function source(responses: Array<{ ok: boolean; status: number; json: unknown }>, kiro: Record<string, unknown> = { method: 'builderId', credentialId: 3, keyId: 1 }) {
    const dir = kiroAccountDir('k1', kiro);
    const calls: string[] = [];
    const logs: string[] = [];
    const src = new KiroTokenSource({
      request: async (method, pathname) => {
        calls.push(`${method} ${pathname}`);
        const r = responses.shift();
        if (!r) throw new Error('unexpected');
        return r;
      },
      dataDir: () => tmp,
      accountDir: (id) => (id === 'k1' ? dir : null),
      now: () => NOW,
      log: (m) => logs.push(m),
    });
    return { src, calls, logs };
  }
  const exp = (ms: number) => ({ ok: true, status: 200, json: { accounts: [{ id: 3, credentials: { accessToken: `tok${ms}`, expiresAt: new Date(NOW + ms).toISOString(), authMethod: 'idc' } }] } });

  it('令牌还够久：直接导出并缓存；并发合并成一次', async () => {
    const { src, calls } = source([exp(3_600_000)]);
    const [a, b] = await Promise.all([src.accessToken('k1'), src.accessToken('k1')]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ accessToken: 'tok3600000', authMethod: 'IdC', provider: 'BuilderId' });
    await src.accessToken('k1');
    expect(calls).toEqual(['GET /credentials/export?ids=3']);
  });

  it('快过期先刷新再导出；刷新失败报脱敏错误', async () => {
    const { src, calls } = source([exp(60_000), { ok: true, status: 200, json: {} }, exp(3_600_000)]);
    expect((await src.accessToken('k1')).accessToken).toBe('tok3600000');
    expect(calls).toEqual(['GET /credentials/export?ids=3', 'POST /credentials/3/refresh', 'GET /credentials/export?ids=3']);

    const bad = source([exp(60_000), { ok: false, status: 500, json: { error: { message: 'refreshToken=abc expired' } } }]);
    await expect(bad.src.accessToken('k1')).rejects.toThrow(/^Kiro 账号凭据不可用：/);
  });

  it('kiro.rs 0.9.9 实测的 export 形状：账号 id 是 UUID、expiresAt 是毫秒、idp 给出 provider', async () => {
    // 2026-11 用假凭据在隔离的 kiro.rs 上实测：GET /credentials/export?ids=N 只返回这一条，accounts[].id 与凭据 id 无关
    const real = (ms: number, extra: Record<string, unknown>) => ({
      ok: true,
      status: 200,
      json: {
        version: '1.8.3',
        exportedAt: NOW,
        accounts: [{ id: 'ec53e5bd-48ab-4009-bcd1-db57db546684', email: '', machineId: 'm', status: 'active', ...extra, credentials: { accessToken: 'ATOK', csrfToken: '', refreshToken: 'R', region: 'us-east-1', expiresAt: NOW + ms, ...(extra.credentials as object) } }],
        groups: [],
        tags: [],
      },
    });
    const social = source([real(3_600_000, { idp: 'Google', profileArn: 'arn:aws:codewhisperer:us-east-1:0:profile/X', credentials: { authMethod: 'social' } })], { method: 'kiroIde', credentialId: 3, keyId: 1 });
    expect(await social.src.accessToken('k1')).toEqual({
      accessToken: 'ATOK',
      expiresAt: new Date(NOW + 3_600_000).toISOString(),
      profileArn: 'arn:aws:codewhisperer:us-east-1:0:profile/X',
      authMethod: 'social',
      provider: 'Google',
    });
    const idc = source([real(3_600_000, { idp: 'BuilderId', credentials: { authMethod: 'IdC', clientId: 'c', clientSecret: 's' } })]);
    expect(await idc.src.accessToken('k1')).toMatchObject({ authMethod: 'IdC', provider: 'BuilderId' });
    // 刷新失败的真实返回：{ error: { type, message } }，HTTP 500
    const bad = source([real(60_000, { idp: 'Google', credentials: { authMethod: 'social' } }), { ok: false, status: 500, json: { error: { type: 'internal_error', message: '内部错误: refreshToken 已被截断（长度: 17 字符）。' } } }]);
    await expect(bad.src.accessToken('k1')).rejects.toThrow('Kiro 账号凭据不可用：内部错误: refreshToken 已被截断');
  });

  // kiro.rs 1.8.3 实测 export 形状（BuilderId / IdC）：accounts[].credentials 里没有 profileArn
  const builderIdExport = (ms: number) => ({
    ok: true,
    status: 200,
    json: {
      version: '1.8.3',
      accounts: [{
        idp: 'BuilderId',
        credentials: { accessToken: 'ATOK', csrfToken: '', refreshToken: 'R', clientId: 'c', clientSecret: 's', region: 'us-east-1', expiresAt: NOW + ms, authMethod: 'IdC' },
        subscription: { title: 'KIRO FREE', type: 'Free' },
      }],
    },
  });
  const ARN = 'arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST';

  it('export 不带 profileArn：从 kiro.rs 的 credentials.json 按凭据 id 补上', async () => {
    fs.writeFileSync(path.join(tmp, 'credentials.json'), JSON.stringify([
      { id: 2, profileArn: 'arn:aws:codewhisperer:us-east-1:0:profile/OTHER' },
      { id: 3, profileArn: ARN, refreshToken: 'R' },
    ]));
    const { src, logs } = source([builderIdExport(3_600_000)]);
    expect(await src.accessToken('k1')).toEqual({
      accessToken: 'ATOK',
      expiresAt: new Date(NOW + 3_600_000).toISOString(),
      profileArn: ARN,
      authMethod: 'IdC',
      provider: 'BuilderId',
    });
    expect(logs).toEqual([]);
  });

  it('export 自带 profileArn 时优先用导出的', async () => {
    fs.writeFileSync(path.join(tmp, 'credentials.json'), JSON.stringify([{ id: 3, profileArn: ARN }]));
    const withArn = builderIdExport(3_600_000);
    (withArn.json.accounts[0]!.credentials as Record<string, unknown>).profileArn = 'arn:exported';
    expect((await source([withArn]).src.accessToken('k1')).profileArn).toBe('arn:exported');
  });

  it('两处都没有 profileArn：不硬编码默认值，打一条不含敏感值的提示', async () => {
    fs.writeFileSync(path.join(tmp, 'credentials.json'), JSON.stringify([{ id: 3, refreshToken: 'R' }]));
    const a = source([builderIdExport(3_600_000)]);
    const tok = await a.src.accessToken('k1');
    expect(tok).not.toHaveProperty('profileArn');
    expect(tok).toMatchObject({ accessToken: 'ATOK', authMethod: 'IdC', provider: 'BuilderId' });
    expect(a.logs).toHaveLength(1);
    expect(a.logs[0]).toContain('profileArn');
    expect(a.logs[0]).not.toMatch(/ATOK|R"|clientSecret/);

    // credentials.json 根本不存在也一样
    fs.rmSync(path.join(tmp, 'credentials.json'));
    const b = source([builderIdExport(3_600_000)]);
    expect(await b.src.accessToken('k1')).not.toHaveProperty('profileArn');
    expect(b.logs).toHaveLength(1);
  });

  function controlled(withGeneration = true) {
    const dir = kiroAccountDir('k1', { method: 'builderId', credentialId: 3, keyId: 1 });
    const target: { dir: string | null; generation?: number } = { dir, generation: 1 };
    const request = vi.fn<(method: string, pathname: string) => Promise<AdminResponse>>();
    const now = vi.fn(() => NOW);
    const dataDir = vi.fn(() => tmp);
    const src = new KiroTokenSource({
      accountDir: id => id === 'k1' ? target.dir : null,
      generation: withGeneration ? id => id === 'k1' ? target.generation : undefined : undefined,
      request, now, dataDir, log: () => {},
    });
    return { src, request, target, dir, now, dataDir };
  }

  function delayed() {
    let resolve!: (response: AdminResponse) => void;
    const promise = new Promise<AdminResponse>(done => { resolve = done; });
    return { promise, resolve };
  }

  it.each([true, false])('同代复用，目录消失立即拒绝缓存，恢复后重取，过期不复用（代次钩子 %s）', async enabled => {
    const { src, request, target, dir, now } = controlled(enabled);
    request.mockResolvedValueOnce(exp(3_600_000)).mockResolvedValueOnce(exp(3_700_000)).mockResolvedValueOnce(exp(7_200_000));
    const first = await src.accessToken('k1');
    expect(await src.accessToken('k1')).toEqual(first);
    target.dir = null;
    await expect(src.accessToken('k1')).rejects.toThrow('不是 Kiro 账号');
    expect(request).toHaveBeenCalledOnce();
    target.dir = dir;
    const second = await src.accessToken('k1');
    expect(second).not.toEqual(first);
    now.mockReturnValue(NOW + 3_700_000);
    expect(await src.accessToken('k1')).not.toEqual(second);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('缓存必须匹配原代次、原目录和原绑定；停用后即使同代恢复也不能复活', async () => {
    const { src, request, target } = controlled();
    request.mockResolvedValue(exp(3_600_000));
    await src.accessToken('k1');
    target.generation = 2;
    await src.accessToken('k1');
    expect(request).toHaveBeenCalledTimes(2);
    delete target.generation;
    await expect(src.accessToken('k1')).rejects.toThrow('不是 Kiro 账号');
    expect(request).toHaveBeenCalledTimes(2);
    target.generation = 2;
    await src.accessToken('k1');
    target.dir = kiroAccountDir('moved', { method: 'builderId', credentialId: 3, keyId: 1 });
    await src.accessToken('k1');
    expect(request).toHaveBeenCalledTimes(4);
    kiroAccountDir('moved', { method: 'idc', credentialId: 4, keyId: 2 });
    request.mockResolvedValueOnce({ ok: true, status: 200, json: { accounts: [{ id: 4, accessToken: 'fake', expiresAt: NOW + 3_600_000 }] } });
    await src.accessToken('k1');
    expect(request).toHaveBeenLastCalledWith('GET', '/credentials/export?ids=4');
    expect(request).toHaveBeenCalledTimes(5);
  });

  it.each(['换代', 'forget', '全部 forget', '停用', '移除'])('%s 后旧请求迟到不能写回、返回或清除新版在途', async reason => {
    const { src, request, target, dir, dataDir } = controlled();
    const old = delayed();
    const next = delayed();
    request.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const pending = src.accessToken('k1');
    expect(src.accessToken('k1')).toBe(pending);
    if (reason === '换代') target.generation = 2;
    if (reason === 'forget') src.forget('k1');
    if (reason === '全部 forget') src.forget();
    if (reason === '停用' || reason === '移除') {
      if (reason === '停用') delete target.generation;
      else target.dir = null;
      await expect(src.accessToken('k1')).rejects.toThrow('不是 Kiro 账号');
      target.generation = 1;
      target.dir = dir;
    }
    const current = src.accessToken('k1');
    expect(current).not.toBe(pending);
    old.resolve(exp(3_600_000));
    await expect(pending).rejects.toThrow('账号状态已变化');
    expect(dataDir).not.toHaveBeenCalled();
    expect(src.accessToken('k1')).toBe(current);
    next.resolve(exp(3_700_000));
    const fresh = await current;
    expect(fresh.expiresAt).toBe(new Date(NOW + 3_700_000).toISOString());
    expect(await src.accessToken('k1')).toEqual(fresh);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('旧请求晚于新代成功才返回，不能覆盖新缓存；无效 ID 不能回落默认目录', async () => {
    const { src, request, target } = controlled();
    const old = delayed();
    request.mockReturnValueOnce(old.promise).mockResolvedValueOnce(exp(3_700_000));
    const pending = src.accessToken('k1');
    target.generation = 2;
    const current = await src.accessToken('k1');
    old.resolve(exp(3_600_000));
    await expect(pending).rejects.toThrow('账号状态已变化');
    expect(await src.accessToken('k1')).toEqual(current);
    const accountDir = vi.fn(() => target.dir);
    const fallback = new KiroTokenSource({ accountDir, request, dataDir: () => tmp });
    await expect(fallback.accessToken('')).rejects.toThrow('不是 Kiro 账号');
    expect(fallback.apiKey('../k1')).toBeNull();
    expect(accountDir).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([1, 2, 3])('第 %s 次 Admin 应答前失效：停止后续步骤，不读补充字段也不返回旧结果', async phase => {
    const { src, request, target, dataDir } = controlled();
    const gate = delayed();
    let entered!: () => void;
    const waiting = new Promise<void>(done => { entered = done; });
    const short = exp(60_000);
    const refreshed = { ok: true, status: 200, json: {} };
    if (phase > 1) request.mockResolvedValueOnce(short);
    if (phase > 2) request.mockResolvedValueOnce(refreshed);
    request.mockImplementationOnce(() => { entered(); return gate.promise; });
    const pending = src.accessToken('k1');
    await waiting;
    dataDir.mockClear();
    if (phase === 1) target.dir = null;
    if (phase === 2) delete target.generation;
    if (phase === 3) target.generation = 2;
    gate.resolve(phase === 1 ? short : phase === 2 ? refreshed : exp(3_600_000));
    await expect(pending).rejects.toThrow('Kiro 账号凭据不可用');
    expect(dataDir).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(phase);
  });

  it('同步 API Key 路径也要求当前目标，停用、无原址及读取期间换代均不可用', () => {
    const { src, target, dir, request, dataDir } = controlled();
    kiroAccountDir('k1', { method: 'apiKey', credentialId: 3, keyId: 1 });
    fs.writeFileSync(path.join(tmp, 'credentials.json'), JSON.stringify([{ id: 3, kiroApiKey: 'fake' }]));
    expect(src.apiKey('k1')).toBe('fake');
    delete target.generation;
    expect(src.apiKey('k1')).toBeNull();
    target.generation = 2;
    target.dir = null;
    expect(src.apiKey('k1')).toBeNull();
    expect(dataDir).toHaveBeenCalledOnce();
    target.dir = dir;
    dataDir.mockImplementationOnce(() => { target.generation = 3; return tmp; });
    expect(src.apiKey('k1')).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('不是 Kiro 账号 / 旧版账号 / API Key 账号不给令牌', async () => {
    await expect(source([]).src.accessToken('nope')).rejects.toThrow('不是 Kiro 账号');
    await expect(source([], { method: 'kiroIde', port: 9000 }).src.accessToken('k1')).rejects.toThrow('旧版');
    await expect(source([], { method: 'apiKey', credentialId: 3, keyId: 1 }).src.accessToken('k1')).rejects.toThrow('API Key');
  });

  it('API Key 账号从 kiro.rs 的 credentials.json 按凭据 id 读 kiroApiKey', () => {
    fs.writeFileSync(path.join(tmp, 'credentials.json'), JSON.stringify([{ id: 2, kiroApiKey: 'ksk_other' }, { id: 3, kiroApiKey: 'ksk_mine' }]));
    expect(readKiroApiKey(path.join(tmp, 'credentials.json'), 3)).toBe('ksk_mine');
    expect(readKiroApiKey(path.join(tmp, 'missing.json'), 3)).toBeNull();
    expect(source([], { method: 'apiKey', credentialId: 3, keyId: 1 }).src.apiKey('k1')).toBe('ksk_mine');
    expect(source([]).src.apiKey('k1')).toBeNull();
  });
});

describe('账号来源（就是 Kiro 账号）', () => {
  function make(states: Record<string, string>) {
    const list = [
      { id: 'ok1', dir: kiroAccountDir('ok1', { method: 'builderId', credentialId: 1, keyId: 1 }), label: 'A' },
      { id: 'q1', dir: kiroAccountDir('q1', { method: 'kiroIde', credentialId: 2, keyId: 2 }), label: 'B' },
      { id: 'old', dir: kiroAccountDir('old', { method: 'kiroIde', port: 9000 }), label: 'C' },
      { id: 'gone', dir: kiroAccountDir('gone', { method: 'idc', credentialId: 4, keyId: 4 }), label: 'D' },
    ];
    return new KirocliAccountSource({
      listKiroAccounts: () => list,
      credentialState: (id) => (states[id] ?? 'unknown') as never,
      root: () => path.join(tmp, 'kirocli'),
    });
  }

  it('KIRO_HOME 放在 kirocli 根下按账号 id 分目录；id 不安全返回 null', () => {
    expect(kirocliHomeOf('abc', path.join(tmp, 'r'))).toBe(path.join(path.resolve(tmp, 'r'), 'abc'));
    expect(kirocliHomeOf('../x', tmp)).toBeNull();
  });

  it('凭据状态 → 可用性；旧版账号不可用', () => {
    const s = make({ ok1: 'ok', q1: 'quota', gone: 'missing' });
    expect(s.check('ok1')).toEqual({ usable: true, reason: null });
    expect(s.check('q1')).toEqual({ usable: true, reason: '本月额度已用完' });
    expect(s.check('gone').usable).toBe(false);
    expect(s.check('old').usable).toBe(false);
    expect(s.check('nobody').usable).toBe(false);
    expect(make({}).check('ok1')).toEqual({ usable: null, reason: null });
    expect(s.accountFor('ok1')).toEqual({ id: 'ok1', dir: path.join(path.resolve(tmp, 'kirocli'), 'ok1'), label: 'A' });
    expect(s.accountFor('old')).toBeNull();
    expect(s.activeAccount()?.id).toBe('ok1');
    expect(s.isAccountLoggedIn('gone')).toBe(false);
  });

  it('显式账号只核对本目标和原址；失效、未知 ID、旧版与错形不枚举或回落', () => {
    const dir = kiroAccountDir('only', { method: 'builderId', credentialId: 3, keyId: 1 });
    const listKiroAccounts = vi.fn(() => { throw new Error('禁止枚举'); });
    const readApi = vi.fn(readApiConfig);
    const credentialState = vi.fn(() => 'unknown' as const);
    const target = { dir, generation: 7 };
    const src = new KirocliAccountSource({
      listKiroAccounts, readApi, credentialState, root: () => path.join(tmp, 'cli'),
      runtimeTarget: id => id === 'only' ? target : undefined,
    });
    expect(src.check('only')).toEqual({ usable: null, reason: null });
    expect(src.accountFor('only')).toEqual({ id: 'only', generation: 7, dir: path.join(tmp, 'cli', 'only') });
    expect(readApi.mock.calls).toEqual([[dir], [dir]]);
    expect(credentialState.mock.calls).toEqual([['only', dir], ['only', dir]]);
    for (const id of ['disabled', 'gone', '../only', '']) {
      expect(src.check(id)).toEqual({ usable: false, reason: 'Kiro 账号不存在' });
      expect(src.accountFor(id)).toBeNull();
    }
    expect(readApi).toHaveBeenCalledTimes(2);
    kiroAccountDir('only', { method: 'kiroIde', port: 9000 });
    expect(src.check('only').reason).toContain('旧版');
    expect(src.accountFor('only')).toBeNull();
    kiroAccountDir('only', { method: 'kiroIde', credentialId: 'bad' });
    expect(src.accountFor('only')).toBeNull();
    expect(credentialState).toHaveBeenCalledTimes(2);
    expect(listKiroAccounts).not.toHaveBeenCalled();
  });

  it('展示仅核对传入行的原址和安全 ID，不查运行目标、凭据或列表，不暴露私有目录', () => {
    const dir = kiroAccountDir('shown', { method: 'builderId', credentialId: 3, keyId: 1 });
    const row = { id: 'shown', dir, label: 'Shown', disabled: true };
    const readApi = vi.fn(readApiConfig);
    const listKiroAccounts = vi.fn(() => [row]);
    const runtimeTarget = vi.fn(() => undefined);
    const credentialState = vi.fn(() => 'missing' as const);
    const src = new KirocliAccountSource({
      listKiroAccounts, runtimeTarget, credentialState, readApi, root: () => path.join(tmp, 'cli'),
    });
    expect(src.displayHome(row)).toBe(path.join(tmp, 'cli', row.id));
    expect(src.displayHome({ ...row, id: '../shown' })).toBeNull();
    expect(src.displayHome({ ...row, dir: '' })).toBeNull();
    expect(readApi.mock.calls).toEqual([[dir]]);
    kiroAccountDir('shown', { method: 'kiroIde', port: 9000 });
    expect(src.displayHome(row)).toBeNull();
    kiroAccountDir('shown', { method: 'builderId', credentialId: 'bad' });
    expect(src.displayHome(row)).toBeNull();
    expect(runtimeTarget).not.toHaveBeenCalled();
    expect(credentialState).not.toHaveBeenCalled();
    expect(listKiroAccounts).not.toHaveBeenCalled();
  });

  it('自动选择只枚举一次，过滤停用和目录不符，优先可用、再未知、绝不回落明确不可用', () => {
    const rows = ['disabled', 'moved', 'missing', 'blocked', 'maybe', 'ready'].map((id, i) => ({
      id, dir: kiroAccountDir(id, { method: 'builderId', credentialId: i + 1, keyId: i + 1 }), label: id,
    }));
    const targets = new Map(rows.slice(1).map(row => [row.id, { dir: row.dir, generation: 2 }]));
    targets.set('moved', { dir: path.join(tmp, 'elsewhere'), generation: 3 });
    const readApi = vi.fn(readApiConfig);
    const listKiroAccounts = vi.fn(() => rows);
    const src = new KirocliAccountSource({
      runtimeTarget: id => targets.get(id), listKiroAccounts, readApi, root: () => path.join(tmp, 'cli'),
      credentialState: id => id === 'missing' ? 'missing' : id === 'blocked' ? 'disabled' : id === 'maybe' ? 'unknown' : 'quota',
    });
    expect(src.activeAccount()).toEqual({ id: 'ready', generation: 2, dir: path.join(tmp, 'cli', 'ready'), label: 'ready' });
    expect(listKiroAccounts).toHaveBeenCalledOnce();
    expect(readApi.mock.calls).toEqual(rows.slice(2).map(row => [row.dir]));
    expect(src.accountFor('disabled')).toBeNull();
    expect(src.accountFor('blocked')).toBeNull();
    expect(src.accountFor('missing')).toBeNull();
    targets.delete('ready');
    expect(src.activeAccount()?.id).toBe('maybe');
    expect(src.isLoggedIn()).toBeNull();
    targets.delete('maybe');
    expect(src.activeAccount()).toBeNull();
    expect(src.isLoggedIn()).toBe(false);
    const legacy = make({ ok1: 'disabled', q1: 'missing', gone: 'disabled' });
    expect(legacy.activeAccount()).toBeNull();
    expect(legacy.accountFor('ok1')).toBeNull();
    expect(legacy.isLoggedIn()).toBe(false);
  });

  it('首个账号不可用时活动账号取第一个可用的', () => {
    const s = make({ ok1: 'disabled', q1: 'ok' });
    expect(s.activeAccount()?.id).toBe('q1');
    expect(s.isLoggedIn()).toBe(true);
  });
});

describe('组件', () => {
  it('检查版本走 update --check；自定义路径不能升级', async () => {
    const exe = touch(path.join(tmp, 'kiro-cli.exe'));
    const runs: string[][] = [];
    const cli = new KiroCli({
      resolveKiroCli: () => ({ execPath: exe, installKind: 'standalone' }),
      runCommand: async (_cmd, args) => {
        runs.push(args);
        if (args[0] === '--version') return { code: 0, stdout: 'kiro-cli 3.7.1\n', stderr: '' } as never;
        return { code: 0, stdout: 'Update available: 3.7.1 → 3.8.0\n', stderr: '' } as never;
      },
    });
    const s = await cli.check();
    expect(s).toMatchObject({ installed: true, custom: false, version: '3.7.1', latest: '3.8.0', updateAvailable: true, checkError: null });
    expect(runs).toContainEqual(['update', '--check']);
    cli.dispose();

    const custom = new KiroCli({
      resolveKiroCli: () => ({ execPath: exe, installKind: 'custom' }),
      runCommand: async () => ({ code: 0, stdout: 'kiro-cli 3.7.1', stderr: '' }) as never,
    });
    await expect(custom.update()).rejects.toThrow();
    custom.dispose();
  });

  it('虚拟机模式返回固定版本，不查本机、不联网、不能升级', async () => {
    const resolveKiroCli = vi.fn(() => null);
    const runCommand = vi.fn();
    const fetchFn = vi.fn();
    const cli = new KiroCli({ guestVersion: () => '3.14.0', resolveKiroCli, runCommand: runCommand as never, fetch: fetchFn as never });
    expect(cli.installed()).toBe(true);
    cli.prefetchVersion();
    expect(await cli.check()).toMatchObject({ installed: true, version: '3.14.0', updateAvailable: false });
    await expect(cli.update()).rejects.toMatchObject({ status: 409 });
    for (const fn of [resolveKiroCli, runCommand, fetchFn]) expect(fn).not.toHaveBeenCalled();
    cli.dispose();
  });
});
