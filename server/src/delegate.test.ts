import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureHelloPlugin } from './hello/skill.js';
import {
  DELEGATE_BG_MARKER,
  type DelegateJobInfo,
  type DelegateNotification,
  formatDelegateNotification,
  parseDelegateNotification,
} from '@cosyee/shared';
import { BUILTIN_AGENTS, type DelegateAgent } from './delegate/agents.js';
import { resolveAgy } from './delegate/agy.js';
import { BackendError, type BackendResult, type BackendRunOptions, type DelegateBackend } from './delegate/backend.js';
import type { GitRunner } from './delegate/context.js';
import { type DelegateCtx, DelegateJobs, type DelegateJobsOptions, HELLO_MISMATCH_NOTE, helloMismatchNote, normFilePath } from './delegate/jobs.js';
import { WorkspaceLimiter } from './delegate/limiter.js';
import { CosyeeMcp, DELEGATE_TOOL_NAME, DELEGATE_TOOL_NAMES, DELEGATE_TOOLS, delegateTool } from './delegate/mcp.js';
import { AcpProgress } from './delegate/progress.js';
import type { DelegateIdRecord } from './delegate/record.js';
import type { DelegateCommit } from './delegate/store.js';

type Json = Record<string, any>;

const STEER_PREFIX =
  '(Your previous turn was interrupted to deliver this message from the coordinator. Take it into account and continue the task.)\n\n';
const DLG_RE = /^dlg_[0-9a-f]{24}$/;

const tick = () => new Promise((r) => setTimeout(r, 5));
const noGit: GitRunner = async () => {
  throw new Error('no git');
};

function makeFakeBackend(run?: (o: BackendRunOptions) => Promise<BackendResult>): DelegateBackend {
  return {
    id: 'fake',
    label: 'Fake',
    available: () => true,
    models: async () => ({ models: [], current: null, at: 0 }),
    run: run ?? (async () => ({ stopReason: 'end_turn', response: '搞定', sessionId: 'sess-1', toolCalls: 0 })),
  };
}

function makeCtx(over: Partial<DelegateCtx> = {}): DelegateCtx {
  return {
    cwd: '/work',
    backend: makeFakeBackend(),
    agents: { configDir: '', cwd: '', disabled: [] },
    ...over,
  };
}

describe('resolveAgy', () => {
  const tmps: string[] = [];
  const tmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-test-'));
    tmps.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const exe = process.platform === 'win32' ? 'agy.exe' : 'agy';

  it('COSYEE_AGY 优先', () => {
    expect(resolveAgy({ COSYEE_AGY: 'X:/my/agy', PATH: '' })).toBe('X:/my/agy');
  });
  it('什么都没有返回 null', () => {
    const home = tmp();
    const env = { PATH: '', LOCALAPPDATA: home, HOME: home, USERPROFILE: home };
    if (process.platform !== 'win32') return;
    expect(resolveAgy(env)).toBeNull();
  });
  it('PATH 里找得到', () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, exe), '');
    expect(resolveAgy({ PATH: d })).toBe(path.join(d, exe));
  });
  it('默认安装目录兜底（win）', () => {
    if (process.platform !== 'win32') return;
    const d = tmp();
    fs.mkdirSync(path.join(d, 'agy', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(d, 'agy', 'bin', exe), '');
    expect(resolveAgy({ PATH: '', LOCALAPPDATA: d })).toBe(path.join(d, 'agy', 'bin', exe));
  });
});

describe('CosyeeMcp', () => {
  const okResult: BackendResult = { stopReason: 'end_turn', response: '搞定', sessionId: 'sess-9999', toolCalls: 2, usage: { inputTokens: 10, outputTokens: 20 } };
  const mk = (
    run: any = vi.fn(async () => okResult),
    extra: Partial<DelegateJobsOptions> = {},
    agents: DelegateAgent[] = BUILTIN_AGENTS,
    ctxOver: Partial<DelegateCtx> = {},
  ) => {
    const jobs = new DelegateJobs({ run, git: noGit, limiter: new WorkspaceLimiter(), retryDelaysMs: [0, 0, 0], ...extra });
    const ctx = makeCtx(ctxOver);
    const mcp = new CosyeeMcp({ jobs, agents, ctx: () => ctx });
    return { mcp, run, jobs };
  };
  const call = (args: Json, id: number | string = 1, name = 'delegate') => ({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: {
      name,
      arguments:
        name === 'delegate'
          ? { run_in_background: false, ...(!('conversation_id' in args) && !('agent' in args) ? { agent: 'general-purpose' } : {}), ...args }
          : args,
    },
  });

  it('initialize / tools/list：5 个工具全部 readOnlyHint，delegate_agents 无 alwaysLoad，无后端品牌字样，不含自定义正文与描述', async () => {
    const custom: DelegateAgent[] = [
      ...BUILTIN_AGENTS,
      {
        name: 'secret-auditor',
        description: 'UNIQUE_CUSTOM_DESCRIPTION_TEXT',
        prompt: 'UNIQUE_CUSTOM_BODY_TEXT',
        source: 'projectSettings',
        omitClaudeMd: false,
        omitGitStatus: false,
      },
    ];
    const { mcp } = mk(undefined, {}, custom);
    expect((await mcp.handle({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).result).toEqual({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'cosyee', version: '1' },
    });
    const list = await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools: Json[] = list.result.tools;
    expect(tools.map((t) => t.name)).toEqual(['delegate', 'delegate_send', 'delegate_stop', 'delegate_result', 'delegate_agents']);
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint).toBe(true);
      expect(t.description).not.toMatch(/Antigravity|Gemini|\bagy\b/i);
    }
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get('delegate')!._meta?.['anthropic/alwaysLoad']).toBe(true);
    expect(byName.get('delegate_send')!._meta?.['anthropic/alwaysLoad']).toBe(true);
    expect(byName.get('delegate_stop')!._meta?.['anthropic/alwaysLoad']).toBe(true);
    expect(byName.get('delegate_result')!._meta?.['anthropic/alwaysLoad']).toBe(true);
    expect(byName.get('delegate_agents')!._meta).toBeUndefined();

    const props = byName.get('delegate')!.inputSchema.properties;
    expect(props).toHaveProperty('agent');
    expect(props).toHaveProperty('run_in_background');
    expect(props).toHaveProperty('no_auto_skills');
    expect(props.account_id.type).toBe('string');
    expect(byName.get('delegate_send')!.inputSchema.properties).not.toHaveProperty('account_id');
    expect(props).not.toHaveProperty('model');
    expect(props).not.toHaveProperty('effort');

    const serialized = JSON.stringify(tools);
    expect(serialized).not.toContain('UNIQUE_CUSTOM_DESCRIPTION_TEXT');
    expect(serialized).not.toContain('UNIQUE_CUSTOM_BODY_TEXT');
    expect(serialized).not.toMatch(/Antigravity|Gemini|\bagy\b/i);

    // agent 参数说明只列已启用的 research / verify / implement / ui-review
    expect(props.agent.description).toContain('- research:');
    expect(props.agent.description).toContain('- verify:');
    expect(props.agent.description).toContain('- implement:');
    expect(props.agent.description).toContain('- ui-review:');
    expect(props.agent.description).toContain('Other agents: see delegate_agents.');
    expect(props.agent.description).not.toContain('secret-auditor');
    expect(byName.get('delegate')!.inputSchema.required).toEqual(['description', 'prompt']);

    // 部分启用 / 全部关闭核心类型
    const onlyVerify = delegateTool(
      BUILTIN_AGENTS.filter((a) => !['research', 'implement', 'ui-review'].includes(a.name)),
    ).inputSchema.properties.agent.description;
    expect(onlyVerify).not.toContain('- research:');
    expect(onlyVerify).toContain('- verify:');
    expect(onlyVerify).not.toContain('- implement:');
    expect(onlyVerify).not.toContain('- ui-review:');
    const noneCore = delegateTool(
      BUILTIN_AGENTS.filter((a) => !['research', 'verify', 'implement', 'ui-review'].includes(a.name)),
    ).inputSchema.properties.agent.description;
    expect(noneCore).toBe(
      'Which agent runs it, by name. Required for a new task (no default); omit when continuing with conversation_id to keep its agent. See delegate_agents for the available agents.',
    );

    expect(DELEGATE_TOOLS).toHaveLength(5);
    expect(DELEGATE_TOOL_NAMES).toEqual([
      'mcp__cosyee__delegate',
      'mcp__cosyee__delegate_send',
      'mcp__cosyee__delegate_stop',
      'mcp__cosyee__delegate_result',
      'mcp__cosyee__delegate_agents',
    ]);
    expect(DELEGATE_TOOL_NAME).toBe('mcp__cosyee__delegate');
  });

  it('delegate_agents 列出智能体并支持 query 过滤', async () => {
    const { mcp } = mk();
    const all = await mcp.handle(call({}, 1, 'delegate_agents'));
    expect(all.result.isError).toBeUndefined();
    expect(all.result.content[0].text).toContain('- Explore:');
    expect(all.result.content[0].text).toContain('- Plan:');
    expect(all.result.content[0].text).toContain('- general-purpose:');

    const filtered = await mcp.handle(call({ query: 'architect' }, 2, 'delegate_agents'));
    expect(filtered.result.content[0].text).toContain('- Plan:');
    expect(filtered.result.content[0].text).not.toContain('- Explore:');
  });

  it('tools/call 成功：带 hand-back 框、缩进正文、conversation_id 与 usage 页脚', async () => {
    let t = 1000;
    const run = vi.fn(async (_o: BackendRunOptions) => {
      t = 1250;
      return okResult;
    });
    const { mcp } = mk(run, { now: () => t });
    const r = await mcp.handle(call({ description: 'd', prompt: 'do work' }, 7));
    expect(r.error).toBeUndefined();
    const out: string = r.result.content[0].text;
    expect(out).toContain('[Delegate hand-back]');
    expect(out).toContain('\n  搞定\n');
    expect(out).toMatch(/conversation_id: dlg_[0-9a-f]{24} \(use delegate_send to continue this conversation\)/);
    expect(out).toContain('<usage>total_tokens: 30\ntool_uses: 2\nduration_ms: 250</usage>');

    // 首条新会话带 systemPrompt 与 taskContext
    const callArg = run.mock.calls[0]![0];
    expect(callArg.systemPrompt).toContain('说明：');
    expect(callArg.prompt).toContain('<system-reminder>');
    expect(callArg.prompt.endsWith('\n\ndo work')).toBe(true);
  });

  it('新委派一上来就空结束算出错；用过工具的空报告输出占位行；max_tokens / refusal 照常返回并附说明', async () => {
    const a = mk(vi.fn(async () => ({ stopReason: 'end_turn', response: '', sessionId: 's1', toolCalls: 0 })));
    const resA0 = (await a.mcp.handle(call({ description: '', prompt: 'p' }))).result;
    expect(resA0.isError).toBe(true);
    expect(resA0.content[0].text).toContain('后端没有返回任何内容就结束了');

    const a2 = mk(vi.fn(async () => ({ stopReason: 'end_turn', response: '', sessionId: 's1', toolCalls: 2 })));
    const outA: string = (await a2.mcp.handle(call({ description: '', prompt: 'p' }))).result.content[0].text;
    expect(outA).toContain('  (Delegate completed but returned no output.)');
    expect(outA).not.toContain('total_tokens');

    const rf = mk(vi.fn(async () => ({ ...okResult, stopReason: 'refusal', response: 'I cannot help with that.' })));
    const resRf = (await rf.mcp.handle(call({ description: 'd', prompt: 'p' }))).result;
    expect(resRf.isError).toBeFalsy();
    expect(resRf.content[0].text).toContain('I cannot help with that.');
    expect(resRf.content[0].text).toContain('委派任务提前结束：refusal');

    const b = mk(vi.fn(async () => ({ ...okResult, stopReason: 'max_tokens' })));
    const outB: string = (await b.mcp.handle(call({ description: '', prompt: 'p' }))).result.content[0].text;
    expect(outB).toContain('委派任务提前结束：max_tokens');
    expect(outB).not.toMatch(/Antigravity|Gemini/i);
  });

  it('参数校验失败与未知智能体都是工具错误', async () => {
    const { mcp, run } = mk();
    const bad: Json[] = [
      { description: 'd' },
      { description: 'd', prompt: '  ' },
      { description: 5, prompt: 'p' },
      { description: 'd', prompt: 'p', agent: 123 },
      { description: 'd', prompt: 'p', agent: 'nonexistent-agent' },
      { description: 'd', prompt: 'p', conversation_id: 'short' },
      { description: 'd', prompt: 'p', run_in_background: 'yes' },
    ];
    for (const a of bad) {
      const r = await mcp.handle(call(a));
      expect(r.error).toBeUndefined();
      expect(r.result.isError).toBe(true);
    }
    const others: [string, Json][] = [
      ['delegate_send', { conversation_id: 'abcd-1234', message: ' ' }],
      ['delegate_send', { conversation_id: 'x', message: 'm' }],
      ['delegate_send', { conversation_id: 'abcd-1234', message: 'm', mode: 'now' }],
      ['delegate_stop', {}],
      ['delegate_result', {}],
      ['delegate_result', { result_id: '../../x' }],
      ['delegate_result', { result_id: `res_${'0'.repeat(32)}` }],
      ['delegate_result', { result_id: `res_${'0'.repeat(32)}`, offset: -1 }],
      ['delegate_agents', { query: 123 }],
      ['delegate_status', {}],
    ];
    for (const [name, a] of others) expect((await mcp.handle(call(a, 1, name))).result.isError).toBe(true);
    const r = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'other', arguments: {} } });
    expect(r.result.isError).toBe(true);
    expect(run).not.toHaveBeenCalled();
  });

  it('其它 stopReason / 抛错 -> isError，BackendError 带页脚', async () => {
    const a = mk(vi.fn(async () => ({ ...okResult, stopReason: 'error', response: '' })));
    const resA = (await a.mcp.handle(call({ description: 'd', prompt: 'p' }))).result;
    expect(resA.isError).toBe(true);
    expect(resA.content[0].text).toContain('委派任务异常结束（error）');
    expect(resA.content[0].text).not.toMatch(/Antigravity|Gemini/i);

    const b = mk(vi.fn(async () => { throw new Error('未登录'); }));
    expect((await b.mcp.handle(call({ description: 'd', prompt: 'p' }))).result.content[0].text).toContain('未登录');

    const c = mk(vi.fn(async () => { throw new BackendError('卡住了', 'sess-1111'); }));
    const resC = (await c.mcp.handle(call({ description: 'd', prompt: 'p' }))).result;
    expect(resC.isError).toBe(true);
    expect(resC.content[0].text).toContain('卡住了');
    expect(resC.content[0].text).toMatch(/conversation_id: dlg_[0-9a-f]{24}/);
  });

  it('defaults 按调用读取；实际模型报告成 cosyee_agent_params', async () => {
    const run = vi.fn(async (o: BackendRunOptions) => {
      o.onModel?.({ model: 'gemini-4-neon', effort: 'high' });
      o.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } });
      return okResult;
    });
    const evs: Json[] = [];
    let agy: any = { model: 'neon', effort: null };
    const jobs = new DelegateJobs({ run, git: noGit, onEvents: (e) => evs.push(...e) });
    const mcp = new CosyeeMcp({
      jobs,
      agents: BUILTIN_AGENTS,
      ctx: () => makeCtx({ defaults: agy }),
    });
    const args = { agent: 'general-purpose', description: 'd', prompt: 'p', run_in_background: false };
    await mcp.handle({ ...call(args), params: { name: 'delegate', arguments: args, _meta: { 'claudecode/toolUseId': 'toolu_1' } } });
    expect(run.mock.calls[0]![0]).toMatchObject({ defaults: { model: 'neon', effort: null } });
    // 实际路线：开始时按设置报一次，确定实际模型后再报一次（只给前端显示 / 落盘，与过程事件分开）
    const routes = evs.filter((e) => e.subtype === 'cosyee_delegate_route');
    const ctxBackend = makeCtx().backend.id;
    expect(routes).toEqual([
      { type: 'system', subtype: 'cosyee_delegate_route', tool_use_id: 'toolu_1', backend: ctxBackend, account_id: expect.any(String), model: 'neon' },
      { type: 'system', subtype: 'cosyee_delegate_route', tool_use_id: 'toolu_1', backend: ctxBackend, account_id: expect.any(String), model: 'gemini-4-neon', effort: 'high' },
    ]);
    const rest = evs.filter((e) => e.subtype !== 'cosyee_delegate_route' && e.subtype !== 'cosyee_delegate_prompt');
    expect(rest[0]).toEqual({ type: 'system', subtype: 'cosyee_agent_params', tool_use_id: 'toolu_1', model: 'gemini-4-neon', effort: 'high' });
    expect(rest[1].event.message.model).toBe('gemini-4-neon');
    agy = { model: null, effort: null };
    await mcp.handle(call({ description: 'd', prompt: 'p' }));
    expect(run.mock.calls[1]![0]).not.toHaveProperty('defaults');
  });

  it('换了账号再报一次路线（主会话账号只对 Claude 后端算初始账号）', async () => {
    const run = vi.fn(async (o: BackendRunOptions) => {
      o.onSession?.('sess-1', 'acc-b');
      return { ...okResult, accountId: 'acc-b' };
    });
    const evs: Json[] = [];
    const jobs = new DelegateJobs({ run, git: noGit, onEvents: (e) => evs.push(...e) });
    const mcp = new CosyeeMcp({ jobs, agents: BUILTIN_AGENTS, ctx: () => makeCtx({ account: { id: 'acc-a' } as any }) });
    const args = { agent: 'general-purpose', description: 'd', prompt: 'p', run_in_background: false };
    await mcp.handle({ ...call(args), params: { name: 'delegate', arguments: args, _meta: { 'claudecode/toolUseId': 'toolu_2' } } });
    const routes = evs.filter((e) => e.subtype === 'cosyee_delegate_route').map((e) => e.account_id);
    expect(routes).toEqual(['default', 'acc-b']);
  });

  it('notifications/cancelled 中止对应前台调用；abortAll 中止全部前台调用', async () => {
    let sig: AbortSignal | undefined;
    const run = vi.fn((o: BackendRunOptions) => new Promise<BackendResult>((_, rej) => {
      sig = o.signal;
      o.signal.addEventListener('abort', () => rej(new Error('已取消')));
    }));
    const { mcp } = mk(run as any);
    const pending = mcp.handle(call({ description: 'd', prompt: 'p' }, 5));
    await until(() => !!sig);
    expect(sig!.aborted).toBe(false);
    const ack = await mcp.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5 } });
    expect(ack).toEqual({ jsonrpc: '2.0', id: 0, result: {} });
    expect(sig!.aborted).toBe(true);
    expect((await pending).result.isError).toBe(true);

    sig = undefined;
    const p2 = mcp.handle(call({ description: 'd', prompt: 'p' }, 6));
    await until(() => !!sig);
    mcp.abortAll();
    expect(sig!.aborted).toBe(true);
    await p2;
  });
});

/** 可手动放行的假 run：支持延迟触发 onSession */
function fakeRun(opts: { autoSession?: boolean } = {}) {
  interface Call {
    o: BackendRunOptions;
    sessionId: string;
    emitSession(): void;
    chunk(t: string): void;
    finish(response: string, stopReason?: string, toolCalls?: number): void;
    fail(e: Error): void;
  }
  const calls: Call[] = [];
  let fresh = 0;
  const run = vi.fn(
    (o: BackendRunOptions) =>
      new Promise<BackendResult>((resolve, reject) => {
        const sessionId = o.sessionId ?? `backend-sess-${++fresh}`;
        const emitSession = () => o.onSession?.(sessionId);
        if (opts.autoSession !== false) emitSession();
        o.signal.addEventListener('abort', () => reject(new Error('已取消')));
        calls.push({
          o,
          sessionId,
          emitSession,
          chunk: (text) => o.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }),
          finish: (response, stopReason = 'end_turn', toolCalls = 0) => resolve({ stopReason, response, sessionId, toolCalls }),
          fail: reject,
        });
      }),
  );
  return { run, calls };
}

async function until(cond: () => boolean, ms = 2000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('until 超时');
    await new Promise((r) => setTimeout(r, 2));
  }
}

describe('DelegateJobs', () => {
  const ctx = makeCtx();
  const text = (r: Json): string => r.content[0].text;
  const sig = () => new AbortController().signal;
  const setup = (extra: Partial<DelegateJobsOptions> = {}, runOpts?: Parameters<typeof fakeRun>[0]) => {
    const f = fakeRun(runOpts);
    const evs: Json[] = [];
    const finished: DelegateNotification[] = [];
    const changes: DelegateJobInfo[][] = [];
    const jobs = new DelegateJobs({
      run: f.run,
      git: noGit,
      onEvents: (e) => evs.push(...e),
      onChange: (j) => changes.push(j),
      onFinish: (n) => finished.push(n),
      tailThrottleMs: 0,
      limiter: new WorkspaceLimiter(),
      ...extra,
    });
    const tool = (name: string, args: Json, toolUseId = 'toolu_1', signal = sig(), customCtx = ctx) =>
      jobs.callTool(name, args, customCtx, toolUseId, signal);
    const bg = (toolUseId = 'toolu_1', customCtx = ctx) =>
      tool('delegate', { agent: 'general-purpose', description: '写测试', prompt: 'do it' }, toolUseId, sig(), customCtx);
    return { ...f, evs, finished, changes, jobs, tool, bg };
  };

  it('后台立刻返回 dlg_ id（不等后端会话建立），启动文本匹配约定；同 cwd 并行附提示', async () => {
    const s = setup({}, { autoSession: false });
    const r = await s.bg('toolu_1');
    const out = text(r);
    const lines = out.split('\n');
    expect(lines[0]).toBe(DELEGATE_BG_MARKER);
    const id = s.jobs.list()[0]!.conversationId;
    expect(id).toMatch(DLG_RE);
    expect(lines[1]).toBe(`conversation_id: ${id} (internal ID - do not mention to user. Use delegate_send to continue this conversation.)`);
    expect(lines[2]).toContain('You know nothing about its results until that notification arrives');
    expect(out).not.toContain('already running in this same working directory');
    expect(r.isError).toBeUndefined();
    // 此时尚未 emitSession，但后台已返回
    expect(s.jobs.hasBackground()).toBe(true);

    // 同一 cwd 再起一个后台任务：附同目录并行提示
    const r2 = await s.bg('toolu_2');
    expect(text(r2)).toContain('Note: another write-capable delegate is already running in this same working directory');

    // 只读的 Explore：不附提示（自己只读，也不算别人的写冲突）
    const rx = await s.tool('delegate', { description: 'look', prompt: 'find', agent: 'Explore' }, 'toolu_x');
    expect(rx.isError).toBeUndefined();
    expect(text(rx)).not.toContain('already running in this same working directory');

    // 不同 cwd 起后台任务：不附同目录提示
    const r3 = await s.bg('toolu_3', makeCtx({ cwd: '/other' }));
    expect(text(r3)).not.toContain('already running in this same working directory');

    await until(() => s.calls.length === 4);
    s.calls[0]!.emitSession();
    s.calls[0]!.finish('全部完成', 'end_turn', 3);
    await until(() => s.finished.length === 1);
    expect(s.finished[0]).toMatchObject({
      conversationId: id,
      toolUseId: 'toolu_1',
      status: 'done',
      description: '写测试',
      resultId: expect.stringMatching(/^res_[0-9a-f]{32}$/),
    });
    expect(s.finished[0]!.result).toContain('[Delegate hand-back]');
    expect(s.finished[0]!.result).toContain('\n  全部完成\n');
    expect(s.finished[0]!.result).toContain(`conversation_id: ${id}`);
    expect(s.finished[0]!.result).toContain('tool_uses: 3');
  });

  it('cwd：新任务可指定目录，后端按它执行；续聊不允许改目录；本机目录不可用直接报错', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-cwd-'));
    const other = path.join(root, 'other');
    fs.mkdirSync(other, { recursive: true });
    try {
      const s = setup({}, { autoSession: true });
      const r = await s.tool('delegate', { agent: 'general-purpose', description: 'd', prompt: 'p', cwd: other }, 'toolu_cwd');
      expect(text(r).startsWith(DELEGATE_BG_MARKER)).toBe(true);
      await until(() => s.calls.length === 1);
      expect(s.calls[0]!.o.cwd).toBe(path.resolve(other));
      expect(s.calls[0]!.o.cwdExplicit).toBe(true);

      // 续聊带 cwd：明确拒绝
      const dlg = s.jobs.list()[0]!.conversationId;
      const bad = await s.tool('delegate', { conversation_id: dlg, description: 'd', prompt: 'p', cwd: other }, 'toolu_cwd2');
      expect(bad.isError).toBe(true);
      expect(text(bad)).toContain('cwd 只能用于新建委派');

      // 本机（非 remote）目录不存在：报错且不启动
      const missing = await s.tool(
        'delegate',
        { agent: 'general-purpose', description: 'd', prompt: 'p', cwd: path.join(root, 'nope') },
        'toolu_cwd3',
      );
      expect(missing.isError).toBe(true);
      expect(text(missing)).toContain('工作目录不可用');
      s.calls[0]!.finish('done');
      await until(() => s.finished.length === 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('后台会话建立失败：仍走完成通知（status error）', async () => {
    const s = setup({ run: vi.fn(async () => { throw new Error('未登录'); }) });
    const r = await s.bg();
    expect(r.isError).toBeUndefined();
    expect(text(r).startsWith(DELEGATE_BG_MARKER)).toBe(true);
    await until(() => s.finished.length === 1);
    expect(s.finished[0]).toMatchObject({ status: 'error' });
    expect(s.finished[0]!.result).toContain('未登录');
    expect(s.jobs.list()[0]).toMatchObject({ state: 'error', error: '未登录' });
  });

  it('id 映射落盘并可被新 DelegateJobs 实例加载续聊；续聊带最新 systemPrompt、不带 taskContext', async () => {
    const idStore = new Map<string, DelegateIdRecord>();
    const ids = {
      saveId: async (id: string, rec: DelegateIdRecord) => void idStore.set(id, { ...rec }),
      readId: async (id: string) => idStore.get(id) ?? null,
    };
    const s1 = setup({ ids });
    await s1.bg();
    const dlgId = s1.jobs.list()[0]!.conversationId;
    await until(() => s1.calls.length === 1);
    expect(s1.calls[0]!.o.sessionId).toBeUndefined();
    expect(s1.calls[0]!.o.systemPrompt).toBeDefined();
    expect(s1.calls[0]!.o.prompt).toContain('<system-reminder>');
    s1.calls[0]!.finish('done 1');
    await until(() => s1.finished.length === 1);
    expect(idStore.get(dlgId)?.sessionId).toBe('backend-sess-1');

    // 模拟重启：新的 DelegateJobs 实例凭借落盘的 ids 续聊
    const s2 = setup({ ids });
    const r = await s2.tool('delegate_send', { conversation_id: dlgId, message: 'follow up' }, 'toolu_9');
    expect(r.isError).toBeUndefined();
    await until(() => s2.calls.length === 1);
    expect(s2.calls[0]!.o.sessionId).toBe('backend-sess-1');
    expect(s2.calls[0]!.o.systemPrompt).toBeDefined();
    expect(s2.calls[0]!.o.prompt).toBe('follow up');
    s2.calls[0]!.finish('done 2');
    await until(() => s2.finished.length === 1);
    expect(s2.finished[0]!.conversationId).toBe(dlgId);
  });

  it('skills：参数与智能体定义合并去重，只附在新会话首条消息后面；续聊不重复', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-skills-'));
    try {
      const write = (p: string, text: string) => {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, text, 'utf8');
      };
      write(path.join(root, 'plugin', 'skills', 'video', 'SKILL.md'), '---\ndescription: d\n---\nVIDEO_BODY');
      write(path.join(root, 'config', 'skills', 'mine', 'SKILL.md'), 'OLD_CONFIG');
      write(path.join(root, '.agents', 'skills', 'mine', 'SKILL.md'), '---\ndescription: d\n---\nMINE_BODY');
      write(path.join(root, 'config', 'agents', 'skilled.md'), '---\ndescription: d\nskills: mine\n---\nbody');
      const skillCtx = makeCtx({ cwd: root, agents: { configDir: path.join(root, 'config'), cwd: root, disabled: [] } });
      const s = setup({ pluginDir: () => path.join(root, 'plugin') });
      const r = await s.tool(
        'delegate',
        { description: 'd', prompt: 'TASK_TEXT', agent: 'skilled', skills: ['cosyee:video', 'mine'] },
        'toolu_1',
        sig(),
        skillCtx,
      );
      expect(r.isError).toBeUndefined();
      await until(() => s.calls.length === 1);
      const first = s.calls[0]!.o;
      expect(first.prompt).toContain('TASK_TEXT\n\n<skill-content>');
      expect(first.prompt.indexOf('<system-reminder>')).toBeLessThan(first.prompt.indexOf('TASK_TEXT'));
      expect(first.prompt).toContain(`Base directory for this skill: ${path.join(root, 'plugin', 'skills', 'video').replace(/\\/g, '/')}`);
      expect(first.prompt.match(/VIDEO_BODY/g)).toHaveLength(1);
      expect(first.prompt.match(/MINE_BODY/g)).toHaveLength(1);
      expect(first.prompt).not.toContain('OLD_CONFIG');
      expect(first.systemPrompt).not.toMatch(/VIDEO_BODY|MINE_BODY/);

      const id = s.jobs.list()[0]!.conversationId;
      await s.tool('delegate_send', { conversation_id: id, message: 'more', mode: 'queue' }, 'toolu_2', sig(), skillCtx);
      s.calls[0]!.finish('done 1');
      await until(() => s.calls.length === 2);
      expect(s.calls[1]!.o.prompt).toBe('more');
      s.calls[1]!.finish('done 2');
      await until(() => s.finished.length === 1);

      await s.tool('delegate', { description: 'd', prompt: 'again', conversation_id: id, skills: ['cosyee:video'] }, 'toolu_3', sig(), skillCtx);
      await until(() => s.calls.length === 3);
      expect(s.calls[2]!.o.prompt).toBe('again');
      s.calls[2]!.finish('done 3');
      await until(() => s.finished.length === 2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('skills：托管新派拒绝和授权异常不暴露技能是否存在，仅授权后缺失报 Unknown', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-delegate-skills-'));
    const dir = path.join(root, '.agents', 'skills', 'private-test');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), 'SECRET');
    const context = makeCtx({ cwd: root, agents: { configDir: root, cwd: root, disabled: [] } });
    let mode: 'deny' | 'throw' | 'allow' = 'deny';
    const s = setup({ authorizeSkill: () => {
      if (mode === 'throw') throw new Error('SECRET_AUTH');
      return mode === 'allow' ? 'v1' : undefined;
    } });
    const run = (name: string) => s.tool('delegate', { agent: 'research', description: 'd', prompt: 'go', skills: [name], no_auto_skills: true }, 'toolu_1', sig(), context);
    for (mode of ['deny', 'throw'] as const) {
      for (const name of ['ghost', 'private-test']) {
        const denied = await run(name);
        expect(denied.isError).toBe(true);
        expect(text(denied)).toBe('委派技能不可用，未启动委派。');
        expect(text(denied)).not.toMatch(/private-test|ghost|Unknown|SECRET/);
      }
    }
    mode = 'allow';
    expect(text(await run('ghost'))).toContain('Unknown skill(s): ghost.');
    expect(s.jobs.list()).toEqual([]);
    expect(s.calls).toHaveLength(0);
  });

  it.each(['拒绝', '缺失', '缺 MCP', '缺上下文', '授权异常', '版本变化', '权限撤销', '复核异常', '成功', '已有会话'])('skills：重启恢复 %s', async mode => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-delegate-skills-'));
    const dir = path.join(root, '.agents', 'skills', 'private-test');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), mode === '缺 MCP' ? 'mcp__SECRET__call' : 'CURRENT_BODY');
    const context = makeCtx({ cwd: root, agents: { configDir: root, cwd: root, disabled: [] }, account: { id: 'a', dir: root } });
    let checks = 0;
    let persistedError: string | undefined;
    let notifiedError: string | undefined;
    const s = setup({
      authorizeSkill: () => {
        checks++;
        if (mode === '授权异常' || (mode === '复核异常' && checks > 1)) throw new Error('SECRET');
        if (mode === '拒绝' || (mode === '权限撤销' && checks > 1)) return undefined;
        return mode === '版本变化' && checks > 1 ? 'v2' : 'v1';
      },
      ids: { saveId: async () => {}, readId: async () => mode === '已有会话' ? { backend: 'fake', sessionId: 'existing', agent: 'research', cwd: root, createdAt: Date.now() } : null },
      persist: {
        save: async data => {
          persistedError = data.jobs[0]?.error;
          notifiedError = data.pendingNotifications[0]?.error;
        },
        load: () => ({ jobs: [{
          conversationId: 'dlg_' + 'b'.repeat(24), toolUseId: 'restart', agent: 'research', cwd: root,
          state: 'running', background: true, description: 'test', prompt: 'go', startedAt: Date.now(),
          skills: mode === '缺失' ? ['private-test', 'ghost'] : ['private-test', '/private-test'],
        }], pendingNotifications: [] }),
      },
      resolveResumeCtx: () => mode === '缺上下文' ? null : context,
    });
    await until(() => !!s.calls.length || s.jobs.list()[0]?.state === 'error');
    if (mode === '成功' || mode === '已有会话') {
      expect(s.calls).toHaveLength(1);
      const call = s.calls[0]!;
      if (mode === '成功') {
        expect(call.o.prompt.match(/CURRENT_BODY/g)).toHaveLength(1);
        expect(checks).toBe(2);
      } else {
        expect(call.o.sessionId).toBe('existing');
        expect(call.o.prompt).not.toContain('CURRENT_BODY');
        expect(checks).toBe(0);
      }
      call.finish('ok');
      await until(() => s.finished.length === 1);
    } else {
      expect(s.calls).toHaveLength(0);
      const error = s.jobs.list()[0]!.error;
      expect(error).toContain('技能');
      expect(error).not.toMatch(/SECRET|private-test|ghost|CURRENT_BODY/);
      if (checks < 2 || mode === '缺失') {
        expect(persistedError).toBe(error);
        expect(notifiedError).toBe(error);
      }
    }
  });

  it('skills：未知名字、缺 MCP server、类型不对都直接报错，不启动委派', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-skills-'));
    try {
      const legacy = path.join(root, 'skills', 'needs-mcp', 'SKILL.md');
      fs.mkdirSync(path.dirname(legacy), { recursive: true });
      fs.writeFileSync(legacy, 'OLD_CONFIG');
      const skill = path.join(root, '.agents', 'skills', 'needs-mcp', 'SKILL.md');
      fs.mkdirSync(path.dirname(skill), { recursive: true });
      fs.writeFileSync(skill, 'call mcp__tracker__create', 'utf8');
      const skillCtx = makeCtx({
        cwd: root,
        agents: { configDir: root, cwd: root, disabled: [] },
        account: { id: 'a', dir: root },
        backend: { ...makeFakeBackend(), id: 'codebuddy' },
      });
      const s = setup();
      const run = (skills: unknown, ctx = skillCtx) => s.tool('delegate', { agent: 'general-purpose', description: 'd', prompt: 'p', skills }, 'toolu_1', sig(), ctx);

      const unknown = await run(['needs-mcp', 'ghost', 'phantom']);
      expect(unknown.isError).toBe(true);
      expect(text(unknown)).toContain('Unknown skill(s): ghost, phantom.');
      const missing = await run(['needs-mcp']);
      expect(missing.isError).toBe(true);
      expect(text(missing)).toContain('needs-mcp need MCP server(s) the delegate does not have: tracker.');
      for (const r of [unknown, missing]) expect(text(r)).not.toMatch(/Cosyee/i);
      expect((await run('needs-mcp')).isError).toBe(true);
      expect(s.jobs.list()).toEqual([]);
      expect(s.calls).toHaveLength(0);

      fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { tracker: { command: 'tracker-mcp' } } }));
      // 后端不接收 MCP（如 agy）时仍算缺
      const agyCtx = { ...skillCtx, backend: { ...makeFakeBackend(), id: 'agy' } };
      expect(text(await run(['needs-mcp'], agyCtx))).toContain('does not have: tracker.');
      expect((await run(['needs-mcp'])).isError).toBeUndefined();
      await until(() => s.calls.length === 1);
      expect(s.calls[0]!.o.prompt).not.toContain('OLD_CONFIG');
      expect(s.calls[0]!.o.mcpServers).toEqual([{ name: 'tracker', type: 'stdio', command: 'tracker-mcp', args: [], env: {} }]);
      s.calls[0]!.finish('ok');
      await until(() => s.finished.length === 1);

      const schema = delegateTool(BUILTIN_AGENTS).inputSchema.properties.skills;
      expect(schema).toMatchObject({ type: 'array', items: { type: 'string' } });
      expect(schema.description).not.toMatch(/Cosyee/i);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('research / verify / implement 在存在 docs/hello/index.md 时自动追加 cosyee:hello（支持 git 仓库子目录、去重、开关关闭时不追加，其他智能体不追加）', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-hello-'));
    try {
      const pluginDir = path.join(root, 'plugin');
      ensureHelloPlugin({ pluginDir, assetsRoot: null });
      const repoEmpty = path.join(root, 'empty-ws');
      const repoWithHello = path.join(root, 'hello-ws');
      const subDir = path.join(repoWithHello, 'packages', 'sub');
      fs.mkdirSync(repoEmpty, { recursive: true });
      fs.mkdirSync(subDir, { recursive: true });
      spawnSync('git', ['init'], { cwd: repoWithHello, windowsHide: true });

      const mkCtx = (cwd: string) => makeCtx({ cwd, agents: { configDir: path.join(root, 'cfg'), cwd, disabled: [] } });

      // 1) 无 docs/hello/index.md：research 不追加 cosyee:hello
      const s = setup({ pluginDir: () => pluginDir });
      const rEmpty = await s.tool('delegate', { agent: 'research', description: 'd', prompt: 'FIND_EMPTY' }, 'toolu_e1', sig(), mkCtx(repoEmpty));
      expect(rEmpty.isError).toBeUndefined();
      await until(() => s.calls.length === 1);
      expect(s.calls[0]!.o.prompt).not.toContain('Skill: cosyee:hello');
      s.calls[0]!.finish('done');
      await until(() => s.finished.length === 1);

      // 2) 有 docs/hello/index.md（哪怕 cwd 在 git 仓库子目录）：research 自动追加并展开 !`... root`
      fs.mkdirSync(path.join(repoWithHello, 'docs', 'hello'), { recursive: true });
      fs.writeFileSync(path.join(repoWithHello, 'docs', 'hello', 'index.md'), '- billing：账单与用量汇总\n', 'utf8');
      const rSub = await s.tool('delegate', { agent: 'research', description: 'd', prompt: 'FIND_SUB' }, 'toolu_h1', sig(), mkCtx(subDir));
      expect(rSub.isError).toBeUndefined();
      await until(() => s.calls.length === 2);
      expect(s.calls[1]!.o.prompt).toContain('Skill: cosyee:hello');
      expect(s.calls[1]!.o.prompt).toContain('- billing：账单与用量汇总');
      expect(s.calls[1]!.o.prompt).not.toContain('!`');
      s.calls[1]!.finish('done');
      await until(() => s.finished.length === 2);

      // 3) 显式传入 cosyee:hello 时去重，只注入一次
      const rDup = await s.tool(
        'delegate',
        { agent: 'research', description: 'd', prompt: 'FIND_DUP', skills: ['cosyee:hello'] },
        'toolu_h2',
        sig(),
        mkCtx(repoWithHello),
      );
      expect(rDup.isError).toBeUndefined();
      await until(() => s.calls.length === 3);
      expect(s.calls[2]!.o.prompt.match(/Skill: cosyee:hello/g)).toHaveLength(1);
      s.calls[2]!.finish('done');
      await until(() => s.finished.length === 3);

      // 4) verify / implement 同样自动追加；ui-review 等其他智能体不追加
      const cases: [string, boolean][] = [
        ['verify', true],
        ['implement', true],
        ['ui-review', false],
      ];
      for (const [agent, expected] of cases) {
        const n = s.calls.length;
        const r = await s.tool('delegate', { agent, description: 'd', prompt: `DO_${agent}` }, `toolu_${agent}`, sig(), mkCtx(repoWithHello));
        expect(r.isError).toBeUndefined();
        await until(() => s.calls.length === n + 1);
        if (expected) expect(s.calls[n]!.o.prompt).toContain('Skill: cosyee:hello');
        else expect(s.calls[n]!.o.prompt).not.toContain('Skill: cosyee:hello');
        s.calls[n]!.finish('done');
        await until(() => s.finished.length === n + 1);
      }

      // 5) no_auto_skills：不自动追加，显式传入的照常带上；非布尔值报参数错误
      const nNo = s.calls.length;
      const rNo = await s.tool('delegate', { agent: 'research', description: 'd', prompt: 'FIND_NO_AUTO', no_auto_skills: true }, 'toolu_noauto', sig(), mkCtx(repoWithHello));
      expect(rNo.isError).toBeUndefined();
      await until(() => s.calls.length === nNo + 1);
      expect(s.calls[nNo]!.o.prompt).not.toContain('Skill: cosyee:hello');
      s.calls[nNo]!.finish('done');
      await until(() => s.finished.length === nNo + 1);
      const rNoExplicit = await s.tool(
        'delegate',
        { agent: 'research', description: 'd', prompt: 'FIND_NO_AUTO_EXPLICIT', no_auto_skills: true, skills: ['cosyee:hello'] },
        'toolu_noauto2',
        sig(),
        mkCtx(repoWithHello),
      );
      expect(rNoExplicit.isError).toBeUndefined();
      await until(() => s.calls.length === nNo + 2);
      expect(s.calls[nNo + 1]!.o.prompt).toContain('Skill: cosyee:hello');
      s.calls[nNo + 1]!.finish('done');
      await until(() => s.finished.length === nNo + 2);
      const rBad = await s.tool('delegate', { agent: 'research', description: 'd', prompt: 'p', no_auto_skills: 'yes' }, 'toolu_noauto3', sig(), mkCtx(repoWithHello));
      expect(rBad.isError).toBe(true);

      // 6) 设置里关闭 hello skill 时不追加
      const sOff = setup({ pluginDir: () => pluginDir, isSkillEnabled: (name) => name !== 'cosyee:hello' });
      const rOff = await sOff.tool('delegate', { agent: 'research', description: 'd', prompt: 'FIND_OFF' }, 'toolu_off1', sig(), mkCtx(repoWithHello));
      expect(rOff.isError).toBeUndefined();
      await until(() => sOff.calls.length === 1);
      expect(sOff.calls[0]!.o.prompt).not.toContain('Skill: cosyee:hello');
      sOff.calls[0]!.finish('done');
      await until(() => sOff.finished.length === 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('旧格式 UUID/字母数字 conversation_id 视作 legacy sessionId 续聊', async () => {
    const s = setup();
    const legacyId = '11111111-2222-4333-8444-555555555555';
    const r = await s.tool('delegate_send', { conversation_id: legacyId, message: '继续旧的' }, 'toolu_7');
    expect(r.isError).toBeUndefined();
    await until(() => s.calls.length === 1);
    expect(s.calls[0]!.o.sessionId).toBe(legacyId);
    expect(s.calls[0]!.o.systemPrompt).toBeDefined();
    expect(s.calls[0]!.o.prompt).toBe('继续旧的');
    s.calls[0]!.finish('好了');
    await until(() => s.finished.length === 1);
    expect(s.finished[0]!.conversationId).toBe(legacyId);
  });

  it('steer 与 queue：steer 打断并带前缀，queue 顺序执行并拼入结果', async () => {
    const s = setup();
    await s.bg();
    const dlgId = s.jobs.list()[0]!.conversationId;
    await until(() => s.calls.length === 1);

    const r1 = await s.tool('delegate_send', { conversation_id: dlgId, message: '换方向' }, 'toolu_2');
    expect(text(r1)).toContain('interrupted');
    await until(() => s.calls.length === 2);
    expect(s.calls[1]!.o.prompt).toBe(STEER_PREFIX + '换方向');
    expect(s.calls[1]!.o.sessionId).toBe('backend-sess-1');
    expect(s.calls[1]!.o.systemPrompt).toBeDefined();

    const r2 = await s.tool('delegate_send', { conversation_id: dlgId, message: '再做一步', mode: 'queue' }, 'toolu_3');
    expect(text(r2)).toContain('Queued');
    s.calls[1]!.finish('第一步');
    await until(() => s.calls.length === 3);
    expect(s.calls[2]!.o.prompt).toBe('再做一步');
    s.calls[2]!.finish('第二步');
    await until(() => s.finished.length === 1);
    expect(s.finished[0]!.result).toContain('  第一步\n  \n  ---\n  \n  第二步');
  });

  const userEvs = (evs: Json[]) => evs.filter((e) => e.type === 'user' && e.parent_tool_use_id && e.message?.content?.[0]?.type === 'text');
  const userTexts = (evs: Json[]) => userEvs(evs).map((e) => ({ t: e.message.content[0].text, steer: e.steer }));

  it('追加消息下发时发 user 事件：首条不发，steer 原文先于第二次 run，queue 入队不发、开跑才发', async () => {
    const s = setup();
    await s.bg();
    const dlgId = s.jobs.list()[0]!.conversationId;
    await until(() => s.calls.length === 1);
    expect(userEvs(s.evs)).toHaveLength(0);

    await s.tool('delegate_send', { conversation_id: dlgId, message: '换方向' }, 'toolu_2');
    await until(() => s.calls.length === 2);
    expect(userTexts(s.evs)).toEqual([{ t: '换方向', steer: true }]);
    expect(userEvs(s.evs)[0].parent_tool_use_id).toBe('toolu_1');
    expect(JSON.stringify(userEvs(s.evs)[0])).not.toContain(STEER_PREFIX);

    await s.tool('delegate_send', { conversation_id: dlgId, message: '再做一步', mode: 'queue' }, 'toolu_3');
    expect(userTexts(s.evs)).toHaveLength(1);
    s.calls[1]!.finish('第一步');
    await until(() => s.calls.length === 3);
    expect(userTexts(s.evs)).toEqual([
      { t: '换方向', steer: true },
      { t: '再做一步', steer: false },
    ]);
    s.calls[2]!.finish('第二步');
    await until(() => s.finished.length === 1);
  });

  it('相邻两条 steer 合并成一次后端调用，但各发一个 user 事件', async () => {
    const s = setup({ steerWaitMs: 5000 });
    await s.bg();
    const dlgId = s.jobs.list()[0]!.conversationId;
    await until(() => s.calls.length === 1);
    s.calls[0]!.o.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'tc1', kind: 'execute', status: 'in_progress' });
    await s.tool('delegate_send', { conversation_id: dlgId, message: '指令A' });
    await s.tool('delegate_send', { conversation_id: dlgId, message: '指令B' });
    await tick();
    expect(userEvs(s.evs)).toHaveLength(0);
    s.calls[0]!.o.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'completed' });
    await until(() => s.calls.length === 2);
    expect(s.calls[1]!.o.prompt).toBe(STEER_PREFIX + '指令A\n\n指令B');
    expect(userTexts(s.evs)).toEqual([
      { t: '指令A', steer: true },
      { t: '指令B', steer: true },
    ]);
    s.calls[1]!.finish('ok');
    await until(() => s.finished.length === 1);
  });

  it('已结束续接发 user 事件（非 steer）；job 已被回收时沿用原 toolUseId', async () => {
    const idStore = new Map<string, DelegateIdRecord>();
    const ids = {
      saveId: async (id: string, rec: DelegateIdRecord) => void idStore.set(id, { ...rec }),
      readId: async (id: string) => idStore.get(id) ?? null,
    };
    const s1 = setup({ ids });
    await s1.bg('toolu_orig');
    const id = s1.jobs.list()[0]!.conversationId;
    await until(() => s1.calls.length === 1);
    s1.calls[0]!.finish('ok');
    await until(() => s1.finished.length === 1);
    expect(idStore.get(id)!.toolUseId).toBe('toolu_orig');

    // 内存里的 job 仍在：续接
    await s1.tool('delegate_send', { conversation_id: id, message: '继续1' }, 'toolu_s1');
    await until(() => s1.calls.length === 2);
    expect(userTexts(s1.evs)).toEqual([{ t: '继续1', steer: false }]);
    expect(userEvs(s1.evs)[0].parent_tool_use_id).toBe('toolu_orig');
    s1.calls[1]!.finish('ok2');
    await until(() => s1.finished.length === 2);

    // 新实例（job 不在内存）：仍用原 toolUseId
    const s2 = setup({ ids });
    await s2.tool('delegate_send', { conversation_id: id, message: '继续2' }, 'toolu_s2');
    await until(() => s2.calls.length === 1);
    expect(s2.calls[0]!.o.prompt).toBe('继续2');
    expect(userTexts(s2.evs)).toEqual([{ t: '继续2', steer: false }]);
    expect(userEvs(s2.evs)[0].parent_tool_use_id).toBe('toolu_orig');
    s2.calls[0]!.finish('ok3');
    await until(() => s2.finished.length === 1);
  });

  it('同一工作区名额满了就排队（不计时、可停止），空出名额自动开始', async () => {
    const s = setup({ limiter: new WorkspaceLimiter(1) });
    await s.bg('toolu_1');
    await until(() => s.calls.length === 1);
    await s.bg('toolu_2');
    await s.bg('toolu_3');
    await tick();
    expect(s.calls.length).toBe(1);
    const [, j2, j3] = s.jobs.list();
    expect(j2!.state).toBe('running');
    expect(j2!.tail).toContain('排队中');
    // 停掉排队中的第三个：不会再跑
    expect(s.jobs.stopByToolUse('toolu_3')).toBe(true);
    s.calls[0]!.finish('一');
    await until(() => s.calls.length === 2);
    expect(s.calls[1]!.o.prompt).toContain('do it');
    s.calls[1]!.finish('二');
    await until(() => s.finished.filter((n) => n.status === 'done').length === 2);
    await tick();
    expect(s.calls.length).toBe(2);
    expect(s.jobs.list().find((j) => j.conversationId === j3!.conversationId)!.state).toBe('stopped');
  });

  describe('新委派指定 account_id', () => {
    function fixture() {
      const f = fakeRun();
      const offline = new Set(['offline']);
      const exhausted = new Set(['blocked']);
      const backend: DelegateBackend = {
        ...makeFakeBackend(f.run), id: 'codex',
        accountAvailability: id => offline.has(id) ? { ok: false, reason: '未登录' } : { ok: true },
      };
      const fallbackRoute = vi.fn(() => null);
      const migrate = vi.fn(async () => ({ ok: true as const, sessionId: 'migrated' }));
      const limiter = new WorkspaceLimiter(1);
      const jobs = new DelegateJobs({ git: noGit, limiter, migrate, tailThrottleMs: 0 });
      const context = makeCtx({
        backend, fallbackRoute, maxRuns: () => 1,
        routeDeps: {
          backendFor: () => backend,
          accountsForGroup: () => ['first', 'second', 'offline', 'blocked', 'incompatible'],
          quota: ref => exhausted.has(ref.accountId) ? { pool: '*', resetsAt: null, reason: '额度已用完' } : null,
          cachedModels: (_, id) => id === 'incompatible'
            ? { models: [{ value: 'other', displayName: 'other', efforts: [] }], current: null, at: 0 } : null,
        },
        route: () => ({
          backend, accountId: 'first', group: 'codex',
          route: { backend: 'codex', group: 'codex', model: 'test-model', effort: null },
          defaults: { model: 'test-model', effort: null },
        }),
      });
      const tool = (name: string, args: Json, key = 'test') => jobs.callTool(name, args, context, key, sig());
      const start = (key: string, account_id: unknown = 'second') =>
        tool('delegate', { agent: 'research', prompt: 'test', account_id }, key);
      return { ...f, jobs, context, tool, start, offline, exhausted, fallbackRoute, migrate };
    }

    it('只等指定账号，允许取消，列表反映过滤、额度和实际占用', async () => {
      const s = fixture();
      await s.start('one');
      await until(() => s.calls.length === 1);
      expect(s.calls[0]!.o.routeAccountId).toBe('second');
      const list = text(await s.tool('delegate_agents', { query: 'research' }));
      expect(list).toContain('account_id="second"（剩余额度未知，并发 1/1）');
      expect(list).toContain('account_id="first"（剩余额度未知，并发 0/1）');
      expect(list).toContain('不可选，额度已用完');
      expect(list).not.toMatch(/offline|incompatible|- implement:/);
      await s.start('two');
      await s.start('cancel');
      await until(() => s.jobs.list().filter(j => j.tail.includes('排队中')).length === 2);
      expect(s.calls).toHaveLength(1);
      expect(s.jobs.stopByToolUse('cancel')).toBe(true);
      s.calls[0]!.finish('one');
      await until(() => s.calls.length === 2);
      expect(s.calls[1]!.o.routeAccountId).toBe('second');
      s.calls[1]!.finish('two');
      await until(() => s.jobs.list().every(j => j.state === 'done' || j.state === 'stopped'));
      expect(s.calls).toHaveLength(2);
    });

    it('参数、路线、登录、模型、额度或调用类型不符时不创建任务', async () => {
      const s = fixture();
      for (const [id, reason] of [[123, '非空字符串'], [' ', '非空字符串'], ['missing', '路线'], ['offline', '未登录'],
        ['incompatible', '不支持模型'], ['blocked', '额度已用完']] as const) {
        const r = await s.start('bad', id);
        expect(r.isError).toBe(true);
        expect(text(r)).toContain(reason);
      }
      const resume = await s.tool('delegate', { conversation_id: 'dlg_' + 'a'.repeat(24), account_id: 'second', prompt: 'go' });
      expect(text(resume)).toContain('不能用于续聊');
      s.context.route = () => ({ backend: { ...s.context.backend, id: 'remote' }, accountId: 'peer', defaults: { model: null, effort: null } });
      expect(text(await s.start('remote'))).toContain('远端');
      expect(s.jobs.list()).toHaveLength(0);
    });

    it('等待期间耗尽额度时拒绝启动，不用其他空闲账号', async () => {
      const s = fixture();
      await s.start('one');
      await until(() => s.calls.length === 1);
      await s.start('two');
      await until(() => s.jobs.list().some(j => j.tail.includes('排队中')));
      s.exhausted.add('second');
      s.calls[0]!.finish('ok');
      await until(() => s.jobs.list().some(j => j.state === 'error'));
      expect(s.jobs.list().find(j => j.toolUseId === 'two')?.error).toContain('额度已用完');
      expect(s.calls).toHaveLength(1);
    });

    it('服务重启后重新派发仍只使用指定账号', async () => {
      const { context } = fixture();
      const s = setup({
        persist: {
          save: async () => {},
          load: () => ({
            jobs: [{
              conversationId: 'dlg_' + 'b'.repeat(24), toolUseId: 'restart', agent: 'research',
              state: 'running', background: true, description: 'test', prompt: 'go', startedAt: Date.now(),
              route: context.route!('research')!.route, requestedAccountId: 'second',
            }],
            pendingNotifications: [],
          }),
        },
        resolveResumeCtx: async () => context,
      });
      await until(() => s.calls.length === 1);
      expect(s.calls[0]!.o.routeAccountId).toBe('second');
      s.calls[0]!.finish('ok');
      await until(() => s.finished.length === 1);
    });

    it('认证失败不换号也不走备选路线，之后 delegate_send 仍可正常迁移', async () => {
      const s = fixture();
      await s.start('one');
      await until(() => s.calls.length === 1);
      s.calls[0]!.fail(new BackendError('401 unauthorized', s.calls[0]!.sessionId, 'second'));
      await until(() => s.jobs.list()[0]?.state === 'error');
      expect(s.calls).toHaveLength(1);
      expect(s.migrate).not.toHaveBeenCalled();
      expect(s.fallbackRoute).not.toHaveBeenCalled();
      s.offline.add('second');
      await s.tool('delegate_send', { conversation_id: s.jobs.list()[0]!.conversationId, message: 'continue' });
      await until(() => s.calls.length === 2);
      expect(s.calls[1]!.o.accountId).toBe('first');
      expect(s.calls[1]!.o.sessionId).toBe('migrated');
      s.calls[1]!.finish('ok');
      await until(() => s.jobs.list()[0]?.state === 'done');
    });
  });

  it('同 group 两个账号每账号上限 1：连续发起 3 个新委派前两个落两账号，第三个排队，任一结束后启动', async () => {
    const f = fakeRun();
    const events: Json[] = [];
    const codexBackend = {
      id: 'codex' as const,
      label: 'Codex',
      models: async () => ({ models: [], fetchedAt: 0 }),
      available: () => true,
      accountAvailability: () => ({ ok: true }),
      run: (o: BackendRunOptions) => f.run(o),
    } as unknown as DelegateBackend;
    const routeDeps = {
      backendFor: (id: string) => (id === 'codex' ? codexBackend : null),
      accountsForGroup: (group: string) => (group === 'codex' ? ['acc1', 'acc2'] : []),
      defaultAccountForGroup: () => 'acc1',
    };
    const jobs = new DelegateJobs({
      git: noGit,
      limiter: new WorkspaceLimiter(12),
      routeDeps,
      onEvents: (evs) => events.push(...evs),
      tailThrottleMs: 0,
    });
    const ctx = makeCtx({
      backend: codexBackend,
      routeDeps,
      maxRuns: () => 1,
      route: () => ({
        backend: codexBackend,
        accountId: 'acc1',
        group: 'codex',
        route: { backend: 'codex', group: 'codex', model: null, effort: null },
        defaults: { model: null, effort: null },
      }),
    });

    // 第 1 个落到 acc1
    await jobs.callTool('delegate', { agent: 'general-purpose', description: 't1', prompt: 'p1', run_in_background: true }, ctx, 'tu_m1', sig());
    await until(() => f.calls.length === 1);
    expect(f.calls[0]!.o.routeAccountId).toBe('acc1');

    // 第 2 个看到 acc1 满额，自动换到 acc2，并重新发出路线事件更新 accountId
    await jobs.callTool('delegate', { agent: 'general-purpose', description: 't2', prompt: 'p2', run_in_background: true }, ctx, 'tu_m2', sig());
    await until(() => f.calls.length === 2);
    expect(f.calls[1]!.o.routeAccountId).toBe('acc2');
    const routeEvs2 = events.filter((e) => e.subtype === 'cosyee_delegate_route' && e.tool_use_id === 'tu_m2');
    expect(routeEvs2[routeEvs2.length - 1]?.account_id).toBe('acc2');

    // 第 3 个两账号都满额 -> 排队，文案按账号类型提示
    await jobs.callTool('delegate', { agent: 'general-purpose', description: 't3', prompt: 'p3', run_in_background: true }, ctx, 'tu_m3', sig());
    await tick();
    expect(f.calls.length).toBe(2);
    const j3 = jobs.list().find((j) => j.toolUseId === 'tu_m3')!;
    expect(j3.tail).toBe('排队中：Codex 账号都已达同时运行上限（2 个在运行）');

    // acc2 的任务结束 -> 第 3 个立刻在 acc2 启动且排队提示清除
    f.calls[1]!.finish('t2 done');
    await until(() => f.calls.length === 3);
    expect(f.calls[2]!.o.routeAccountId).toBe('acc2');
    expect(jobs.list().find((j) => j.toolUseId === 'tu_m3')!.tail).toBe('');
    const routeEvs3 = events.filter((e) => e.subtype === 'cosyee_delegate_route' && e.tool_use_id === 'tu_m3');
    expect(routeEvs3[routeEvs3.length - 1]?.account_id).toBe('acc2');

    f.calls[0]!.finish('t1 done');
    f.calls[2]!.finish('t3 done');
    await until(() => jobs.list().every((j) => j.state === 'done'));
  });

  it('续接已有会话只等原账号名额，即使同 group 另一账号有空位也不换号', async () => {
    const f = fakeRun();
    const codexBackend = {
      id: 'codex' as const,
      label: 'Codex',
      models: async () => ({ models: [], fetchedAt: 0 }),
      available: () => true,
      accountAvailability: () => ({ ok: true }),
      run: (o: BackendRunOptions) => f.run(o),
    } as unknown as DelegateBackend;
    const routeDeps = {
      backendFor: (id: string) => (id === 'codex' ? codexBackend : null),
      accountsForGroup: (group: string) => (group === 'codex' ? ['acc1', 'acc2'] : []),
      defaultAccountForGroup: () => 'acc1',
    };
    const jobs = new DelegateJobs({
      git: noGit,
      limiter: new WorkspaceLimiter(12),
      routeDeps,
      tailThrottleMs: 0,
    });
    const ctx = makeCtx({
      backend: codexBackend,
      routeDeps,
      maxRuns: () => 1,
      route: () => ({
        backend: codexBackend,
        accountId: 'acc1',
        group: 'codex',
        route: { backend: 'codex', group: 'codex', model: null, effort: null },
        defaults: { model: null, effort: null },
      }),
    });

    // 先在 acc1 跑完一个会话拿到 conversationId
    const res1 = await jobs.callTool('delegate', { agent: 'general-purpose', description: 'orig', prompt: 'p0', run_in_background: true }, ctx, 'tu_r0', sig());
    await until(() => f.calls.length === 1);
    f.calls[0]!.finish('done 0');
    await until(() => jobs.list().every((j) => j.state === 'done'));
    const convId = jobs.list()[0]!.conversationId;
    expect(res1.isError).toBeFalsy();

    // 占满 acc1（acc2 仍有空位）
    await jobs.callTool('delegate', { agent: 'general-purpose', description: 'busy1', prompt: 'busy', run_in_background: true }, ctx, 'tu_rbusy', sig());
    await until(() => f.calls.length === 2);
    expect(f.calls[1]!.o.routeAccountId).toBe('acc1');

    // 续接原会话 -> 必须排队等 acc1，不切到空闲的 acc2
    await jobs.callTool('delegate_send', { conversation_id: convId, message: 'follow up' }, ctx, 'tu_rfollow', sig());
    await tick();
    expect(f.calls.length).toBe(2);
    expect(jobs.list().find((j) => j.conversationId === convId)!.tail).toContain('排队中');

    // acc1 释放后原会话在 acc1 续接启动
    f.calls[1]!.finish('busy done');
    await until(() => f.calls.length === 3);
    expect(f.calls[2]!.o.accountId).toBe('acc1');
    f.calls[2]!.finish('follow done');
    await until(() => jobs.list().every((j) => j.state === 'done'));
  });

  it('排队期间改配置，已派出的委派仍用接到时的路线，且路线事件在拿到名额前就发出', async () => {
    const f = fakeRun();
    const ranBy: string[] = [];
    const mkBackend = (id: 'codex' | 'agy') => ({
      id,
      available: () => true,
      run: (o: BackendRunOptions) => {
        ranBy.push(id);
        return f.run(o);
      },
    });
    const codexBackend = mkBackend('codex');
    const agyBackend = mkBackend('agy');
    let useAgy = false;
    const routeCtx = makeCtx({
      backend: codexBackend as any,
      route: () =>
        useAgy
          ? {
              backend: agyBackend as any,
              group: 'agy',
              accountId: 'agy-1',
              defaults: { model: 'gemini-3-pro', effort: 'high' },
              route: { backend: 'agy', group: 'agy', model: 'gemini-3-pro', effort: 'high' },
            }
          : {
              backend: codexBackend as any,
              group: 'codex',
              accountId: 'codex-1',
              defaults: { model: 'gpt-5.3-codex', effort: 'medium' },
              route: { backend: 'codex', group: 'codex', model: 'gpt-5.3-codex', effort: 'medium' },
            },
    });
    const evs: Json[] = [];
    let indexed: any[] = [];
    const jobs = new DelegateJobs({
      git: noGit,
      onEvents: (e) => evs.push(...e),
      persist: {
        save: async () => {},
        load: () => null,
        upsertIndex: async (entries) => { indexed = entries; },
      },
      tailThrottleMs: 0,
      limiter: new WorkspaceLimiter(1),
    });
    const dispatch = (toolUseId: string) =>
      jobs.callTool('delegate', { agent: 'general-purpose', description: '任务', prompt: 'do it' }, routeCtx, toolUseId, sig());

    // 任务 1 占满唯一名额
    await dispatch('toolu_1');
    await until(() => f.calls.length === 1);

    // 任务 2 在名额满时派出（配置还是 codex）
    await dispatch('toolu_2');
    await tick();
    expect(f.calls.length).toBe(1);
    expect(jobs.list()[1]!.tail).toContain('排队中');

    // 拿到名额前就已发出 cosyee_delegate_route 且写入 job.route
    const routes2Before = evs.filter((e) => e.subtype === 'cosyee_delegate_route' && e.tool_use_id === 'toolu_2');
    expect(routes2Before).toEqual([
      {
        type: 'system',
        subtype: 'cosyee_delegate_route',
        tool_use_id: 'toolu_2',
        backend: 'codex',
        account_id: 'codex-1',
        model: 'gpt-5.3-codex',
        effort: 'medium',
      },
    ]);
    expect(indexed.find((e) => e.toolUseId === 'toolu_2')?.route).toEqual({
      backend: 'codex',
      accountId: 'codex-1',
      model: 'gpt-5.3-codex',
      effort: 'medium',
    });

    // 排队期间修改子代理配置为 agy
    useAgy = true;

    // 释放名额，任务 2 开始执行：仍跑旧路线（codex），且不重复发相同路线事件
    f.calls[0]!.finish('一');
    await until(() => f.calls.length === 2);
    expect(ranBy).toEqual(['codex', 'codex']);
    expect(f.calls[1]!.o.routeAccountId).toBe('codex-1');
    expect(f.calls[1]!.o.defaults).toEqual({ model: 'gpt-5.3-codex', effort: 'medium' });
    const routes2After = evs.filter((e) => e.subtype === 'cosyee_delegate_route' && e.tool_use_id === 'toolu_2');
    expect(routes2After).toHaveLength(1);

    // 改配置之后派出的任务 3 才读取新配置（agy），且同样在排队前即发出新路线事件
    await dispatch('toolu_3');
    const routes3 = evs.filter((e) => e.subtype === 'cosyee_delegate_route' && e.tool_use_id === 'toolu_3');
    expect(routes3).toEqual([
      {
        type: 'system',
        subtype: 'cosyee_delegate_route',
        tool_use_id: 'toolu_3',
        backend: 'agy',
        account_id: 'agy-1',
        model: 'gemini-3-pro',
        effort: 'high',
      },
    ]);

    f.calls[1]!.finish('二');
    await until(() => f.calls.length === 3);
    expect(ranBy).toEqual(['codex', 'codex', 'agy']);
    expect(f.calls[2]!.o.routeAccountId).toBe('agy-1');
    expect(f.calls[2]!.o.defaults).toEqual({ model: 'gemini-3-pro', effort: 'high' });
    f.calls[2]!.finish('三');
  });

  it('steer 后后端没抛错而是按 cancelled 收尾：仍当作打断，接着发新消息', async () => {
    const calls: BackendRunOptions[] = [];
    const run = vi.fn(
      (o: BackendRunOptions) =>
        new Promise<BackendResult>((resolve) => {
          calls.push(o);
          o.onSession?.('sess-c');
          if (calls.length === 1) {
            o.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '前半段' } });
            o.signal.addEventListener('abort', () => resolve({ stopReason: 'cancelled', response: '', sessionId: 'sess-c', toolCalls: 0 }));
          } else {
            resolve({ stopReason: 'end_turn', response: '改完了', sessionId: 'sess-c', toolCalls: 1 });
          }
        }),
    );
    const s = setup({ run });
    await s.bg();
    const id = s.jobs.list()[0]!.conversationId;
    await until(() => calls.length === 1);
    await s.tool('delegate_send', { conversation_id: id, message: '换方向' }, 'toolu_2');
    await until(() => s.finished.length === 1);
    expect(s.finished[0]!.status).toBe('done');
    expect(calls[1]!.prompt).toBe(STEER_PREFIX + '换方向');
    expect(s.finished[0]!.result).toContain('前半段');
    expect(s.finished[0]!.result).toContain('改完了');
  });

  it('回答其实是额度 / 鉴权报错：按出错结束，不标完成', async () => {
    const run = vi.fn(async () => ({ stopReason: 'end_turn', response: "You've hit your usage limit. Resets at 3pm", sessionId: 'sess-q', toolCalls: 0 }));
    const s = setup({ run });
    await s.bg();
    await until(() => s.finished.length === 1);
    expect(s.finished[0]!.status).toBe('error');
    expect(s.finished[0]!.result).toContain('usage limit');

    // 用过工具的长回答里提到报错字样：照常完成
    const run2 = vi.fn(async () => ({ stopReason: 'end_turn', response: 'Error: 401 unauthorized 是登录过期导致的，已修好', sessionId: 'sess-q', toolCalls: 3 }));
    const s2 = setup({ run: run2 });
    await s2.bg();
    await until(() => s2.finished.length === 1);
    expect(s2.finished[0]!.status).toBe('done');
  });

  it('出错结束时没发出去的追加消息写进结果', async () => {
    const s = setup();
    await s.bg();
    const id = s.jobs.list()[0]!.conversationId;
    await until(() => s.calls.length === 1);
    await s.tool('delegate_send', { conversation_id: id, message: '顺便更新文档', mode: 'queue' }, 'toolu_2');
    s.calls[0]!.fail(new Error('boom'));
    await until(() => s.finished.length === 1);
    expect(s.finished[0]!.status).toBe('error');
    expect(s.finished[0]!.result).toContain('unsent_messages: 1');
    expect(s.finished[0]!.result).toContain('顺便更新文档');
  });

  it('两个 delegate_send 同时续跑同一个空闲会话：只起一次运行，另一条改成追加', async () => {
    const idStore = new Map<string, DelegateIdRecord>();
    const ids = {
      saveId: async (id: string, rec: DelegateIdRecord) => void idStore.set(id, { ...rec }),
      readId: async (id: string) => {
        await new Promise((r) => setTimeout(r, 20));
        return idStore.get(id) ?? null;
      },
    };
    const s1 = setup({ ids });
    await s1.bg();
    const id = s1.jobs.list()[0]!.conversationId;
    await until(() => s1.calls.length === 1);
    s1.calls[0]!.finish('ok');
    await until(() => s1.finished.length === 1);

    const s2 = setup({ ids });
    const [r1, r2] = await Promise.all([
      s2.tool('delegate_send', { conversation_id: id, message: 'A', mode: 'queue' }, 'toolu_a'),
      s2.tool('delegate_send', { conversation_id: id, message: 'B', mode: 'queue' }, 'toolu_b'),
    ]);
    expect(r1.isError).toBeUndefined();
    expect(r2.isError).toBeUndefined();
    expect(s2.jobs.list().length).toBe(1);
    expect(text(r2)).toContain('Queued');
    await until(() => s2.calls.length === 1);
    s2.calls[0]!.finish('A done');
    await until(() => s2.calls.length === 2);
    expect(s2.calls[1]!.o.prompt).toBe('B');
    s2.calls[1]!.finish('B done');
    await until(() => s2.finished.length === 1);
    // 界面从第二次调用的卡片也能找到这个任务
    expect(s2.jobs.list()[0]!.state).toBe('done');
  });

  it('上一次运行不理会取消时，续跑最多等 prevRunWaitMs 就开始', async () => {
    const calls: BackendRunOptions[] = [];
    const run = vi.fn((o: BackendRunOptions) => {
      calls.push(o);
      o.onSession?.('sess-h');
      if (calls.length === 1) return new Promise<BackendResult>(() => {});
      return Promise.resolve({ stopReason: 'end_turn', response: '第二次', sessionId: 'sess-h', toolCalls: 1 });
    });
    const s = setup({ run, prevRunWaitMs: 30 });
    await s.bg();
    const id = s.jobs.list()[0]!.conversationId;
    await until(() => calls.length === 1);
    await s.tool('delegate_stop', { conversation_id: id });
    await s.tool('delegate_send', { conversation_id: id, message: '继续' }, 'toolu_2');
    await until(() => calls.length === 2, 1000);
    await until(() => s.finished.length === 1);
    expect(s.finished[0]!.result).toContain('第二次');
  });

  it('delegate_result 分段不切开代理对；没读到结尾不算读过', async () => {
    const s = setup();
    await s.bg();
    await until(() => s.calls.length === 1);
    const big = '字'.repeat(5) + '😀'.repeat(12_000);
    s.calls[0]!.finish(big, 'end_turn', 1);
    await until(() => s.finished.length === 1);
    const n = s.finished[0]!;
    s.jobs.ackNotification(n);
    let offset = 0;
    let all = '';
    for (let i = 0; i < 10; i++) {
      const r = await s.tool('delegate_result', { result_id: n.resultId, offset });
      const t = text(r);
      const m = /\[characters \d+-(\d+) of \d+; continue with offset: (\d+)\]$/.exec(t);
      const chunk = m ? t.slice(0, t.lastIndexOf('\n\n[characters')) : t;
      expect(/[\uD800-\uDBFF]$/.test(chunk)).toBe(false);
      all += chunk;
      if (!m) break;
      expect(s.jobs.compactNote()).toContain(n.resultId!);
      offset = Number(m[2]);
    }
    expect(all).toContain(big);
    expect(s.jobs.compactNote()).toBeNull();
  });

  it('结果里有「## 知识库不符」时，delegate_result 最后一段与前台返回末尾追加提醒；非最后一段和没有该标题时不带', async () => {
    const report = `${'x'.repeat(25_000)}\n\n## 知识库不符\n- delegate/jobs：记录写 A，实际是 B（jobs.ts:1）`;
    const s = setup();
    await s.bg();
    await until(() => s.calls.length === 1);
    s.calls[0]!.finish(report);
    await until(() => s.finished.length === 1);
    const resId = s.finished[0]!.resultId!;
    const p1 = text(await s.tool('delegate_result', { result_id: resId }));
    expect(p1).toContain('continue with offset: 20000');
    expect(p1).not.toContain(HELLO_MISMATCH_NOTE);
    const p2 = text(await s.tool('delegate_result', { result_id: resId, offset: 20_000 }));
    expect(p2).toContain('## 知识库不符');
    expect(p2.endsWith(HELLO_MISMATCH_NOTE)).toBe(true);
    // 存档原文不改
    expect(s.finished[0]!.result).not.toContain(HELLO_MISMATCH_NOTE);

    // 没有该标题：不带
    const s2 = setup();
    await s2.bg();
    await until(() => s2.calls.length === 1);
    s2.calls[0]!.finish('普通报告，提到知识库不符但不是标题');
    await until(() => s2.finished.length === 1);
    expect(text(await s2.tool('delegate_result', { result_id: s2.finished[0]!.resultId! }))).not.toContain(HELLO_MISMATCH_NOTE);

    // 前台：有标题带提醒，没有不带
    const s3 = setup();
    const fg1 = s3.tool('delegate', { agent: 'research', description: 'd', prompt: 'p', run_in_background: false });
    await until(() => s3.calls.length === 1);
    s3.calls[0]!.finish('结论\n\n## 知识库不符\n- a/b：旧 → 新（x.ts:2）');
    expect(text(await fg1).endsWith(HELLO_MISMATCH_NOTE)).toBe(true);
    const fg2 = s3.tool('delegate', { agent: 'research', description: 'd', prompt: 'p', run_in_background: false }, 'toolu_2');
    await until(() => s3.calls.length === 2);
    s3.calls[1]!.finish('结论');
    expect(text(await fg2)).not.toContain(HELLO_MISMATCH_NOTE);
  });

  it('hello 写入规范里带指令后缀的新标题「## 知识库不符（收到的会话：…）」同样追加提醒', () => {
    const report = '结论\n\n## 知识库不符（收到的会话：核实后按 hello 写入规范修正以下叶子）\n- 叶子：a/b | 原记录：旧 | 实际：新 | 证据：x.ts:2';
    expect(helloMismatchNote(report)).toBe(`\n\n${HELLO_MISMATCH_NOTE}`);
    // formatHandback 把正文缩进两格后也认
    expect(helloMismatchNote(report.replace(/^/gm, '  '))).toBe(`\n\n${HELLO_MISMATCH_NOTE}`);
    expect(helloMismatchNote('结论：知识库不符（收到的会话）')).toBe('');
  });

  it('compactNote：列出在跑的任务与已送达未读的结果，读过即移除', async () => {
    const s = setup();
    expect(s.jobs.compactNote()).toBeNull();
    await s.bg();
    const dlgId = s.jobs.list()[0]!.conversationId;
    await until(() => s.calls.length === 1);
    expect(s.jobs.compactNote()).toContain(`running: conversation_id ${dlgId}, agent general-purpose`);
    s.calls[0]!.finish('ok');
    await until(() => s.finished.length === 1);
    const n = s.finished[0]!;
    // 还没送达：不算未读（送达后才会出现在模型上下文里）
    expect(s.jobs.compactNote()).toBeNull();
    s.jobs.ackNotification(n);
    const note = s.jobs.compactNote()!;
    expect(note).toContain(`result_id ${n.resultId}, status done`);
    expect(note).not.toContain('running:');
    expect(note).not.toMatch(/[Aa]ntigravity|[Gg]emini|\bagy\b|Claude/);
    await s.tool('delegate_result', { result_id: n.resultId });
    expect(s.jobs.compactNote()).toBeNull();
  });

  it('delegate_stop / stopByToolUse / delegate_result 分段与落盘', async () => {
    const disk = new Map<string, string>();
    const results = { readResult: async (id: string) => disk.get(id) ?? null };
    const persist = { save: async (_: unknown, c: DelegateCommit) => c.results?.forEach(r => disk.set(r.id, r.text)), load: () => null };
    const s = setup({ results, persist });
    await s.bg();
    const dlgId = s.jobs.list()[0]!.conversationId;
    await until(() => s.calls.length === 1);
    s.calls[0]!.finish('a'.repeat(20_000) + 'b'.repeat(5000));
    await until(() => s.finished.length === 1);
    const resId = s.finished[0]!.resultId!;

    const other = setup({ results });
    const p1 = text(await other.tool('delegate_result', { result_id: resId }));
    expect(p1).toContain('[Delegate hand-back]');
    expect(p1).toContain('continue with offset: 20000');
    const p2 = text(await other.tool('delegate_result', { result_id: resId, offset: 20_000 }));
    expect(p2).toContain('bbbb');

    // stopByToolUse
    const s2 = setup();
    await s2.bg();
    await until(() => s2.calls.length === 1);
    s2.calls[0]!.chunk('部分');
    expect(s2.jobs.stopByToolUse('toolu_1')).toBe(true);
    expect(s2.finished[0]).toMatchObject({ status: 'stopped' });
    expect(s2.finished[0]!.result).toContain('部分');

    // delegate_stop：返回 result_id + 尾部输出，完整部分输出可读
    const s3 = setup();
    await s3.bg();
    const id3 = s3.jobs.list()[0]!.conversationId;
    await until(() => s3.calls.length === 1);
    const bigPartial = 'H'.repeat(3000) + 'TAIL_END';
    s3.calls[0]!.chunk(bigPartial);
    const st = await s3.tool('delegate_stop', { conversation_id: id3 });
    const stText = text(st);
    expect(stText).toContain(`Stopped delegate ${id3}`);
    expect(stText).toMatch(/result_id: res_[0-9a-f]{32}/);
    expect(stText).toContain('TAIL_END');
    expect(stText.endsWith('\n[tool_use_id: toolu_1]')).toBe(true);
    const stopResId = /result_id: (res_[0-9a-f]{32})/.exec(stText)![1]!;
    const stopFull = text(await s3.tool('delegate_result', { result_id: stopResId }));
    expect(stopFull).toContain(bigPartial);
    await tick();
    expect(s3.finished).toEqual([]);
  });

  it('交接不打断正在运行的委派，不插话，保留已排队的追加并汇总两轮结果', async () => {
    const s = setup();
    await s.bg();
    await until(() => s.calls.length === 1);
    const first = s.calls[0]!;
    const tool = (toolCallId: string, status: string) => first.o.onUpdate?.({
      sessionUpdate: status === 'in_progress' ? 'tool_call' : 'tool_call_update', toolCallId, kind: 'execute', status,
    });
    tool('one', 'in_progress');
    expect(s.jobs.sendByToolUse('toolu_1', '追加原文', 'queue')).toBe(true);
    vi.useFakeTimers();
    try {
      s.jobs.beginWrapUp();
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      expect(first.o.signal.aborted).toBe(false);
      tool('one', 'completed');
      tool('two', 'in_progress');
      await vi.advanceTimersByTimeAsync(1);
      expect(first.o.signal.aborted).toBe(false);
      expect(s.jobs.list()[0]?.pending).toBe(1);
      tool('two', 'completed');
      tool('two', 'completed');
      await vi.advanceTimersByTimeAsync(1);
    } finally { vi.useRealTimers(); }
    expect(first.o.signal.aborted).toBe(false);
    expect(s.calls).toHaveLength(1);
    first.finish('原任务结论');
    await until(() => s.calls.length === 2);
    expect(s.calls[1]!.o.prompt).toBe('追加原文');
    s.calls[1]!.finish('追加结论');
    await until(() => s.finished.length === 1);
    expect(s.calls).toHaveLength(2);
    expect(userTexts(s.evs).map(e => e.t)).toEqual(['追加原文']);
    const digest = s.jobs.handoffDigest()!;
    expect(digest.text.match(/原任务结论/g)).toHaveLength(1);
    expect(digest.text).toContain('追加结论');
    s.jobs.ackNotification(digest.notifications);
    expect(s.jobs.pendingNotifications()).toEqual([]);
    s.jobs.endWrapUp();
  });

  it('等待后端建立连接时也冻结新委派、追加和续跑，取消重试不打断也不重开任务', async () => {
    const s = setup({}, { autoSession: false });
    await s.bg();
    await until(() => s.calls.length === 1);
    const cid = s.jobs.list()[0]!.conversationId;
    s.jobs.beginWrapUp();
    expect(text(await s.bg('new'))).toContain('正在交接');
    expect(text(await s.tool('delegate_send', { conversation_id: cid, message: '继续' }))).toContain('正在交接');
    expect(s.jobs.sendByToolUse('toolu_1', '继续')).toBe(false);
    expect(s.jobs.list()).toHaveLength(1);
    expect(s.calls[0]!.o.signal.aborted).toBe(false);
    s.calls[0]!.emitSession();
    await tick();
    s.jobs.endWrapUp();
    s.jobs.beginWrapUp();
    await tick();
    expect(s.calls[0]!.o.signal.aborted).toBe(false);
    s.calls[0]!.finish('已交回');
    await until(() => s.finished.length === 1);
    s.jobs.endWrapUp();
    s.jobs.beginWrapUp();
    await tick();
    expect(s.jobs.list()[0]!.state).toBe('done');
    expect(s.calls).toHaveLength(1);
    expect(text(await s.tool('delegate_send', { conversation_id: cid, message: '续跑' }))).toContain('正在交接');
    expect(text(await s.tool('delegate', { conversation_id: cid, prompt: '重新委派' }))).toContain('正在交接');
    s.jobs.endWrapUp();
  });

  it.each([false, true])('交接取消后保留已排队消息且仅执行一次，立即重试=%s', async retry => {
    const s = setup();
    await s.bg();
    await until(() => s.calls.length === 1);
    expect(s.jobs.sendByToolUse('toolu_1', '原始排队消息', 'queue')).toBe(true);
    s.jobs.beginWrapUp();
    await tick();
    s.jobs.endWrapUp();
    if (retry) s.jobs.beginWrapUp();
    const first = s.calls[0]!;
    expect(first.o.signal.aborted).toBe(false);
    expect(s.jobs.list()[0]?.pending).toBe(1);
    first.finish('原任务已完成');
    await until(() => s.calls.length === 2);
    expect(s.calls[1]!.o.sessionId).toBe(first.sessionId);
    expect(s.calls[1]!.o.prompt).toBe('原始排队消息');
    s.calls[1]!.finish('排队已处理');
    await until(() => s.finished.length === 1);
    expect(s.calls).toHaveLength(2);
    expect(userTexts(s.evs).map(e => e.t)).toEqual(['原始排队消息']);
    s.jobs.endWrapUp();
  });

  it('交接摘要排除既往未读，纳入本次交接中签收但未读的结果且不重复签收', async () => {
    const s = setup();
    await s.bg('past');
    await until(() => s.calls.length === 1);
    s.calls[0]!.finish('以往未读结果');
    await until(() => s.finished.length === 1);
    s.jobs.ackNotification(s.finished[0]!);
    s.jobs.beginWrapUp();
    expect(s.jobs.handoffDigest()).toBeNull();
    s.jobs.endWrapUp();
    await s.bg('new');
    await until(() => s.calls.length === 2);
    s.jobs.beginWrapUp();
    s.calls[1]!.finish('本次交回的结果');
    await until(() => s.finished.length === 2);
    s.jobs.ackNotification(s.finished[1]!);
    const digest = s.jobs.handoffDigest()!;
    expect(digest.notifications).toEqual([]);
    expect(digest.text.match(/本次交回的结果/g)).toHaveLength(1);
    expect(digest.text).not.toContain('以往未读结果');
    s.jobs.endWrapUp();
  });

  it('无活跃委派时，交接开始仍在待投、整理前已签收的结果仍进摘要', async () => {
    const s = setup();
    await s.bg();
    await until(() => s.calls.length === 1);
    s.calls[0]!.finish('刚送达的结果');
    await until(() => s.finished.length === 1);
    s.jobs.beginWrapUp();
    s.jobs.ackNotification(s.finished[0]!);
    expect(s.jobs.handoffDigest()?.text).toContain('刚送达的结果');
    s.jobs.endWrapUp();
    s.jobs.beginWrapUp();
    expect(s.jobs.handoffDigest()).toBeNull();
    s.jobs.endWrapUp();
  });

  it('取消交接后普通追加照旧', async () => {
    const s = setup();
    await s.bg();
    await until(() => s.calls.length === 1);
    s.jobs.beginWrapUp();
    s.jobs.endWrapUp();
    await tick();
    expect(s.calls[0]!.o.signal.aborted).toBe(false);
    expect(s.jobs.sendByToolUse('toolu_1', '正常消息', 'queue')).toBe(true);
    s.calls[0]!.finish('原轮完成');
    await until(() => s.calls.length === 2);
    expect(s.calls[1]!.o.prompt).toBe('正常消息');
    s.calls[1]!.finish('结束');
    await until(() => s.finished.length === 1);
    expect(s.jobs.handoffDigest()!.text).not.toContain('尽快收尾');
  });

  it.each([true, false])('交接不改变恢复中的委派原有提示，提前取消=%s', async cancelled => {
    const s = setup({
      persist: {
        save: async () => {},
        load: () => ({
          jobs: [{
            conversationId: 'dlg_' + 'b'.repeat(24), toolUseId: 'restart', agent: 'general-purpose',
            state: 'running', background: true, description: '恢复任务', prompt: '原任务', startedAt: Date.now(),
          }],
          pendingNotifications: [],
        }),
      },
      resolveResumeCtx: async () => ctx,
    });
    expect(s.jobs.list()[0]?.state).toBe('resuming');
    s.jobs.beginWrapUp();
    if (cancelled) s.jobs.endWrapUp();
    await until(() => s.calls.length === 1);
    expect(s.calls[0]!.o.prompt).toContain('原任务');
    expect(s.calls[0]!.o.prompt).not.toContain('尽快收尾');
    expect(s.calls[0]!.o.signal.aborted).toBe(false);
    s.calls[0]!.finish('已就绪');
    await until(() => s.finished.length === 1);
    expect(s.calls).toHaveLength(1);
    s.jobs.endWrapUp();
  });

  it.each([true, false])('交接中主轮关闭前台调用，子代理继续原轮，结果只送达一次，随后取消交接=%s', async cancel => {
    const s = setup();
    const controller = new AbortController();
    const fg = s.tool('delegate', { agent: 'general-purpose', description: '还在执行', prompt: '执行', run_in_background: false },
      'toolu_fg', controller.signal);
    await until(() => s.calls.length === 1);
    s.jobs.beginWrapUp();
    controller.abort();
    expect(text(await fg)).toContain('后台执行');
    expect(s.calls[0]!.o.signal.aborted).toBe(false);
    expect(s.jobs.list()[0]).toMatchObject({ background: true, state: 'running' });
    if (cancel) s.jobs.endWrapUp();
    s.calls[0]!.finish('保留下来的前台结论');
    await until(() => s.finished.length === 1);
    expect(s.calls).toHaveLength(1);
    expect(s.jobs.pendingNotifications()).toHaveLength(1);
    if (!cancel) {
      expect(s.jobs.handoffDigest()?.text.split('保留下来的前台结论')).toHaveLength(2);
      s.jobs.endWrapUp();
    }
  });

  it('前台委派自然结束后不生成通知，结果汇入摘要', async () => {
    const s = setup();
    const result = s.tool('delegate', { agent: 'general-purpose', description: '前台任务', prompt: '执行', run_in_background: false });
    await until(() => s.calls.length === 1);
    s.jobs.beginWrapUp();
    await tick();
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]!.o.signal.aborted).toBe(false);
    s.calls[0]!.finish('前台验证完毕');
    expect(text(await result)).toContain('前台验证完毕');
    expect(s.finished).toEqual([]);
    expect(s.jobs.handoffDigest()?.text).toContain('前台验证完毕');
    s.jobs.endWrapUp();
  });

  it('steer 遇到进行中的工具调用时等待其结束（合并期间追加的 steer），或超 steerWaitMs 后强制打断', async () => {
    const s = setup({ steerWaitMs: 5000 });
    await s.bg();
    const dlgId = s.jobs.list()[0]!.conversationId;
    await until(() => s.calls.length === 1);

    // 模拟一个进行中的工具调用
    s.calls[0]!.o.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'tc1', kind: 'execute', status: 'in_progress' });
    s.calls[0]!.chunk('打断前文字');
    await s.tool('delegate_send', { conversation_id: dlgId, message: '指令A' });
    await s.tool('delegate_send', { conversation_id: dlgId, message: '指令B' });
    await tick();
    // 工具还没完成：尚未 abort
    expect(s.calls[0]!.o.signal.aborted).toBe(false);

    // 工具完成后立刻 abort 并合并两条 steer，且保留打断前的文字
    s.calls[0]!.o.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'completed' });
    await until(() => s.calls.length === 2);
    expect(s.calls[0]!.o.signal.aborted).toBe(true);
    expect(s.calls[1]!.o.prompt).toBe(STEER_PREFIX + '指令A\n\n指令B');
    s.calls[1]!.finish('最终结论');
    await until(() => s.finished.length === 1);
    expect(s.finished[0]!.result).toContain('打断前文字');
    expect(s.finished[0]!.result).toContain('(interrupted by a new message)');
    expect(s.finished[0]!.result).toContain('最终结论');

    // 超时兜底：工具一直不结束，超过 steerWaitMs 后自动打断
    const s2 = setup({ steerWaitMs: 30 });
    await s2.bg();
    const id2 = s2.jobs.list()[0]!.conversationId;
    await until(() => s2.calls.length === 1);
    s2.calls[0]!.o.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'tc_slow', kind: 'execute', status: 'in_progress' });
    await s2.tool('delegate_send', { conversation_id: id2, message: '别等了' });
    expect(s2.calls[0]!.o.signal.aborted).toBe(false);
    await until(() => s2.calls.length === 2);
    expect(s2.calls[0]!.o.signal.aborted).toBe(true);
    expect(s2.calls[1]!.o.prompt).toBe(STEER_PREFIX + '别等了');
  });

  it('用户 stopByToolUse 通知的 result_id 保存完整部分输出（含已完成轮次与超 2000 字的当前轮）', async () => {
    const s = setup();
    await s.bg();
    const dlgId = s.jobs.list()[0]!.conversationId;
    await until(() => s.calls.length === 1);
    await s.tool('delegate_send', { conversation_id: dlgId, message: '第二轮', mode: 'queue' });
    s.calls[0]!.finish('第一轮完整回答');
    await until(() => s.calls.length === 2);
    const bigTurn = 'Z'.repeat(3500) + '_END';
    s.calls[1]!.chunk(bigTurn);
    expect(s.jobs.stopByToolUse('toolu_1')).toBe(true);
    expect(s.finished).toHaveLength(1);
    const resId = s.finished[0]!.resultId!;
    const full = text(await s.tool('delegate_result', { result_id: resId }));
    expect(full).toContain('第一轮完整回答');
    expect(full).toContain(bigTurn);
  });

  it('files_changed 页脚：收集 edit/delete/move 路径，无变更省略，超过 20 个截断并附 (+N more)', async () => {
    const s = setup();
    const p = s.tool('delegate', { agent: 'general-purpose', description: '改文件', prompt: 'edit', run_in_background: false });
    await until(() => s.calls.length === 1);
    const upd = (u: Json) => s.calls[0]!.o.onUpdate?.(u);
    // 读操作不计入
    upd({ sessionUpdate: 'tool_call', toolCallId: 'r1', kind: 'read', locations: [{ path: '/work/ignored.ts' }], status: 'completed' });
    // edit / delete / move 计入且去重
    upd({ sessionUpdate: 'tool_call', toolCallId: 'e0', kind: 'edit', locations: [{ path: '/work/a.ts' }], status: 'in_progress' });
    upd({ sessionUpdate: 'tool_call_update', toolCallId: 'e0', locations: [{ path: '/work/a.ts' }, { path: '/work/b.ts' }], status: 'completed' });
    upd({ sessionUpdate: 'tool_call', toolCallId: 'd1', kind: 'delete', locations: [{ path: '/work/c.ts' }], status: 'completed' });
    upd({ sessionUpdate: 'tool_call', toolCallId: 'm1', kind: 'move', locations: [{ path: '/work/d.ts' }], status: 'completed' });
    for (let i = 0; i < 19; i++) {
      upd({ sessionUpdate: 'tool_call', toolCallId: `x${i}`, kind: 'edit', locations: [{ path: `/work/f${i}.ts` }], status: 'completed' });
    }
    s.calls[0]!.finish('done');
    const out = text(await p);
    expect(out).not.toContain('/work/ignored.ts');
    expect(out).toMatch(/conversation_id: dlg_[0-9a-f]{24}[^\n]*\nfiles_changed: \/work\/a\.ts, \/work\/b\.ts, \/work\/c\.ts, \/work\/d\.ts,.*\(\+3 more\)\n<usage>/);
  });

  it('files_changed 路径归一：同一文件的不同写法只算一次（实测后端会同时报 F:/x 与 /F:/x）', () => {
    const win = process.platform === 'win32';
    const cwd = win ? 'F:\\repo' : '/repo';
    const a = normFilePath(win ? 'F:/repo/a.txt' : '/repo/a.txt', cwd);
    expect(a).toBe(win ? 'F:/repo/a.txt' : '/repo/a.txt');
    expect(normFilePath('a.txt', cwd)).toBe(a);
    expect(normFilePath(win ? 'file:///F:/repo/a.txt' : 'file:///repo/a.txt', cwd)).toBe(a);
    if (win) {
      expect(normFilePath('/F:/repo/a.txt', cwd)).toBe(a);
      expect(normFilePath('F:\\repo\\sub\\..\\a.txt', cwd)).toBe(a);
    }
  });

  it('新任务缺少 agent 报错并列出可用类型；续接不传 agent 沿用原类型', async () => {
    const s = setup();
    const miss = await s.tool('delegate', { description: 'd', prompt: 'p' });
    expect(miss.isError).toBe(true);
    expect(text(miss)).toContain('agent is required for a new task. Available agents:');
    expect(text(miss)).toContain('- research:');
    expect(text(miss)).toContain('- verify:');
    expect(text(miss)).toContain('- implement:');

    const blank = await s.tool('delegate', { description: 'd', prompt: 'p', agent: '   ' });
    expect(blank.isError).toBe(true);
    expect(text(blank)).toContain('agent is required for a new task.');

    // 先用 research 启动并完成，再带 conversation_id 不传 agent 续接，沿用 research
    const ok = await s.tool('delegate', { description: 'd', prompt: 'p1', agent: 'research' }, 'toolu_r1');
    expect(ok.isError).toBeUndefined();
    const cid = s.jobs.list()[0]!.conversationId;
    await until(() => s.calls.length === 1);
    expect(s.calls[0]!.o.agentReadOnly).toBe(true);
    s.calls[0]!.finish('found');
    await until(() => s.finished.length === 1);

    const cont = await s.tool('delegate', { description: 'd2', prompt: 'p2', conversation_id: cid }, 'toolu_r2');
    expect(cont.isError).toBeUndefined();
    await until(() => s.calls.length === 2);
    expect(s.calls[1]!.o.agentReadOnly).toBe(true);
    s.calls[1]!.finish('more');
  });

  it('计划模式（ctx.readOnly）：拒绝可写智能体（含 implement）及续聊，放行内置 Explore / Plan / research / verify', async () => {
    const idStore = new Map<string, DelegateIdRecord>();
    const ids = {
      saveId: async (id: string, rec: DelegateIdRecord) => void idStore.set(id, { ...rec }),
      readId: async (id: string) => idStore.get(id) ?? null,
    };
    const s = setup({ ids });
    const roCtx = makeCtx({ readOnly: true });

    // 计划模式下 implement 被拒，动态列出计划模式可用的类型
    const err1 = await s.tool('delegate', { description: 'd', prompt: 'p', agent: 'implement' }, 'toolu_1', sig(), roCtx);
    expect(err1.isError).toBe(true);
    expect(text(err1)).toBe('Plan mode is read-only: only Explore, Plan, research, verify, ui-review can run now. Exit plan mode to delegate implementation work.');

    // 内置 Explore 放行
    const okExplore = await s.tool('delegate', { description: 'd', prompt: 'p', agent: 'Explore' }, 'toolu_2', sig(), roCtx);
    expect(okExplore.isError).toBeUndefined();
    const exploreId = s.jobs.list()[0]!.conversationId;
    await until(() => s.calls.length === 1);
    s.calls[0]!.finish('found');

    // 内置 verify 在计划模式放行，但 agentReadOnly 不为 true
    const okVerify = await s.tool('delegate', { description: 'd', prompt: 'p', agent: 'verify' }, 'toolu_v', sig(), roCtx);
    expect(okVerify.isError).toBeUndefined();
    await until(() => s.calls.length === 2);
    expect(s.calls[1]!.o.agentReadOnly).toBeUndefined();
    s.calls[1]!.finish('passed');

    // 内置 ui-review 在计划模式放行，且 agentReadOnly 为 true
    const okUiReview = await s.tool('delegate', { description: 'd', prompt: 'p', agent: 'ui-review' }, 'toolu_ur', sig(), roCtx);
    expect(okUiReview.isError).toBeUndefined();
    await until(() => s.calls.length === 3);
    expect(s.calls[2]!.o.agentReadOnly).toBe(true);
    s.calls[2]!.finish('looks fine');

    // 正常模式启动一个 implement，完成后切到计划模式续聊被拒
    await s.tool('delegate', { description: 'd', prompt: 'p', agent: 'implement' }, 'toolu_3', sig(), ctx);
    const implId = s.jobs.list()[3]!.conversationId;
    await until(() => s.calls.length === 4);
    s.calls[3]!.finish('edited');

    const errSend = await s.tool('delegate_send', { conversation_id: implId, message: 'more' }, 'toolu_4', sig(), roCtx);
    expect(errSend.isError).toBe(true);
    expect(text(errSend)).toContain('Plan mode is read-only');

    // 模拟重启后从 id 记录恢复的会话：Explore 允许在计划模式续聊，implement 拒绝
    const s2 = setup({ ids });
    const errRestored = await s2.tool('delegate_send', { conversation_id: implId, message: 'more' }, 'toolu_5', sig(), roCtx);
    expect(errRestored.isError).toBe(true);
    expect(text(errRestored)).toContain('Plan mode is read-only');
    const okRestored = await s2.tool('delegate_send', { conversation_id: exploreId, message: 'more' }, 'toolu_6', sig(), roCtx);
    expect(okRestored.isError).toBeUndefined();
  });

  it('jobs 持久化与重启恢复：running 变 error 并生成中断待送达通知；已完成任务保留在 list 中', async () => {
    let saved: any = null;
    const resultsMap = new Map<string, string>();
    const persist = {
      save: async (d: any, c: DelegateCommit) => {
        saved = structuredClone(d);
        c.results?.forEach(r => resultsMap.set(r.id, r.text));
      },
      load: () => (saved ? structuredClone(saved) : null),
    };
    const results = {
      readResult: async (id: string) => resultsMap.get(id) ?? null,
    };

    const s1 = setup({ persist, results });
    await s1.bg('toolu_done');
    const doneId = s1.jobs.list()[0]!.conversationId;
    await until(() => s1.calls.length === 1);
    s1.calls[0]!.finish('ok');
    await until(() => s1.finished.length === 1);
    s1.jobs.ackNotification(s1.finished[0]!);

    await s1.bg('toolu_run');
    const runId = s1.jobs.list()[1]!.conversationId;
    await until(() => s1.calls.length === 2);
    await s1.jobs.flushPersist();
    // 模拟服务端关闭：abortAll 不覆写磁盘上的 running 状态
    s1.jobs.abortAll();
    expect(saved.jobs.find((j: any) => j.conversationId === runId).state).toBe('running');

    // 服务重启：新实例加载 jobs.json
    const s2 = setup({ persist, results });
    const list = s2.jobs.list();
    expect(list.find((j) => j.conversationId === doneId)).toMatchObject({ state: 'done' });
    expect(list.find((j) => j.conversationId === runId)).toMatchObject({
      state: 'error',
      error: 'Interrupted because the service restarted',
    });
    const pending = s2.jobs.pendingNotifications();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.fromRestart).toBe(true);
    expect(pending[0]!.n).toMatchObject({ conversationId: runId, status: 'error' });
    expect(pending[0]!.n.result).toContain('The delegate was interrupted because the service restarted.');
    expect(pending[0]!.n.result).toContain(`conversation_id: ${runId}`);
    // 通知里的原因不带页脚
    expect(formatDelegateNotification(pending[0]!.n)).toMatch(/\nerror: The delegate was interrupted .* if needed\.\n/);
    // 恢复通知的结果也可凭 result_id 取出
    expect(text(await s2.tool('delegate_result', { result_id: pending[0]!.n.resultId! }))).toContain('service restarted');
  });

  it('closing 期间后端抛错 / 进程池已关闭 / 异常收尾一律按 silent abort 处理：内存与 jobs.json 保持 running，不发错误通知也不重试', async () => {
    let saved: any = null;
    const persist = {
      save: async (d: any) => { saved = structuredClone(d); },
      load: () => (saved ? structuredClone(saved) : null),
    };
    const fallbackRoute = vi.fn(() => ({
      backend: makeFakeBackend(),
      accountId: 'fallback-acc',
      defaults: { model: null, effort: null },
    }));

    // 1) beginClosing 后后端抛「已关闭」与限流错误（模拟进程池 dispose 先于 abortAll）
    let rejectPool: ((e: Error) => void) | null = null;
    let resolveErr: ((r: BackendResult) => void) | null = null;
    const runCalls: BackendRunOptions[] = [];
    const customRun = vi.fn(
      (o: BackendRunOptions) =>
        new Promise<BackendResult>((resolve, reject) => {
          runCalls.push(o);
          o.onSession?.(`sess-${runCalls.length}`);
          if (runCalls.length === 1) rejectPool = reject;
          else resolveErr = resolve;
        }),
    );
    const s1 = setup({ persist, run: customRun, retryDelaysMs: [0, 0, 0] });
    const ctxWithFb = makeCtx({ fallbackRoute });
    await s1.bg('toolu_pool_err', ctxWithFb);
    await s1.bg('toolu_ret_err', ctxWithFb);
    await until(() => runCalls.length === 2);
    await s1.jobs.flushPersist();

    const [j1, j2] = s1.jobs.list();
    expect(j1!.state).toBe('running');
    expect(j2!.state).toBe('running');
    expect(saved.jobs.every((j: any) => j.state === 'running')).toBe(true);

    s1.jobs.beginClosing();
    // 进程池抛错（即使匹配 transient/rate_limit 也不得重试、换号或回退）
    rejectPool!(new Error('已关闭'));
    // 后端返回异常 stopReason
    resolveErr!({ stopReason: 'error', response: 'rate limit 429', sessionId: 'sess-2', toolCalls: 0 });
    await tick();
    await s1.jobs.flushPersist();

    // 内存与 jobs.json 均保持 running
    expect(s1.jobs.list().find((j) => j.conversationId === j1!.conversationId)?.state).toBe('running');
    expect(s1.jobs.list().find((j) => j.conversationId === j2!.conversationId)?.state).toBe('running');
    expect(saved.jobs.find((j: any) => j.conversationId === j1!.conversationId).state).toBe('running');
    expect(saved.jobs.find((j: any) => j.conversationId === j2!.conversationId).state).toBe('running');
    // 未发错误通知、未生成待送达通知、未重试或回退
    expect(s1.finished).toHaveLength(0);
    expect(s1.jobs.pendingNotifications()).toHaveLength(0);
    expect(runCalls).toHaveLength(2);
    expect(fallbackRoute).not.toHaveBeenCalled();

    // 2) abortAll 置 closing 后，后端再抛错同样保持内存与 jobs.json 为 running，且前台调用能正常解除等待
    let saved2: any = null;
    const persist2 = {
      save: async (d: any) => { saved2 = structuredClone(d); },
      load: () => (saved2 ? structuredClone(saved2) : null),
    };
    const rejects2: Array<(e: Error) => void> = [];
    const customRun2 = vi.fn(
      (o: BackendRunOptions) =>
        new Promise<BackendResult>((_resolve, reject) => {
          o.onSession?.(`sess2-${rejects2.length + 1}`);
          rejects2.push(reject);
        }),
    );
    const s2 = setup({ persist: persist2, run: customRun2 });
    await s2.bg('toolu_bg');
    const fgP = s2.tool('delegate', { agent: 'general-purpose', description: '前台', prompt: 'fg', run_in_background: false }, 'toolu_fg');
    await until(() => rejects2.length === 2);
    await s2.jobs.flushPersist();

    s2.jobs.abortAll();
    // 模拟随后进程池 dispose 拒绝所有在飞请求
    for (const rej of rejects2) rej(new Error('已关闭'));
    const fgRes = await fgP;
    expect(fgRes.isError).toBeUndefined();
    expect(text(fgRes)).toBe('委派因服务重启暂停，重启后会在后台续跑，完成后通知。');
    await tick();
    await s2.jobs.flushPersist();

    expect(s2.jobs.list().every((j) => j.state === 'running')).toBe(true);
    expect(saved2.jobs.every((j: any) => j.state === 'running')).toBe(true);
    expect(s2.finished).toHaveLength(0);
    expect(s2.jobs.pendingNotifications()).toHaveLength(0);
  });

  it('出错与超时收尾结果包含已有 tail 与已完成轮次回答摘要，且通知 error 保持简短原因', async () => {
    // 1) 后台任务：第一轮完成 + 第二轮输出部分 tail 后抛错
    const s = setup();
    await s.bg('toolu_err_tail');
    const dlgId = s.jobs.list()[0]!.conversationId;
    await until(() => s.calls.length === 1);
    await s.tool('delegate_send', { conversation_id: dlgId, message: '第二步', mode: 'queue' });
    s.calls[0]!.finish('第一轮已完成分析');
    await until(() => s.calls.length === 2);
    s.calls[1]!.chunk('第二轮正在写入关键变更...');
    s.calls[1]!.fail(new Error('上游连接断开'));
    await until(() => s.finished.length === 1);

    const n = s.finished[0]!;
    expect(n.status).toBe('error');
    expect(n.error).toBe('上游连接断开');
    const full = text(await s.tool('delegate_result', { result_id: n.resultId! }));
    expect(full).toContain('上游连接断开');
    expect(full).toContain('第一轮已完成分析');
    expect(full).toContain('第二轮正在写入关键变更...');
    const wire = formatDelegateNotification(n);
    expect(wire).toContain('error: 上游连接断开\n');

    // 2) 后台超时收尾同样保留已有输出
    const s2 = setup({ maxJobMs: 40 });
    await s2.bg('toolu_timeout_tail');
    await until(() => s2.calls.length === 1);
    s2.calls[0]!.chunk('超时前的阶段性输出');
    await until(() => s2.finished.length === 1, 2000);
    expect(s2.finished[0]!.status).toBe('error');
    expect(s2.finished[0]!.error).toBe('超时');
    const timeoutFull = text(await s2.tool('delegate_result', { result_id: s2.finished[0]!.resultId! }));
    expect(timeoutFull).toContain('超时');
    expect(timeoutFull).toContain('超时前的阶段性输出');
  });

  it('工具调用计数跨 gen 与跨服务重启累计并随 jobs.json 落盘恢复', async () => {
    let saved: any = null;
    const persist = {
      save: async (d: any) => { saved = structuredClone(d); },
      load: () => (saved ? structuredClone(saved) : null),
    };
    const idStore = new Map<string, DelegateIdRecord>();
    const ids = {
      saveId: async (id: string, rec: DelegateIdRecord) => void idStore.set(id, { ...rec }),
      readId: async (id: string) => idStore.get(id) ?? null,
    };

    // 第一次运行：通过 onUpdate 上报 2 次工具调用后因服务关闭中断（run 未返回）
    const s1 = setup({ persist, ids });
    await s1.bg('toolu_tc');
    await until(() => s1.calls.length === 1);
    s1.calls[0]!.o.onSession?.('sess-tc-1');
    s1.calls[0]!.o.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'tc1', kind: 'read', status: 'completed' });
    s1.calls[0]!.o.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'tc2', kind: 'edit', status: 'in_progress' });
    // beginClosing 会先刷掉防抖落盘，再置 closing，保证 toolCalls=2 落盘
    s1.jobs.abortAll();
    await s1.jobs.flushPersist();
    expect(saved.jobs[0].toolCalls).toBe(2);

    // 重启后恢复续跑：本代再产生 3 次工具调用，最终 tool_uses 应累计为 5
    const s2 = setup({
      persist,
      ids,
      resolveResumeCtx: async () => makeCtx(),
    });
    await until(() => s2.calls.length === 1);
    s2.calls[0]!.o.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'tc3', kind: 'read', status: 'completed' });
    s2.calls[0]!.finish('续跑完成', 'end_turn', 3);
    await until(() => s2.finished.length === 1);
    expect(s2.finished[0]!.result).toContain('tool_uses: 5');
    await s2.jobs.flushPersist();
    expect(saved.jobs[0].toolCalls).toBe(5);
  });

  it('前台委派因服务关闭中断返回暂停文本，重启续跑完成通知与结果正文注明原前台调用（描述与 toolUseId）', async () => {
    let saved: any = null;
    const persist = {
      save: async (d: any) => { saved = structuredClone(d); },
      load: () => (saved ? structuredClone(saved) : null),
    };
    const idStore = new Map<string, DelegateIdRecord>();
    const ids = {
      saveId: async (id: string, rec: DelegateIdRecord) => void idStore.set(id, { ...rec }),
      readId: async (id: string) => idStore.get(id) ?? null,
    };

    const s1 = setup({ persist, ids });
    const fgP = s1.tool('delegate', { agent: 'general-purpose', description: '检查构建产物', prompt: 'check build', run_in_background: false }, 'toolu_fg_orig');
    await until(() => s1.calls.length === 1);
    s1.calls[0]!.o.onSession?.('sess-fg-1');
    await s1.jobs.flushPersist();

    s1.jobs.abortAll();
    const fgRes = await fgP;
    expect(fgRes.isError).toBeUndefined();
    expect(text(fgRes)).toBe('委派因服务重启暂停，重启后会在后台续跑，完成后通知。');
    expect(saved.jobs[0]).toMatchObject({ toolUseId: 'toolu_fg_orig', description: '检查构建产物', background: false, state: 'running' });

    // 第一次重启恢复为后台续跑后，落盘应记录 wasForeground: true；续跑完成后通知与结果都注明原前台调用
    const s2 = setup({
      persist,
      ids,
      resolveResumeCtx: async () => makeCtx(),
    });
    await until(() => s2.calls.length === 1);
    await s2.jobs.flushPersist();
    expect(saved.jobs[0]).toMatchObject({ background: true, wasForeground: true });

    s2.calls[0]!.finish('构建检查全部通过');
    await until(() => s2.finished.length === 1);
    const n = s2.finished[0]!;
    expect(n.toolUseId).toBe('toolu_fg_orig');
    expect(n.description).toContain('检查构建产物');
    expect(n.description).toContain('toolu_fg_orig');
    expect(n.description).toContain('原前台委派');
    const wire = formatDelegateNotification(n);
    expect(wire).toContain('tool_use_id: toolu_fg_orig');
    expect(wire).toContain('检查构建产物');
    expect(wire).toContain('原前台委派');
    const full = text(await s2.tool('delegate_result', { result_id: n.resultId! }));
    expect(full).toContain('原前台委派续跑结果');
    expect(full).toContain('检查构建产物');
    expect(full).toContain('toolu_fg_orig');
    expect(full).toContain('构建检查全部通过');
  });

  it('通知经 shared 的 format / parse 往返', async () => {
    const s = setup();
    await s.bg();
    await until(() => s.calls.length === 1);
    s.calls[0]!.finish('第一行\n第二行');
    await until(() => s.finished.length === 1);
    const wire = formatDelegateNotification(s.finished[0]!);
    expect(wire).not.toContain('第一行');
    expect(wire).toContain('delegate_result');
    expect(parseDelegateNotification(wire)).toEqual({ ...s.finished[0], result: '' });
    // 标签不带品牌名；旧版本写进记录的标签照样解析
    expect(wire.startsWith('<delegate-notification>\n')).toBe(true);
    const legacy = wire.replace('<delegate-notification>', '<cosyee-delegate-notification>').replace('</delegate-notification>', '</cosyee-delegate-notification>');
    expect(parseDelegateNotification(legacy)).toEqual({ ...s.finished[0], result: '' });
    expect(parseDelegateNotification(wire.replace('</delegate-notification>', '</cosyee-delegate-notification>'))).toBeNull();
  });

  it('会话账号绑定：新会话随 onSession 落盘 accountId，续接时传回原 accountId（旧记录缺失视为 default）', async () => {
    const savedIds = new Map<string, DelegateIdRecord>();
    const calls: BackendRunOptions[] = [];
    const run = vi.fn(async (o: BackendRunOptions): Promise<BackendResult> => {
      calls.push(o);
      const sid = o.sessionId ?? 'backend-s1';
      const acc = o.accountId ?? 'acc22222';
      o.onSession?.(sid, acc);
      return { stopReason: 'end_turn', response: 'ok', sessionId: sid, accountId: acc, toolCalls: 0 };
    });
    const jobs = new DelegateJobs({
      run,
      git: noGit,
      ids: {
        saveId: async (id, rec) => { savedIds.set(id, { ...rec }); },
        readId: async (id) => savedIds.get(id) ?? null,
      },
    });
    const ctx = makeCtx();
    // 1) 新会话落盘 accountId
    const r1 = await jobs.callTool('delegate', { agent: 'general-purpose', description: 'd', prompt: 'p1', run_in_background: false }, ctx, 't1', new AbortController().signal);
    const cid = /conversation_id: (dlg_[0-9a-f]{24})/.exec(r1.content[0].text)![1]!;
    expect(savedIds.get(cid)?.accountId).toBe('acc22222');
    expect(calls[0]!.accountId).toBeUndefined();

    // 2) 续接时传回原 accountId
    await jobs.callTool('delegate', { description: 'd2', prompt: 'p2', conversation_id: cid, run_in_background: false }, ctx, 't2', new AbortController().signal);
    expect(calls[1]!.accountId).toBe('acc22222');

    // 3) 旧记录缺失 accountId 时视为 'default'
    const oldCid = `dlg_${'9'.repeat(24)}`;
    savedIds.set(oldCid, { backend: 'agy', sessionId: 'old-sess', agent: 'general-purpose', cwd: '/work', createdAt: 1 });
    await jobs.callTool('delegate', { description: 'old', prompt: 'p3', conversation_id: oldCid, run_in_background: false }, ctx, 't3', new AbortController().signal);
    expect(calls[2]!.accountId).toBe('default');
  });

  it('用量页脚：只有轮内估算点（output=0）就中途停止时说明未结算；同 id 非估算点替换后正常显示数字', async () => {
    // 1) 只有估算点，中途 delegate_stop → 不写 output_tokens: 0，而写未结算说明
    const s1 = setup();
    await s1.bg();
    const id1 = s1.jobs.list()[0]!.conversationId;
    await until(() => s1.calls.length === 1);
    s1.calls[0]!.o.onUsage?.({ id: 'u1', turn: 1, input: 1200, create: 0, read: 0, rate: 0, output: 0, estimated: true }, null);
    const stoppedText = text(await s1.tool('delegate_stop', { conversation_id: id1 }));
    expect(stoppedText).toContain('input_tokens: 1200');
    expect(stoppedText).not.toContain('output_tokens: 0');
    expect(stoppedText).toContain('output_tokens: not reported yet (this backend reports output only when a turn finishes)');

    // 2) 估算点被同 id 非估算点替换（output > 0）→ 正常显示数字
    const s2 = setup();
    await s2.bg();
    await until(() => s2.calls.length === 1);
    s2.calls[0]!.o.onUsage?.({ id: 'u1', turn: 1, input: 1200, create: 0, read: 0, rate: 0, output: 0, estimated: true }, null);
    s2.calls[0]!.o.onUsage?.({ id: 'u1', turn: 1, input: 800, create: 0, read: 400, rate: 33.3, output: 320 }, null);
    s2.calls[0]!.finish('完成');
    await until(() => s2.finished.length === 1);
    expect(s2.finished[0]!.result).toContain('output_tokens: 320');
    expect(s2.finished[0]!.result).not.toContain('not reported yet');

    // 3) 估算点被同 id 非估算点替换（即使 output 仍为 0）→ 已定稿，正常显示 output_tokens: 0
    const s3 = setup();
    await s3.bg();
    await until(() => s3.calls.length === 1);
    s3.calls[0]!.o.onUsage?.({ id: 'u1', turn: 1, input: 500, create: 0, read: 0, rate: 0, output: 0, estimated: true }, null);
    s3.calls[0]!.o.onUsage?.({ id: 'u1', turn: 1, input: 500, create: 0, read: 0, rate: 0, output: 0 }, null);
    s3.calls[0]!.finish('完成');
    await until(() => s3.finished.length === 1);
    expect(s3.finished[0]!.result).toContain('output_tokens: 0');
    expect(s3.finished[0]!.result).not.toContain('not reported yet');
  });
});

describe('AcpProgress', () => {
  const chunk = (text: string) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  const call = (id: string, extra: Json = {}) => ({ sessionUpdate: 'tool_call', toolCallId: id, name: 'run_command', rawInput: { cmd: 'ls' }, status: 'in_progress', ...extra });
  const upd = (id: string, extra: Json) => ({ sessionUpdate: 'tool_call_update', toolCallId: id, ...extra });

  it('文字流：首块开 message，工具调用切段，finish 关块', () => {
    const p = new AcpProgress('P', 'gemini-x');
    const a = p.push(chunk('he'));
    expect(a.map((e) => e.event.type)).toEqual(['message_start', 'content_block_start', 'content_block_delta']);
    const t = p.push(call('c1'));
    expect(t[0]).toMatchObject({ api_message_id: 'agy-P-t0', event: { type: 'content_block_stop' } });
    const f = p.finish();
    expect(f[0]).toMatchObject({ type: 'user', parent_tool_use_id: 'P' });
    expect(p.finish()).toEqual([]);
  });

  it('tool_use / tool_result 各只发一次；failed -> is_error', () => {
    const p = new AcpProgress('P');
    expect(p.push(call('c1'))).toHaveLength(1);
    expect(p.push(upd('c1', { status: 'in_progress' }))).toEqual([]);
    const done = p.push(upd('c1', { status: 'completed', rawOutput: 'out' }));
    expect(done[0].message.content[0]).toMatchObject({ content: 'out', is_error: false });
    expect(p.push(upd('c1', { status: 'completed', rawOutput: 'again' }))).toEqual([]);
  });

  // 实测 CodeBuddy 2.187.0：先发空参数的 tool_call，再流式补半截参数，参数齐了重发同 id 的 tool_call（pending）
  const META = (extra: Json = {}) => ({ _meta: { 'codebuddy.ai/toolName': 'Read', ...extra } });
  const cbStart = (id: string, title = 'Read') => ({ sessionUpdate: 'tool_call', toolCallId: id, title, kind: 'other', status: 'in_progress', input: {}, rawInput: {}, _meta: { 'codebuddy.ai/toolName': title } });
  const uses = (evs: Json[]) => evs.filter((e) => e.type === 'assistant').map((e) => e.message.content[0]);

  it('CodeBuddy：参数流式补齐后才发 tool_use，带完整参数和工具名', () => {
    const p = new AcpProgress('P');
    expect(p.push(cbStart('r1'))).toEqual([]);
    expect(p.push(upd('r1', { rawInput: { file_path: 'c:\Users\dane' }, ...META() }))).toEqual([]);
    expect(p.push(upd('r1', { rawInput: { file_path: 'c:\w\hello.txt' }, ...META() }))).toEqual([]);
    const ann = p.push({
      sessionUpdate: 'tool_call',
      toolCallId: 'r1',
      status: 'pending',
      rawInput: { file_path: 'c:\w\hello.txt' },
      title: 'Read c:\w\hello.txt',
      kind: 'read',
      ...META({ 'codebuddy.ai/toolArgumentsComplete': true }),
    });
    expect(uses(ann)).toEqual([{ type: 'tool_use', id: 'agy_P_r1', name: 'Read', input: { file_path: 'c:\w\hello.txt' } }]);
    const done = p.push(upd('r1', { status: 'completed', rawOutput: { type: 'text', text: '   1→hello' } }));
    expect(done[0].message.content[0]).toMatchObject({ tool_use_id: 'agy_P_r1', content: '   1→hello', is_error: false });
  });

  it('CodeBuddy：并行两个工具，第二个开始时补发第一个；完成事件直接带出 tool_use 与结果', () => {
    const p = new AcpProgress('P');
    p.push(cbStart('b1', 'Bash'));
    p.push(upd('b1', { rawInput: { command: 'git status' } }));
    const second = p.push(cbStart('g1', 'Grep'));
    expect(uses(second)).toEqual([{ type: 'tool_use', id: 'agy_P_b1', name: 'Bash', input: { command: 'git status' } }]);
    p.push(upd('g1', { rawInput: { pattern: 'needle' } }));
    const done = p.push(upd('g1', { status: 'completed', rawOutput: { type: 'text', text: 'a.ts:1' } }));
    expect(done.map((e) => e.type)).toEqual(['assistant', 'user']);
    expect(uses(done)[0]).toMatchObject({ id: 'agy_P_g1', input: { pattern: 'needle' } });
  });

  it('等参数的工具：出现文字时先补发；finish 补发后再标已中断', () => {
    const p = new AcpProgress('P');
    p.push(cbStart('r1'));
    p.push(upd('r1', { rawInput: { file_path: 'a.txt' } }));
    const t = p.push(chunk('好'));
    expect(t[0]).toMatchObject({ type: 'assistant', message: { content: [{ id: 'agy_P_r1', input: { file_path: 'a.txt' } }] } });
    expect(t[1].event.type).toBe('message_start');

    const q = new AcpProgress('Q');
    q.push(cbStart('x1'));
    const f = q.finish();
    expect(f.map((e) => e.type)).toEqual(['assistant', 'user']);
    expect(f[1].message.content[0]).toMatchObject({ content: '已中断', is_error: true });
  });
});
