import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SUBAGENTS, type SubagentAvailability, type SubagentConfig } from '@cosyee/shared';
import type { DelegateBackend } from '../delegate/backend.js';
import { accountCandidates, resolveRoute, type RouteDeps } from '../delegate/routes.js';
import { createHandler, type HttpDeps } from '../http.js';
import { ToolProfiles } from '../toolProfiles.js';
import { buildClaudeTranslateArgs, type ClaudeTranslateDeps } from '../translate/claudeRunner.js';
import { sanitizeRoute, sanitizeSkillOptRun, StateStore } from '../workspaces.js';
import { createClaudeOneShot } from './triggerEval.js';

const temps: string[] = [];
function mkTmp(prefix = 'cosyee-skillopt-runcfg-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('SkillOptRunConfig 持久化与 sanitize', () => {
  it('StateStore 读写、落盘重读与清除 skillOptRun', async () => {
    const dir = mkTmp();
    const file = path.join(dir, 'state.json');
    const store = new StateStore(file);
    expect(store.getSkillOptRun()).toBeNull();

    const saved = store.setSkillOptRun({ account: 'acct01', model: 'opus', effort: 'high' });
    expect(saved).toEqual({ account: 'acct01', model: 'opus', effort: 'high' });
    expect(store.getSkillOptRun()).toEqual({ account: 'acct01', model: 'opus', effort: 'high' });
    await store.idle();

    const reloaded = new StateStore(file);
    expect(reloaded.getSkillOptRun()).toEqual({ account: 'acct01', model: 'opus', effort: 'high' });

    expect(reloaded.setSkillOptRun(null)).toBeNull();
    await reloaded.idle();
    expect(new StateStore(file).getSkillOptRun()).toBeNull();
  });

  it('sanitizeSkillOptRun 校验格式，非法字段丢弃或返回 null', () => {
    expect(sanitizeSkillOptRun(null)).toBeNull();
    expect(sanitizeSkillOptRun({ account: 'bad id!', model: 'sonnet' })).toBeNull();
    expect(sanitizeSkillOptRun({ account: 'default', model: '' })).toBeNull();
    expect(sanitizeSkillOptRun({ account: 'default', model: 'sonnet', effort: 'bogus' })).toEqual({
      account: 'default',
      model: 'sonnet',
    });
  });

  it('sanitizeRoute 保留合法 pinAccount，忽略非法值', () => {
    expect(sanitizeRoute({ backend: 'claude', group: 'api', pinAccount: 'api01', model: null, effort: null })).toEqual({
      backend: 'claude',
      group: 'api',
      pinAccount: 'api01',
      model: null,
      effort: null,
    });
    expect(sanitizeRoute({ backend: 'claude', group: 'api', pinAccount: 'bad id!', model: null, effort: null })).toEqual({
      backend: 'claude',
      group: 'api',
      model: null,
      effort: null,
    });
  });
});

describe('ToolProfiles.createForSession', () => {
  it('仅给指定会话绑定快照，不改动全局 currentProfile 与 legacyProfile', () => {
    const state = ToolProfiles.migrate({ subagents: structuredClone(DEFAULT_SUBAGENTS) });
    const save = vi.fn();
    const tp = new ToolProfiles(state, save);
    const beforeCurrent = state.currentProfile;
    const beforeLegacy = state.legacyProfile;

    const created = tp.createForSession('sess-stage-1', {
      subagents: {
        mode: 'delegate',
        native: structuredClone(DEFAULT_SUBAGENTS.native),
        delegate: {
          default: { backend: 'claude', group: 'api', pinAccount: 'api01', model: null, effort: null },
          agents: {},
        },
      },
    });

    expect(state.currentProfile).toBe(beforeCurrent);
    expect(state.legacyProfile).toBe(beforeLegacy);
    expect(tp.resolve('sess-stage-1', false)).toBe(created.id);
    expect(tp.resolve('other-session', true)).toBe(beforeCurrent);
    expect(tp.get(created.id).subagents.delegate.default?.pinAccount).toBe('api01');
    expect(save).toHaveBeenCalled();

    // 相同内容复用已有快照 id
    const second = tp.createForSession('sess-stage-2', {
      subagents: {
        mode: 'delegate',
        native: structuredClone(DEFAULT_SUBAGENTS.native),
        delegate: {
          default: { backend: 'claude', group: 'api', pinAccount: 'api01', model: null, effort: null },
          agents: {},
        },
      },
    });
    expect(second.id).toBe(created.id);
  });
});

describe('routes.ts pinAccount 优先排序', () => {
  function fakeClaude(avail: Record<string, SubagentAvailability>): DelegateBackend {
    return {
      id: 'claude',
      label: 'Claude',
      available: () => true,
      availability: () => ({ ok: true }),
      accountAvailability: (id) => avail[id] ?? { ok: true },
      models: async () => ({ models: [], current: null, at: 0 }),
      run: async () => ({ sessionId: 's1', stopReason: 'end_turn', response: 'ok', toolCalls: 0 }),
    };
  }

  it('pinAccount 可用时排到候选首位；不可用时退回原顺序；不认废弃的 accountId', () => {
    const backend = fakeClaude({
      a1: { ok: true },
      a2: { ok: true },
      a3: { ok: false, reason: '未登录' },
    });
    const deps: RouteDeps = {
      backendFor: (id) => (id === 'claude' ? backend : null),
      accountsForGroup: () => ['a1', 'a2', 'a3'],
      defaultAccountForGroup: () => 'a1',
    };

    expect(accountCandidates('claude', { deps })).toEqual(['a1', 'a2']);
    expect(accountCandidates('claude', { pinAccount: 'a2', deps })).toEqual(['a2', 'a1']);
    expect(accountCandidates('claude', { pinAccount: 'a3', deps })).toEqual(['a1', 'a2']);

    const cfgPinned: SubagentConfig = {
      mode: 'delegate',
      native: structuredClone(DEFAULT_SUBAGENTS.native),
      delegate: {
        default: { backend: 'claude', group: 'claude', pinAccount: 'a2', model: null, effort: null },
        agents: {},
      },
    };
    expect(resolveRoute(cfgPinned, 'Explore', deps)?.accountId).toBe('a2');

    const cfgDeprecated: SubagentConfig = {
      mode: 'delegate',
      native: structuredClone(DEFAULT_SUBAGENTS.native),
      delegate: {
        default: { backend: 'claude', group: 'claude', accountId: 'a2', model: null, effort: null },
        agents: {},
      },
    };
    expect(resolveRoute(cfgDeprecated, 'Explore', deps)?.accountId).toBe('a1');
  });
});

describe('触发评估 createClaudeOneShot 与 effort 透传', () => {
  it('buildClaudeTranslateArgs 仅在指定 effort 时附加 --effort', () => {
    const withoutEffort = buildClaudeTranslateArgs({ model: 'haiku', settingsFile: null, claudePath: 'claude' });
    expect(withoutEffort).not.toContain('--effort');

    const withEffort = buildClaudeTranslateArgs({ model: 'opus', effort: 'high', settingsFile: null, claudePath: 'claude' });
    const idx = withEffort.indexOf('--effort');
    expect(idx).toBeGreaterThan(-1);
    expect(withEffort[idx + 1]).toBe('high');
  });

  it('createClaudeOneShot 配置存在时只用配置账号/模型/强度，且不强制关闭思考；账号不可用时报错', async () => {
    const dir = mkTmp();
    const spawned: { args: string[]; settingsJson: Record<string, unknown> | null }[] = [];

    const fakeSpawn = ((_cmd: string, args: string[]) => {
      const sIdx = args.indexOf('--settings');
      const settingsPath = sIdx >= 0 ? args[sIdx + 1] : null;
      const settingsJson = settingsPath && fs.existsSync(settingsPath)
        ? (JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>)
        : null;
      spawned.push({ args: [...args], settingsJson });

      const proc = new EventEmitter() as unknown as ReturnType<NonNullable<ClaudeTranslateDeps['spawn']>>;
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      Object.assign(proc, { stdin, stdout, stderr, pid: 12345 });
      queueMicrotask(() => proc.emit('spawn'));
      stdin.once('data', () => {
        stdout.write(`${JSON.stringify({ type: 'result', result: '{"skill":null}' })}\n`);
        proc.emit('close', 0, null);
      });
      return proc;
    }) as NonNullable<ClaudeTranslateDeps['spawn']>;

    const prepared: string[] = [];
    const deps: ClaudeTranslateDeps = {
      claudePath: () => 'claude',
      candidates: (r) => (r.group === 'api' ? ['other1', 'target01'] : []),
      prepare: (id) => {
        prepared.push(id);
        return { id, dir, mainDir: dir };
      },
      cwd: () => dir,
      spawn: fakeSpawn,
      kill: () => {},
    };

    const oneShot = createClaudeOneShot(deps, 'haiku', () => ({ account: 'target01', model: 'opus', effort: 'high' }));
    const out = await oneShot('sys', 'user', new AbortController().signal);
    expect(out).toBe('{"skill":null}');
    expect(prepared).toEqual(['target01']);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.args).toContain('--model');
    expect(spawned[0]!.args[spawned[0]!.args.indexOf('--model') + 1]).toBe('opus');
    expect(spawned[0]!.args).toContain('--effort');
    expect(spawned[0]!.args[spawned[0]!.args.indexOf('--effort') + 1]).toBe('high');
    expect(spawned[0]!.settingsJson?.alwaysThinkingEnabled).toBeUndefined();
    expect((spawned[0]!.settingsJson?.env as Record<string, string> | undefined)?.MAX_THINKING_TOKENS).toBeUndefined();

    // 配置账号不在候选里时报错
    const broken = createClaudeOneShot(deps, 'haiku', () => ({ account: 'missing01', model: 'opus' }));
    await expect(broken('sys', 'user', new AbortController().signal)).rejects.toThrow(/missing01/);
  });
});

describe('HTTP /api/evolve/skill-opt/config 与 /start', () => {
  async function startServer(opts: {
    validateTarget: (id: string) => { ok: true; dir: string | null } | { ok: false; code: 400 | 404 | 410; error: string };
    modelAvailable: (id: string, acct: string, model: string) => boolean;
  }) {
    const dir = mkTmp();
    const store = new StateStore(path.join(dir, 'state.json'));
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const deliveredCalls: unknown[] = [];
    const boundProfiles: unknown[] = [];

    let port = 0;
    const deps = {
      port: () => port,
      version: 'test',
      webDist: null,
      authToken: 'test-tok',
      store,
      sessions: {},
      manager: {
        modelAvailableOnAccount: opts.modelAvailable,
        bindSessionToolProfile: (sid: string, patch: unknown) => {
          boundProfiles.push({ sid, patch });
          return { id: 'p-test', profile: {} };
        },
        deliverSessionMessage: async (p: unknown) => {
          deliveredCalls.push(p);
          return 'ok' as const;
        },
      },
      accounts: {
        validateTarget: opts.validateTarget,
      },
      evolve: {
        skillOpt: {
          checkCanStart: () => null,
          workDirOf: () => workDir,
          markStarted: (target: string, stage: string, sessionId: string) => ({
            target,
            stages: { [stage]: { status: 'run', sessionId } },
            history: [],
            hash: 'h',
            view: {},
            locks: {},
          }),
        },
      },
    } as unknown as HttpDeps;

    const handler = createHandler(deps);
    const server = http.createServer((req, res) => { void handler(req, res); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    const reqJson = async (method: string, urlPath: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
        method,
        headers: {
          'x-cosyee-token': 'test-tok',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };
    return {
      store,
      deliveredCalls,
      boundProfiles,
      reqJson,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  it('config 读写校验 + start 传 handoff 并绑定会话专属子代理快照 + 不可用返回 400', async () => {
    let validAcct = true;
    const srv = await startServer({
      validateTarget: (id) => {
        if (id === 'default' && validAcct) return { ok: true, dir: null };
        return { ok: false, code: 404, error: '账号不存在' };
      },
      modelAvailable: (_id, _acct, model) => model !== 'bad-model',
    });

    try {
      // 初始未配置
      const g0 = await srv.reqJson('GET', '/api/evolve/skill-opt/config');
      expect(g0.status).toBe(200);
      expect(g0.body).toEqual({ config: null, valid: true });

      // 校验失败：不支持的模型 / 不存在的账号
      const badModel = await srv.reqJson('POST', '/api/evolve/skill-opt/config', {
        config: { account: 'default', model: 'bad-model', effort: 'high' },
      });
      expect(badModel.status).toBe(400);

      const badAcct = await srv.reqJson('POST', '/api/evolve/skill-opt/config', {
        config: { account: 'ghost01', model: 'sonnet', effort: 'high' },
      });
      expect(badAcct.status).toBe(400);

      // 保存合法配置
      const saved = await srv.reqJson('POST', '/api/evolve/skill-opt/config', {
        config: { account: 'default', model: 'opus', effort: 'high' },
      });
      expect(saved.status).toBe(200);
      expect(saved.body).toEqual({ config: { account: 'default', model: 'opus', effort: 'high' }, valid: true });

      // start：带 handoff + 绑定会话专属子代理配置
      const st = await srv.reqJson('POST', '/api/evolve/skill-opt/start', {
        target: 'skill:cosyee:hello',
        stage: 'effect',
      });
      expect(st.status).toBe(200);
      expect(srv.deliveredCalls).toHaveLength(1);
      expect((srv.deliveredCalls[0] as Record<string, unknown>).handoff).toEqual({
        account: 'default',
        model: 'opus',
        effort: 'high',
      });
      expect(srv.boundProfiles).toHaveLength(1);
      const patch = (srv.boundProfiles[0] as { patch: { subagents: SubagentConfig } }).patch;
      expect(patch.subagents.mode).toBe('delegate');
      expect(patch.subagents.delegate.default).toEqual({
        backend: 'claude',
        group: 'claude',
        pinAccount: 'default',
        model: null,
        effort: null,
      });
      expect(patch.subagents.delegate.agents).toEqual({});

      // 账号失效后：GET 返回 valid:false + reason；start 返回 400 且不再投递消息
      validAcct = false;
      const gInvalid = await srv.reqJson('GET', '/api/evolve/skill-opt/config');
      expect(gInvalid.status).toBe(200);
      expect(gInvalid.body).toMatchObject({ valid: false, reason: '账号不存在' });

      const stFail = await srv.reqJson('POST', '/api/evolve/skill-opt/start', {
        target: 'skill:cosyee:hello',
        stage: 'effect',
      });
      expect(stFail.status).toBe(400);
      expect(String(stFail.body.error)).toContain('运行配置里的账号/模型不可用');
      expect(srv.deliveredCalls).toHaveLength(1);

      // 清除配置后回到默认
      const cleared = await srv.reqJson('POST', '/api/evolve/skill-opt/config', { config: null });
      expect(cleared.status).toBe(200);
      expect(cleared.body).toEqual({ config: null, valid: true });
    } finally {
      await srv.close();
    }
  });
});
