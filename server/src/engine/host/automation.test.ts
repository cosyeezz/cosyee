import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { REQUIRED_CAPS } from '@cosyee/shared';
import type { ConfigField, ConfigFieldResult } from '@cosyee/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fault, type DriverEvent, type DriverInventory, type DriverPatch, type DriverSession, type DriverStart,
  type EngineAdapter, type NativeSessionRef,
} from '../contract.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { createMockFixture } from '../testing/mock-engine.js';
import {
  executeAgent, legacyDefaultEffort, mergeAgentReport,
  type AgentDeps, type AgentPayload, type AgentRun,
} from './automation.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tick(ms = 10) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function waitUntil(check: () => boolean | Promise<boolean>, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await tick(2);
  }
  throw new Error('等待超时');
}

function mockFixture() {
  const f = createMockFixture();
  cleanups.push(() => f.dispose());
  return f;
}

type MockFixture = ReturnType<typeof mockFixture>;

function depsFor(f: MockFixture, extra: Partial<AgentDeps> = {}): AgentDeps {
  return {
    registry: f.registry,
    toolkitCommand: 'cosyee-toolkit',
    defaultEffort: () => undefined,
    ...extra,
  };
}

function payloadOf(f: MockFixture, extra: Partial<AgentPayload> = {}): AgentPayload {
  return {
    kind: 'agent', prompt: '检查一下', cwd: f.cwd, backend: f.type, session: 'new',
    ...extra,
  };
}

function runOf(extra: Partial<AgentRun> = {}): AgentRun {
  return {
    id: 'run1', taskName: '巡检', number: 4, signal: new AbortController().signal,
    onSession: () => {}, ...extra,
  };
}

describe('executeAgent：新引擎自动化', () => {
  it('新开自动化会话：无人值守、只读资源、提示词与回报命令、onSession 回写', async () => {
    const f = mockFixture();
    f.script([{ kind: 'text', text: '一切正常' }, { kind: 'end' }]);
    const onSession = vi.fn((_id: string, _accountId?: string) => {});
    const result = await executeAgent(
      payloadOf(f, { readOnly: true, account: 'second' }),
      runOf({ onSession }),
      depsFor(f),
    );
    expect(result).toMatchObject({
      status: 'ok', summary: '一切正常', output: '一切正常', accountId: 'second',
    });
    expect(result.sessionId).toBeTruthy();
    expect(onSession).toHaveBeenCalledTimes(1);
    expect(onSession).toHaveBeenCalledWith(result.sessionId, 'second');

    const request = (await f.lastRequest())!;
    expect(request.model).toBe('small');
    expect(request.tools).toContain('Read');
    expect(request.tools).not.toContain('Edit');
    expect(request.tools).not.toContain('AskUserQuestion');
    expect(request.tools).not.toContain('ExitPlanMode');
    expect(request.messages).toHaveLength(1);
    const message = request.messages[0];
    expect(message).toMatchObject({
      messageId: 'run1', mode: 'queue', source: 'system',
      meta: { runId: 'run1', taskName: '巡检', number: 4 },
    });
    const text = message.content.map((c) => c.type === 'text' ? c.text : '').join('');
    expect(text).toContain('检查一下');
    expect(text).toContain(
      '这是定时任务「巡检」第 4 次运行（runId=run1）。完成后执行 cosyee-toolkit schedule report --run run1 '
      + '--status ok|fail|attention --summary "<一句话结果>" 汇报。',
    );
    const raw = await f.registry.session(result.sessionId!) as any;
    expect(raw.options).toMatchObject({ kind: 'automation', unattended: true, ephemeral: false });
  });

  it('复用自动化会话：校验目录、账号与用途，按需配置模型和强度', async () => {
    const f = mockFixture();
    f.script([{ kind: 'text', text: '第一次' }, { kind: 'end' }]);
    const first = await executeAgent(payloadOf(f, { prompt: '初次' }), runOf({ id: 'r1' }), depsFor(f));
    expect(first.status).toBe('ok');
    expect(first.sessionId).toBeTruthy();

    f.script([{ kind: 'text', text: '第二次' }, { kind: 'end' }]);
    const onSession = vi.fn((_id: string, _accountId?: string) => {});
    const reused = await executeAgent(payloadOf(f, {
      session: 'reuse', sessionId: first.sessionId, prompt: '继续', model: 'large', effort: 'high',
    }), runOf({ id: 'r2', taskName: '巡检', number: 2, backendAccount: 'first', onSession }), depsFor(f));
    expect(reused).toMatchObject({
      status: 'ok', output: '第二次', summary: '第二次',
      sessionId: first.sessionId, accountId: 'first',
    });
    expect(await f.lastRequest()).toMatchObject({ model: 'large', effort: 'high' });
    expect(onSession).toHaveBeenCalledWith(first.sessionId, 'first');

    // 绑定的 backendAccount 不一致
    const wrongAccount = await executeAgent(payloadOf(f, {
      session: 'reuse', sessionId: first.sessionId,
    }), runOf({ id: 'r3', backendAccount: 'second' }), depsFor(f));
    expect(wrongAccount.status).toBe('fail');
    expect(wrongAccount.summary).toContain('不一致');
    expect(wrongAccount.sessionId).toBe(first.sessionId);

    // payload.account 与目标会话不一致
    const wrongTarget = await executeAgent(payloadOf(f, {
      session: 'reuse', sessionId: first.sessionId, account: 'second',
    }), runOf({ id: 'r4' }), depsFor(f));
    expect(wrongTarget.status).toBe('fail');
    expect(wrongTarget.summary).toContain('不一致');

    // 工作目录不一致
    const wrongCwd = await executeAgent(payloadOf(f, {
      session: 'reuse', sessionId: first.sessionId, cwd: '/other/dir',
    }), runOf({ id: 'r5' }), depsFor(f));
    expect(wrongCwd.status).toBe('fail');
    expect(wrongCwd.summary).toContain('工作目录');

    // 目标会话不存在
    const missing = await executeAgent(payloadOf(f, {
      session: 'reuse', sessionId: 'missing-session',
    }), runOf({ id: 'r6' }), depsFor(f));
    expect(missing.status).toBe('fail');
    expect(missing.summary).toContain('会话不存在');
    expect(missing.sessionId).toBe('missing-session');
  });

  it('复用只接受 automation 会话，普通 chat 会话不能复用', async () => {
    const f = mockFixture();
    const engine = await f.registry.get(f.type);
    const chat = await engine.open({
      cwd: f.cwd, model: 'small', kind: 'chat', title: 'chat',
      account: { machine: f.registry.machine, type: f.type, accountId: 'first' },
    });
    const result = await executeAgent(payloadOf(f, {
      session: 'reuse', sessionId: chat.sessionId,
    }), runOf(), depsFor(f));
    expect(result.status).toBe('fail');
    expect(result.summary).toContain('用途不匹配');
    expect(f.lastRequest()).toBeNull();
  });

  it('回合错误、坏账号、未知引擎与长摘要截断', async () => {
    const failing = mockFixture();
    failing.script([{ kind: 'fail', code: 'AUTH_REQUIRED' }]);
    const failed = await executeAgent(payloadOf(failing, { prompt: '会失败' }), runOf(), depsFor(failing));
    expect(failed.status).toBe('fail');
    expect(failed.summary).toContain('模型请求失败');
    expect(failed.sessionId).toBeTruthy();
    expect(failed.accountId).toBe('first');

    const disabled = mockFixture();
    const onSession = vi.fn();
    const badAccount = await executeAgent(
      payloadOf(disabled, { account: 'disabled' }),
      runOf({ onSession }),
      depsFor(disabled),
    );
    expect(badAccount).toMatchObject({ status: 'fail' });
    expect(badAccount.summary).toContain('不可用');
    expect(badAccount.sessionId).toBeUndefined();
    expect(badAccount.accountId).toBeUndefined();
    expect(onSession).not.toHaveBeenCalled();

    const unknown = await executeAgent(
      payloadOf(disabled, { backend: 'brand-new-engine' }),
      runOf(),
      depsFor(disabled),
    );
    expect(unknown.status).toBe('fail');
    expect(unknown.summary).toContain('未注册');

    const long = mockFixture();
    const output = '长文本'.repeat(200);
    long.script([{ kind: 'text', text: output }, { kind: 'end' }]);
    const truncated = await executeAgent(payloadOf(long), runOf(), depsFor(long));
    expect(truncated).toMatchObject({ status: 'ok', output });
    expect(truncated.summary).toHaveLength(500);
  });

  it('AbortSignal：预取消直接抛原因且不打开会话；运行中取消/超时清除消息', async () => {
    const f = mockFixture();
    const report = vi.fn();
    const onSession = vi.fn();
    const preAborted = new AbortController();
    preAborted.abort(new Error('已取消'));
    await expect(executeAgent(
      payloadOf(f),
      runOf({ signal: preAborted.signal, onSession }),
      depsFor(f, { report }),
    )).rejects.toThrow('已取消');
    expect(f.lastRequest()).toBeNull();
    expect(onSession).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();

    const stringAborted = new AbortController();
    stringAborted.abort('手动取消');
    await expect(executeAgent(
      payloadOf(f),
      runOf({ signal: stringAborted.signal }),
      depsFor(f),
    )).rejects.toBe('手动取消');

    const running = mockFixture();
    running.script([{ kind: 'gate', id: 'hold' }, { kind: 'end' }]);
    const controller = new AbortController();
    let sessionId: string | undefined;
    const task = executeAgent(
      payloadOf(running),
      runOf({ signal: controller.signal, onSession: (id) => { sessionId = id; } }),
      depsFor(running),
    );
    await waitUntil(async () => {
      if (!sessionId) return false;
      const session = await running.registry.session(sessionId).catch(() => undefined);
      return !!session?.state().turn?.messageIds.includes('run1');
    });
    const session = await running.registry.session(sessionId!);
    controller.abort(new Error('定时任务执行超时'));
    await expect(task).rejects.toThrow('定时任务执行超时');
    await waitUntil(() => session.state().turn === null);
    expect(session.state().queue).toEqual([]);
  });

  it('报告合并：attention/fail/summary 覆盖并保留未覆盖字段', async () => {
    const base = {
      status: 'ok' as const, summary: '原摘要', output: '原输出', sessionId: 's1', accountId: 'a1',
    };
    expect(mergeAgentReport(base, undefined)).toBe(base);
    expect(mergeAgentReport(base, { status: 'attention', summary: '发现变化' })).toEqual({
      ...base, status: 'attention', summary: '发现变化',
    });
    expect(mergeAgentReport(base, { status: 'fail' })).toEqual({
      ...base, status: 'fail', summary: '原摘要',
    });

    const f = mockFixture();
    f.script([{ kind: 'text', text: '完成' }, { kind: 'end' }]);
    const report = vi.fn((id: string) => id === 'run1'
      ? { status: 'attention' as const, summary: '检测到配置变化' }
      : undefined);
    const result = await executeAgent(payloadOf(f), runOf(), depsFor(f, { report }));
    expect(result).toMatchObject({
      status: 'attention', summary: '检测到配置变化', output: '完成', accountId: 'first',
    });
    expect(result.sessionId).toBeTruthy();
    expect(report).toHaveBeenCalledWith('run1');
  });
});

/** 最小自定义驱动：只用第一层契约，用来验证默认强度解析和不认识的引擎类型。 */
function createProbeFixture(type: string, efforts: string[]) {
  const machine = 'local';
  const starts: DriverStart[] = [];
  const configures: DriverPatch[] = [];
  const inventory: DriverInventory = {
    tools: [{ id: 'Read', name: 'Read', category: 'read', source: 'builtin', visible: true }],
    mcp: [],
  };
  const adapter: EngineAdapter = {
    type, label: type, icon: 'probe', history: 'runtime',
    capabilities: [
      ...REQUIRED_CAPS.map((id) => ({ id, version: 1 })),
      ...(efforts.length ? [{ id: 'effort', version: 1 }] : []),
    ],
    async accounts() {
      const ref = (accountId: string) => ({ type, machine, accountId });
      return [
        { ref: ref('one'), label: 'one', state: 'ready' as const, isDefault: true },
        { ref: ref('off'), label: 'off', state: 'disabled' as const, isDefault: false },
      ];
    },
    async defaultAccount() { return 'one'; },
    async site() { return { home: tmpdir(), env: {}, mounts: [] }; },
    async guestInstall() { throw fault('UNSUPPORTED', '不安装'); },
    async migrate({ native }) { return { ...native, id: randomUUID() }; },
    async createDriver() {
      return {
        async probe() { return { available: true }; },
        async models() {
          return [{ id: 'm', label: 'M', efforts: [...efforts], isDefault: true }];
        },
        async quota() { return null; },
        async inventory() { return structuredClone(inventory); },
        async start(spec: DriverStart, emit: (event: DriverEvent) => void): Promise<DriverSession> {
          starts.push(structuredClone(spec));
          const native: NativeSessionRef = spec.native ?? { kind: 'probe', id: randomUUID() };
          let active: string | undefined;
          const finish = (outcome: 'ok' | 'error' | 'interrupted', text?: string) => {
            const turnId = active;
            active = undefined;
            if (!turnId) return;
            emit({ kind: 'turn.end', data: { outcome, ...(text !== undefined ? { text } : {}) } });
          };
          return {
            native,
            async prompt(turn) {
              active = turn.turnId;
              const input = turn.messages.flatMap((m) => m.content)
                .map((c) => c.type === 'text' ? c.text : '').join('').split('\n')[0] ?? '';
              emit({
                kind: 'turn.start', data: {
                  turnId: turn.turnId, messageIds: turn.messages.map((m) => m.messageId),
                  startedBy: 'message', startedAt: Date.now(), anchor: turn.turnId,
                },
              });
              emit({
                kind: 'message', data: {
                  type: 'assistant', message: {
                    role: 'assistant', content: [{ type: 'text', text: '回声:' + input }],
                  },
                },
              });
              finish('ok', '回声:' + input);
            },
            async interrupt() { finish('interrupted'); },
            async configure(patch) {
              configures.push(structuredClone(patch));
              const fields: Partial<Record<ConfigField, ConfigFieldResult>> = {};
              if (patch.model !== undefined) fields.model = { effective: 'now', actual: patch.model };
              if (patch.effort !== undefined) fields.effort = { effective: 'now', actual: patch.effort ?? undefined };
              return fields;
            },
            async reply() { return { ok: false, reason: 'stale' }; },
            async inventory() { return structuredClone(inventory); },
            async close() { active = undefined; },
          };
        },
        async release() {},
        async dispose() {},
      };
    },
  };
  const registry = createHostTestRegistry([adapter]);
  cleanups.push(() => registry.dispose());
  return { registry, starts, configures, type };
}

function probePayload(backend: string, extra: Partial<AgentPayload> = {}): AgentPayload {
  return {
    kind: 'agent', prompt: '探测', cwd: tmpdir(), backend, session: 'new',
    ...extra,
  };
}

describe('executeAgent：默认强度与未知引擎', () => {
  it('旧 claude 默认 low，其他旧后端默认 none，显式指定与注入覆盖优先', async () => {
    expect(legacyDefaultEffort('claude')).toBe('low');
    expect(legacyDefaultEffort('codex')).toBe('none');
    expect(legacyDefaultEffort('kirocli')).toBeUndefined();
    expect(legacyDefaultEffort('never-seen')).toBeUndefined();

    const claude = createProbeFixture('claude', ['low', 'high']);
    const claudeResult = await executeAgent(probePayload('claude'), runOf(), {
      registry: claude.registry, toolkitCommand: 'tool',
    });
    expect(claudeResult).toMatchObject({ status: 'ok', output: '回声:探测', accountId: 'one' });
    expect(claude.starts[0]).toMatchObject({ kind: 'automation', unattended: true, ephemeral: false });
    expect(claude.starts[0].effort).toBe('low');

    const codex = createProbeFixture('codex', ['none', 'high']);
    const codexResult = await executeAgent(probePayload('codex'), runOf(), {
      registry: codex.registry, toolkitCommand: 'tool',
    });
    expect(codexResult.status).toBe('ok');
    expect(codex.starts[0].effort).toBe('none');

    const explicit = createProbeFixture('claude', ['low', 'high']);
    const explicitResult = await executeAgent(probePayload('claude', { effort: 'high' }), runOf(), {
      registry: explicit.registry, toolkitCommand: 'tool',
    });
    expect(explicitResult.status).toBe('ok');
    expect(explicit.starts[0].effort).toBe('high');

    const injected = createProbeFixture('claude', ['none']);
    const injectedResult = await executeAgent(probePayload('claude'), runOf(), {
      registry: injected.registry, toolkitCommand: 'tool', defaultEffort: () => 'none',
    });
    expect(injectedResult.status).toBe('ok');
    expect(injected.starts[0].effort).toBe('none');
  });

  it('仓库从未见过的引擎类型与无强度能力引擎也能运行', async () => {
    const unseen = createProbeFixture('never-seen-engine', []);
    const result = await executeAgent(probePayload(unseen.type), runOf(), {
      registry: unseen.registry, toolkitCommand: 'tool',
    });
    expect(result).toMatchObject({ status: 'ok', output: '回声:探测', accountId: 'one' });
    expect(unseen.starts[0]).toMatchObject({ kind: 'automation', unattended: true, ephemeral: false });
    expect(unseen.starts[0].effort).toBeUndefined();
    expect((await unseen.registry.session(result.sessionId!)).sessionId).toBe(result.sessionId);

    const kiro = createProbeFixture('kirocli', []);
    const kiroResult = await executeAgent(probePayload(kiro.type), runOf(), {
      registry: kiro.registry, toolkitCommand: 'tool',
    });
    expect(kiroResult.status).toBe('ok');
    expect(kiro.starts[0].effort).toBeUndefined();
  });
});
