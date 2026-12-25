import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { SyncedMcp } from './delegate/mcpSync.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AGY_TOOL_GUARD_HOOK_NAME,
  AGY_TOOL_GUARD_SCRIPT_NAME,
  ensureAgyToolGuard,
  mergeAgyHooksJson,
} from './accounts/agy-env.js';
import { AGY_DELEGATE_SYSTEM_PROMPT } from './accounts/agy-prompt.js';
import { AGY_TOOL_GUARD_SCRIPT } from './accounts/agy-tool-guard-script.js';
import { setBrowserCallerReleaser } from './browser/caller.js';
import { AcpPool, type AcpPoolOptions, type AcpRunOptions, AgyBackend } from './delegate/acp.js';
import { AGY_NOT_LOGGED_IN } from './delegate/agy.js';
import {
  AcpBackend,
  type AcpCompactContext,
  type AcpFlavor,
  describeRejectedTool,
  isRejectedPermission,
  MAX_REJECTED_CONTINUES,
  REJECTED_TOOL_OUTPUT,
  rejectedContinuePrompt,
} from './delegate/acpPool.js';
import { agyAcpFlavor } from './delegate/agyAcp.js';
import { agyModelNotReady, agyModelNotReadyPrefix, agyQuotaError, agyUpstreamError } from './delegate/parse/agy.js';
import { BackendError } from './delegate/backend.js';
import { AcpTranslatePools } from './translate/acpRunner.js';
import type { TranslateRun } from './translate/engine.js';
import { CodeBuddyBackend, codebuddyAcpFlavor } from './delegate/codebuddyAcp.js';
import { KIRO_COMPACT_METHOD, KiroCliBackend, kirocliAcpFlavor } from './delegate/kirocliAcp.js';

type Json = Record<string, any>;
type Reply = { result: Json } | { error: Json } | 'none' | undefined;
type Handler = (m: Json, c: FakeChild) => Reply;

interface FakeChild extends EventEmitter {
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: Writable;
  pid: number;
  /** 收到的全部消息（已解析） */
  msgs: Json[];
  /** 收到的 prompt 请求（用于手动放行） */
  prompts: Json[];
  send(o: Json): void;
  reply(id: number, result: Json): void;
  update(sessionId: string, update: Json): void;
  methods(): string[];
}

/** 假 ACP agent：拦截 stdin 的每行 JSON，用 handler 回复（返回 'none' 表示不回复，undefined 走默认回复） */
function harness(opts: AcpPoolOptions = {}, handler: Handler = () => undefined) {
  const children: FakeChild[] = [];
  let sessionCounter = 0;
  const kill = vi.fn((pid: number) => { children.find(c => c.pid === pid)?.emit('close', 0); });
  const spawn = vi.fn(() => {
    const c = new EventEmitter() as FakeChild;
    c.stdout = new PassThrough();
    c.stderr = new PassThrough();
    c.pid = 1000 + children.length;
    c.msgs = [];
    c.prompts = [];
    c.send = (o) => void c.stdout.write(JSON.stringify(o) + '\n');
    c.reply = (id, result) => c.send({ jsonrpc: '2.0', id, result });
    c.update = (sessionId, update) => c.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
    c.methods = () => c.msgs.filter((m) => m.method).map((m) => m.method);
    let buf = '';
    c.stdin = new Writable({
      write(chunk, _enc, cb) {
        buf += chunk.toString();
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const text = buf.slice(0, i);
          buf = buf.slice(i + 1);
          const m = JSON.parse(text);
          c.msgs.push(m);
          if (m.method === 'session/prompt') c.prompts.push(m);
          if (m.method === undefined) continue; // 客户端对 agent 请求的回复
          const r = handler(m, c);
          if (r === 'none' || m.id === undefined) continue;
          if (r && 'error' in r) c.send({ jsonrpc: '2.0', id: m.id, error: r.error });
          else if (r) c.reply(m.id, r.result);
          else if (m.method === 'session/new') c.reply(m.id, { sessionId: `s${++sessionCounter}` });
          else if (m.method === 'session/prompt') c.reply(m.id, { stopReason: 'end_turn' });
          else c.reply(m.id, {});
        }
        cb();
      },
    });
    children.push(c);
    return c;
  }) as any;
  const pool = new AcpPool({ spawn, kill, firstUpdateMs: 10_000, cancelGraceMs: 10_000, ...opts });
  const all = (method: string) => children.flatMap((c) => c.msgs.filter((m) => m.method === method));
  return { pool, spawn, kill, children, all };
}

const pools: AcpPool[] = [];
afterEach(() => {
  for (const p of pools.splice(0)) p.dispose();
});
function h(opts?: AcpPoolOptions, handler?: Handler) {
  const x = harness(opts, handler);
  pools.push(x.pool);
  return x;
}

function runOpts(over: Partial<AcpRunOptions> = {}): AcpRunOptions {
  return { agyPath: 'agy', cwd: process.cwd(), prompt: '做点事', signal: new AbortController().signal, ...over };
}

async function until(cond: () => boolean, ms = 2000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('until 超时');
    await new Promise((r) => setTimeout(r, 2));
  }
}
const tick = () => new Promise((r) => setTimeout(r, 10));

describe('ACP 执行代次', () => {
  it.each([undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 'throw'])('注入返回 %s 时不启动、不读模型', async value => {
    const { pool, spawn } = h({ executionGeneration: () => {
      if (typeof value === 'string') throw new Error('private');
      return value;
    } });
    const options = { binPath: 'agy', cwd: process.cwd() };
    pool.prewarm('agy', options.cwd);
    await expect(pool.run(runOpts())).rejects.toThrow('账号已失效');
    await expect(pool.models(options)).rejects.toThrow('账号已失效');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('显式旧代在启动前拒绝，同代可正常复用', async () => {
    const { pool, spawn } = h({ executionGeneration: () => 2 });
    const account = { id: 'default', dir: null, generation: 1 };
    await expect(pool.run(runOpts({ account }))).rejects.toThrow('失效');
    expect(spawn).not.toHaveBeenCalled();
    account.generation++;
    await pool.run(runOpts({ account }));
    await pool.run(runOpts({ account }));
    expect(spawn).toHaveBeenCalledOnce();
  });

  it('队首失效或取消不阻塞随后合法请求，同代目录冲突不能复用', async () => {
    let generation: number | undefined = 1;
    let delay = true;
    const { pool, all, children, spawn } = h({
      executionGeneration: () => generation, maxPromptsPerProc: 1, maxProcsPerCwd: 1,
    }, (m) => {
      if (m.method === 'session/prompt' && delay) {
        return 'none';
      }
    });
    const active = pool.run(runOpts());
    await until(() => all('session/prompt').length === 1);
    const stale = expect(pool.run(runOpts())).rejects.toThrow('账号已失效');
    const cancel = new AbortController();
    const cancelled = expect(pool.run(runOpts({ signal: cancel.signal }))).rejects.toThrow('取消');
    cancel.abort();
    await cancelled;
    generation = undefined;
    await expect(pool.run(runOpts())).rejects.toThrow('账号已失效');
    generation = 2;
    const current = pool.run(runOpts());
    await until(() => all('session/prompt').length === 2);
    const next = pool.run(runOpts());
    expect(pool.runningCount()).toBe(4);
    delay = false;
    const fresh = children[1]!;
    fresh.reply(fresh.prompts[0]!.id, { stopReason: 'end_turn' });
    await Promise.all([stale, current, next]);
    const child = children[0]!;
    child.reply(child.prompts[0]!.id, { stopReason: 'end_turn' });
    await active;
    const other = { id: 'default', generation, dir: os.tmpdir() };
    await expect(pool.run(runOpts({ account: other }))).rejects.toThrow('账号已失效');
    expect(all('session/prompt')).toHaveLength(3);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(pool.runningCount()).toBe(0);
  });

  it.each([true, false])('旧 waiter 不能随重登跨代，新请求先到=%s', async early => {
    let generation = 1;
    const { pool, children, all, spawn, kill } = h({
      executionGeneration: () => generation, maxPromptsPerProc: 1, maxProcsPerCwd: 1,
    }, (m, c) => {
      if (m.method === 'session/prompt' && generation === 1) {
        expect(c.prompts).toHaveLength(1);
        return 'none';
      }
    });
    kill.mockImplementation(() => {});
    const first = pool.run(runOpts());
    await until(() => all('session/prompt').length === 1);
    const waiting = expect(pool.run(runOpts())).rejects.toThrow('账号已失效');
    expect(pool.runningCount()).toBe(2);
    generation++;
    if (early) await pool.run(runOpts());
    expect(kill).not.toHaveBeenCalled();
    const child = children[0]!;
    child.reply(child.prompts[0]!.id, { stopReason: 'end_turn' });
    expect((await first).stopReason).toBe('end_turn');
    await waiting;
    expect(spawn).toHaveBeenCalledTimes(early ? 2 : 1);
    expect(pool.stats().processes).toBe(early ? 2 : 1);
    child.emit('close', 0);
    if (!early) await pool.run(runOpts());
    expect(all('session/prompt')).toHaveLength(2);
    expect(pool.stats().processes).toBe(1);
    expect(pool.runningCount()).toBe(0);
    children[1]!.emit('close', 0);
  });

  it.each(['session/new', 'session/load', 'onSession'])('%s 等待或回调中失效，不发送正文', async phase => {
    let generation: number | undefined = 1;
    const { pool, all, children } = h({ executionGeneration: () => generation },
      m => m.method === phase ? 'none' : undefined);
    const pending = pool.run(runOpts({
      sessionId: phase === 'session/load' ? 'saved' : undefined,
      onSession: () => { if (phase === 'onSession') generation = undefined; },
    }));
    if (phase !== 'onSession') {
      await until(() => !!all(phase).length);
      generation = 2;
      children[0]!.reply(all(phase)[0]!.id, { sessionId: 'saved' });
    }
    await expect(pending).rejects.toThrow('失效');
    expect(all('session/prompt')).toHaveLength(0);
    expect(pool.runningCount()).toBe(0);
  });

  it('崩溃后重试仍使用原代次，不新建另一代进程', async () => {
    let generation = 1;
    const { pool, spawn, all, children } = h({ executionGeneration: () => generation },
      m => m.method === 'session/prompt' ? 'none' : undefined);
    const pending = pool.run(runOpts());
    await until(() => !!all('session/prompt').length);
    generation++;
    children[0]!.emit('close', 1);
    await expect(pending).rejects.toThrow('失效');
    expect(spawn).toHaveBeenCalledOnce();
  });

  it('等待模型时换代不允许继续发送', async () => {
    let generation = 1;
    const { pool, all, children } = h({ executionGeneration: () => generation },
      m => m.method === 'session/new' ? 'none' : undefined);
    const pending = pool.models({ binPath: 'agy', cwd: process.cwd() });
    await until(() => !!all('session/new').length);
    generation++;
    children[0]!.reply(all('session/new')[0]!.id, { sessionId: 's' });
    await expect(pending).rejects.toThrow('失效');
    expect(all('session/prompt')).toHaveLength(0);
    expect(pool.runningCount()).toBe(0);
  });

  it('只有进程身份校验时也复核发送窗口', async () => {
    let valid = true;
    const { pool, all } = h({ captureAccount: () => () => valid });
    await expect(pool.run(runOpts({ onSession: () => { valid = false; } }))).rejects.toThrow('失效');
    expect(all('session/prompt')).toHaveLength(0);
  });
});

describe('AcpPool 基本流程', () => {
  it('同步的 MCP：stdio 恒传，http / sse 只传 initialize 声明支持的；session/load 同样带上', async () => {
    const mcpServers: SyncedMcp[] = [
      { name: 'loc', type: 'stdio', command: 'node', args: ['a'], env: { K: 'v' } },
      { name: 'web', type: 'http', url: 'https://x/mcp', headers: { H: '1' } },
      { name: 'old', type: 'sse', url: 'https://x/sse', headers: {} },
    ];
    const { pool, children, all } = h({}, (m) =>
      m.method === 'initialize' ? { result: { agentCapabilities: { mcpCapabilities: { http: true } } } } : undefined,
    );
    const r = await pool.run(runOpts({ mcpServers }));
    const expected = [
      { name: 'loc', command: 'node', args: ['a'], env: [{ name: 'K', value: 'v' }] },
      { type: 'http', name: 'web', url: 'https://x/mcp', headers: [{ name: 'H', value: '1' }] },
    ];
    expect(all('session/new')[0].params.mcpServers).toEqual(expected);
    pool.stopAll();
    await pool.run(runOpts({ sessionId: r.sessionId, mcpServers }));
    expect(children.at(-1)!.msgs.find((m) => m.method === 'session/load')!.params.mcpServers).toEqual(expected);
  });

  it('冷启动：initialize -> session/new -> session/prompt，汇总结果；systemPrompt 只进 session/new', async () => {
    const { pool, children } = h({}, (m, c) => {
      if (m.method !== 'session/prompt') return undefined;
      const sid = m.params.sessionId;
      c.update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你' } });
      c.update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好' } });
      c.update(sid, { sessionUpdate: 'tool_call', toolCallId: 't1', name: 'x', status: 'in_progress' });
      c.update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
      c.update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
      c.update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'failed' });
      c.update(sid, { sessionUpdate: 'usage_update' });
      return { result: { stopReason: 'end_turn', usage: { inputTokens: 3, outputTokens: 4 } } };
    });
    const seen: string[] = [];
    const r = await pool.run(runOpts({ systemPrompt: 'SYS', onUpdate: (u) => void seen.push(u.sessionUpdate) }));
    // 工具调用后没有新文字，回退为全部文字
    expect(r).toEqual({ stopReason: 'end_turn', response: '你好', sessionId: 's1', accountId: 'default', usage: { inputTokens: 3, outputTokens: 4 }, toolCalls: 2 });
    expect(seen).toHaveLength(7);
    expect(children[0].methods()).toEqual(['initialize', 'session/new', 'session/prompt']);
    expect(children[0].msgs[1].params).toEqual({
      cwd: process.cwd(),
      mcpServers: [],
      _meta: { antigravity: { systemPrompt: { append: `${AGY_DELEGATE_SYSTEM_PROMPT}\n\nSYS` } } },
    });
    expect(children[0].msgs[2].params).toEqual({ sessionId: 's1', prompt: [{ type: 'text', text: '做点事' }] });
    expect(pool.stats()).toEqual({ processes: 1, sessions: 1, busy: 0 });
  });

  it('结果文字：只取最后一个 tool_call/tool_call_update 之后的文字；若为空回退全部文字', async () => {
    const { pool } = h({}, (m, c) => {
      if (m.method !== 'session/prompt') return undefined;
      const sid = m.params.sessionId;
      c.update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '思考过程' } });
      c.update(sid, { sessionUpdate: 'tool_call', toolCallId: 't1', name: 'read', status: 'in_progress' });
      c.update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '中间文字' } });
      c.update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
      c.update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '最终' } });
      c.update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '结论' } });
      return { result: { stopReason: 'end_turn' } };
    });
    const r = await pool.run(runOpts());
    expect(r.response).toBe('最终结论');
  });

  it('onUpdate 抛错被吞掉', async () => {
    const { pool } = h({}, (m, c) => {
      if (m.method === 'session/prompt') c.update(m.params.sessionId, { sessionUpdate: 'plan' });
      return undefined;
    });
    const r = await pool.run(runOpts({ onUpdate: () => { throw new Error('x'); } }));
    expect(r.stopReason).toBe('end_turn');
  });

  it('热复用：同 cwd 不再 spawn / initialize；不同 cwd 新进程', async () => {
    const { pool, spawn, all } = h();
    await pool.run(runOpts());
    await pool.run(runOpts());
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(all('initialize')).toHaveLength(1);
    expect(all('session/new')).toHaveLength(2);
    await pool.run(runOpts({ cwd: process.cwd() + '-other' }));
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(pool.stats().processes).toBe(2);
  });

  it('并发冷启动只 spawn / initialize 一次', async () => {
    const { pool, spawn, all } = h({ maxPromptsPerProc: 2 });
    const [a, b] = await Promise.all([pool.run(runOpts()), pool.run(runOpts())]);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(all('initialize')).toHaveLength(1);
    expect(new Set([a.sessionId, b.sessionId]).size).toBe(2);
  });
});

describe('并发、扩容与排队', () => {
  it('单进程内 2 个 prompt 并发执行；超过单进程上限扩容第 2 个进程；超过进程上限 FIFO 排队', async () => {
    const { pool, spawn, children } = h({ maxPromptsPerProc: 2, maxProcsPerCwd: 2 }, (m) =>
      m.method === 'session/prompt' ? 'none' : undefined,
    );
    const p1 = pool.run(runOpts({ prompt: '1' }));
    const p2 = pool.run(runOpts({ prompt: '2' }));
    await until(() => children[0]?.prompts.length === 2);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(pool.stats()).toEqual({ processes: 1, sessions: 2, busy: 2 });

    // 第 3 个超出单进程上限 -> 扩容第 2 个进程
    const p3 = pool.run(runOpts({ prompt: '3' }));
    const p4 = pool.run(runOpts({ prompt: '4' }));
    await until(() => children[1]?.prompts.length === 2);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(pool.stats()).toEqual({ processes: 2, sessions: 4, busy: 4 });

    // 第 5、6 个超出进程上限 -> 排队等待
    const order: string[] = [];
    const p5 = pool.run(runOpts({ prompt: '5' })).then((r) => { order.push('5'); return r; });
    const ab6 = new AbortController();
    const p6 = pool.run(runOpts({ prompt: '6', signal: ab6.signal })).catch((e) => e);
    const p7 = pool.run(runOpts({ prompt: '7' })).then((r) => { order.push('7'); return r; });
    await tick();
    expect(spawn).toHaveBeenCalledTimes(2);

    // 取消排队中的 p6：立刻离开队列，不占槽位也不报错噪音
    ab6.abort();
    expect((await p6).message).toBe('已取消');

    // 放行 p1 -> p5 拿到空位；放行 p2 -> p7 拿到空位
    children[0].reply(children[0].prompts[0].id, { stopReason: 'end_turn' });
    await until(() => children[0].prompts.length === 3);
    expect(children[0].prompts[2].params.prompt[0].text).toBe('5');

    children[0].reply(children[0].prompts[1].id, { stopReason: 'end_turn' });
    await until(() => children[0].prompts.length === 4);
    expect(children[0].prompts[3].params.prompt[0].text).toBe('7');

    // 全部放行
    children[0].reply(children[0].prompts[2].id, { stopReason: 'end_turn' });
    children[0].reply(children[0].prompts[3].id, { stopReason: 'end_turn' });
    children[1].reply(children[1].prompts[0].id, { stopReason: 'end_turn' });
    children[1].reply(children[1].prompts[1].id, { stopReason: 'end_turn' });
    await Promise.all([p1, p2, p3, p4, p5, p7]);
    expect(order).toEqual(['5', '7']);
    expect(pool.stats().busy).toBe(0);
  });

  it('续聊优先用原进程，原进程满槽时切到其它空闲进程并 session/load', async () => {
    const { pool, children, all } = h({ maxPromptsPerProc: 1, maxProcsPerCwd: 2 }, (m) =>
      m.method === 'session/prompt' && m.params.prompt[0].text === 'hold' ? 'none' : undefined,
    );
    const r1 = await pool.run(runOpts({ prompt: 'first' }));
    // 占满 proc 0
    const blocker = pool.run(runOpts({ prompt: 'hold' }));
    await until(() => children[0].prompts.length === 2);
    // 续聊 r1：proc 0 满槽，扩容到 proc 1 并 load
    const r2 = await pool.run(runOpts({ sessionId: r1.sessionId, prompt: 'continue' }));
    expect(r2.sessionId).toBe(r1.sessionId);
    expect(children).toHaveLength(2);
    expect(all('session/load')).toHaveLength(1);
    expect(all('session/load')[0].params.sessionId).toBe(r1.sessionId);
    // session/load 不带 systemPrompt
    expect(all('session/load')[0].params._meta).toBeUndefined();

    children[0].reply(children[0].prompts[1].id, { stopReason: 'end_turn' });
    await blocker;
  });
});

describe('会话选择', () => {
  it('表里有 -> 不 load；表里没有 -> 先 load 再 prompt，回放不转发', async () => {
    const { pool, all, children } = h({}, (m, c) => {
      if (m.method === 'session/load') {
        c.update(m.params.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '旧' } });
        c.update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '旧回复' } });
      }
      if (m.method === 'session/prompt') c.update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '新' } });
      return undefined;
    });
    const r1 = await pool.run(runOpts());
    await pool.run(runOpts({ sessionId: r1.sessionId }));
    expect(all('session/load')).toHaveLength(0);

    const seen: Json[] = [];
    const r = await pool.run(runOpts({ sessionId: 'old-1', onUpdate: (u) => void seen.push(u) }));
    expect(r.sessionId).toBe('old-1');
    expect(r.response).toBe('新');
    expect(seen).toHaveLength(1);
    const ms = children[0].methods();
    expect(ms.slice(-2)).toEqual(['session/load', 'session/prompt']);
    expect(all('session/load')[0].params).toMatchObject({ sessionId: 'old-1', mcpServers: [] });
  });

  it('冷启动模型未就绪（plan model not specified）-> close + load 后重试一次', async () => {
    let n = 0;
    const { pool, all } = h({}, (m, c) => {
      if (m.method !== 'session/prompt') return undefined;
      if (n++ === 0) c.update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ failed to construct executor: plan model not specified; you must specify a valid model' } });
      else c.update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } });
      return undefined;
    });
    const r = await pool.run(runOpts());
    expect(r).toMatchObject({ stopReason: 'end_turn', response: 'OK', sessionId: 's1' });
    expect(all('session/close')).toHaveLength(1);
    expect(all('session/load').map((m) => m.params.sessionId)).toEqual(['s1']);
    expect(all('session/prompt')).toHaveLength(2);
    expect(pool.stats()).toEqual({ processes: 1, sessions: 1, busy: 0 });
  });

  it('load 失败 -> BackendError 带 id；会话不存在 -> 不带 id', async () => {
    const a = h({}, (m) => (m.method === 'session/load' ? { error: { code: -1, message: 'nope' } } : undefined));
    const e1 = await a.pool.run(runOpts({ sessionId: 'gone' })).catch((x) => x);
    expect(e1).toBeInstanceOf(BackendError);
    expect(e1.sessionId).toBe('gone');
    expect(e1.message).toBe('无法恢复会话 gone: nope');
    expect(a.pool.stats().sessions).toBe(0);

    const b = h({}, (m) => (m.method === 'session/load' ? { error: { code: -32602, message: 'Session not found: gone' } } : undefined));
    const e2 = await b.pool.run(runOpts({ sessionId: 'gone' })).catch((x) => x);
    expect(e2).toBeInstanceOf(BackendError);
    expect(e2.sessionId).toBeUndefined();
  });

  it('同 id 并发 -> 正在执行中', async () => {
    const { pool, children } = h({}, (m) => (m.method === 'session/prompt' && m.params.prompt[0].text === 'hang' ? 'none' : undefined));
    const r = await pool.run(runOpts());
    const a = pool.run(runOpts({ sessionId: r.sessionId, prompt: 'hang' }));
    await until(() => children[0].prompts.length === 2);
    const e = await pool.run(runOpts({ sessionId: r.sessionId })).catch((x) => x);
    expect(e).toBeInstanceOf(BackendError);
    expect(e.message).toBe('该 conversation_id 正在执行中');
    expect(e.sessionId).toBe(r.sessionId);
    children[0].reply(children[0].prompts[1].id, { stopReason: 'end_turn' });
    expect((await a).stopReason).toBe('end_turn');
    expect(pool.stats().busy).toBe(0);
  });
});

describe('模型与思考强度', () => {
  const models = {
    availableModels: ['neon-low', 'neon-high', 'orch'].map((modelId) => ({ modelId, name: modelId })),
    currentModelId: 'neon-high',
  };
  let n = 0;
  const withModels: Handler = (m) => {
    if (m.method === 'session/new') return { result: { sessionId: `m${++n}`, models } };
    if (m.method === 'session/load') return { result: { models: { ...models, currentModelId: 'neon-low' } } };
    return undefined;
  };
  const setIds = (all: (m: string) => Json[]) => all('session/set_model').map((m) => m.params.modelId);

  const warning = '⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M437: model not found';
  function modelReplies(...replies: string[]) {
    return h({}, (m, c) => {
      if (m.method !== 'session/prompt') return withModels(m, c);
      c.update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replies.shift() } });
    });
  }

  it('模型诊断只接受完整非空行，允许重复、不同编号和分块前缀', () => {
    for (const line of [warning, warning.replace('437', '12345'), 'plan model not specified']) {
      expect(agyModelNotReady(line + '\n\n' + line)).toBe(true);
      for (let i = 1; i <= line.length; i++) expect(agyModelNotReadyPrefix(line.slice(0, i))).toBe(true);
    }
    for (const text of ['', '   ', warning + ' explanation', warning.replace('437', 'x'), warning + '\n解释']) {
      expect(agyModelNotReady(text)).toBe(false);
    }
    expect(agyModelNotReadyPrefix('⚠ 注意')).toBe(false);
  });

  it('M437 重载后强制重设续接模型并成功', async () => {
    const { pool, all } = modelReplies(warning, 'OK');
    expect(await pool.run(runOpts({ sessionId: 'existing' }))).toMatchObject({ response: 'OK' });
    expect(all('session/load')).toHaveLength(2);
    expect(setIds(all)).toEqual(['neon-low']);
  });

  it('连续 M437 重载一次后抛 replyIsError', async () => {
    const { pool, all } = modelReplies(warning, warning + '\n' + warning);
    await expect(pool.run(runOpts())).rejects.toMatchObject({ replyIsError: true, message: 'Antigravity 模型配置未就绪：' + warning });
    expect(all('session/close')).toHaveLength(1);
    expect(all('session/prompt')).toHaveLength(2);
  });

  it('正常回答引用 M437 不重载', async () => {
    const response = '日志如下\n' + warning;
    const { pool, all } = modelReplies(response);
    expect(await pool.run(runOpts())).toMatchObject({ response });
    expect(all('session/load')).toHaveLength(0);
  });

  it('新会话：defaults.effort 优先于 opts.effort；一致时不发 set_model；报告实际模型', async () => {
    const { pool, all } = h({}, withModels);
    const seen: unknown[] = [];
    const onModel = (m: unknown) => void seen.push(m);
    await pool.run(runOpts({ defaults: { model: 'neon', effort: 'high' }, effort: 'low', onModel }));
    expect(setIds(all)).toEqual([]);
    await pool.run(runOpts({ defaults: { model: null, effort: null }, effort: 'low', onModel }));
    await pool.run(runOpts({ defaults: { model: 'orch', effort: 'low' }, onModel }));
    await pool.run(runOpts({ onModel }));
    expect(setIds(all)).toEqual(['neon-low', 'orch']);
    expect(seen).toEqual([
      { model: 'neon', effort: 'high' },
      { model: 'neon', effort: 'low' },
      { model: 'orch', effort: null },
      { model: 'neon', effort: 'high' },
    ]);
  });

  it('续聊沿用原来的模型，默认设置和 effort 不介入', async () => {
    const { pool, all } = h({}, withModels);
    const seen: unknown[] = [];
    await pool.run(runOpts({ sessionId: 'old-session', defaults: { model: 'orch', effort: 'high' }, effort: 'high', onModel: (m) => void seen.push(m) }));
    expect(setIds(all)).toEqual([]);
    expect(seen).toEqual([{ model: 'neon', effort: 'low' }]);
  });

  it('models()：开临时会话读取并关闭，之后走缓存，refresh 重新读', async () => {
    const { pool, all } = h({}, withModels);
    const list = await pool.models({ agyPath: 'agy', cwd: process.cwd() });
    expect(list.models.map((m) => [m.value, m.efforts])).toEqual([['neon', ['low', 'high']], ['orch', []]]);
    expect(list.current).toEqual({ model: 'neon', effort: 'high' });
    expect(all('session/close')).toHaveLength(1);
    await pool.models({ agyPath: 'agy', cwd: process.cwd() + '-other' });
    expect(all('session/new')).toHaveLength(1);
    await pool.models({ agyPath: 'agy', cwd: process.cwd(), refresh: true });
    expect(all('session/new')).toHaveLength(2);
    expect(pool.stats().sessions).toBe(0);
  });

  it('models()：冷启动列表为空会重试，一直空则报错且不缓存', async () => {
    let k = 0;
    const a = h({ modelsRetryMs: 1 }, (m) => (m.method === 'session/new' ? { result: { sessionId: `e${++k}`, models: k < 2 ? { availableModels: [] } : models } } : undefined));
    expect((await a.pool.models({ agyPath: 'agy', cwd: process.cwd() })).models).toHaveLength(2);
    const b = h({ modelsRetryMs: 1 });
    await expect(b.pool.models({ agyPath: 'agy', cwd: process.cwd() })).rejects.toThrow('没有返回模型列表');
  });
});

describe('取消', () => {
  it('进行中 abort -> 写出 session/cancel，reject 已取消，会话复位', async () => {
    const { pool, children } = h({}, (m, c) => {
      if (m.method === 'session/prompt') return 'none';
      if (m.method === 'session/cancel') c.reply(c.prompts[0].id, { stopReason: 'cancelled' });
      return undefined;
    });
    const ctl = new AbortController();
    const p = pool.run(runOpts({ signal: ctl.signal }));
    const rejected = p.catch((e) => e);
    await until(() => children[0]?.prompts.length === 1);
    ctl.abort();
    const e = await rejected;
    expect(e.message).toBe('已取消');
    expect(children[0].msgs.find((m) => m.method === 'session/cancel')?.params).toEqual({ sessionId: 's1' });
    expect(pool.stats().busy).toBe(0);
  });

  it('onSession 在 prompt 之前报告 sessionId；取消后立即同会话重 prompt 可用', async () => {
    let n = 0;
    const { pool, children } = h({}, (m, c) => {
      if (m.method === 'session/prompt') {
        if (n++ === 0) return 'none';
        return { result: { stopReason: 'end_turn' } };
      }
      if (m.method === 'session/cancel') c.reply(c.prompts[0].id, { stopReason: 'cancelled' });
      return undefined;
    });
    const sessions: string[] = [];
    const ctl = new AbortController();
    const first = pool.run(runOpts({ signal: ctl.signal, onSession: (id) => void sessions.push(id) })).catch((e) => e);
    await until(() => children[0]?.prompts.length === 1);
    expect(sessions).toEqual(['s1']);
    ctl.abort();
    expect((await first).message).toBe('已取消');
    expect(pool.stats().busy).toBe(0);

    const r = await pool.run(runOpts({ sessionId: 's1', prompt: '换个做法' }));
    expect(r).toMatchObject({ stopReason: 'end_turn', sessionId: 's1' });
    expect(children[0].methods()).not.toContain('session/load');
  });

  it('预先 abort -> 不 spawn', async () => {
    const { pool, spawn } = h();
    const ctl = new AbortController();
    ctl.abort();
    await expect(pool.run(runOpts({ signal: ctl.signal }))).rejects.toThrow('已取消');
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe('首次输出看门狗', () => {
  function stuckHandler(opts: { stuckPrompts: number; cancelReturns: boolean }) {
    let n = 0;
    return (m: Json, c: FakeChild): Reply => {
      if (m.method === 'session/prompt') {
        if (++n <= opts.stuckPrompts) return 'none';
        c.update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } });
        return undefined;
      }
      if (m.method === 'session/cancel' && opts.cancelReturns) c.reply(c.prompts[c.prompts.length - 1].id, { stopReason: 'cancelled' });
      return undefined;
    };
  }

  it('(a) 卡死 -> cancel 后 prompt 返回 -> 同进程同会话重试成功', async () => {
    const { pool, spawn, children, kill } = h({ firstUpdateMs: 40, cancelGraceMs: 200 }, stuckHandler({ stuckPrompts: 1, cancelReturns: true }));
    const r = await pool.run(runOpts());
    expect(r).toMatchObject({ response: 'ok', sessionId: 's1' });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(kill).not.toHaveBeenCalled();
    expect(children[0].methods()).toEqual(['initialize', 'session/new', 'session/prompt', 'session/cancel', 'session/prompt']);
  });

  it('(b) cancel 后也不返回 -> 杀进程、新 spawn、load、重试成功', async () => {
    const { pool, spawn, children, kill } = h({ firstUpdateMs: 40, cancelGraceMs: 40 }, stuckHandler({ stuckPrompts: 1, cancelReturns: false }));
    const r = await pool.run(runOpts());
    expect(r).toMatchObject({ response: 'ok', sessionId: 's1' });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(kill).toHaveBeenCalledWith(children[0].pid);
    expect(children[1].methods()).toEqual(['initialize', 'session/load', 'session/prompt']);
  });

  it('(c) 重试也卡死 -> BackendError 带中性提示与 sessionId', async () => {
    const { pool, spawn, kill } = h({ firstUpdateMs: 40, cancelGraceMs: 40 }, stuckHandler({ stuckPrompts: 99, cancelReturns: false }));
    const e = await pool.run(runOpts()).catch((x) => x);
    expect(e).toBeInstanceOf(BackendError);
    expect(e.sessionId).toBe('s1');
    expect(e.message).toMatch(/委派任务无响应.*conversation_id/);
    expect(e.message).not.toMatch(/Antigravity|Gemini|\bagy\b/i);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(kill).toHaveBeenCalledTimes(2);
    expect(pool.stats().processes).toBe(0);
  });
});

describe('进程异常', () => {
  it('会话建立前 close -> pending reject 含退出码与 stderr（不含 agy）；下次重新 spawn', async () => {
    const { pool, spawn, children } = h({}, (m) => (m.method === 'session/new' ? 'none' : undefined));
    const p = pool.run(runOpts()).catch((e) => e);
    await until(() => children[0]?.methods().includes('session/new'));
    children[0].stderr.write('boom\n');
    await tick();
    children[0].emit('close', 3);
    const e = await p;
    expect(e.message).toContain('退出码 3');
    expect(e.message).toContain('boom');
    expect(e.message).not.toMatch(/Antigravity|Gemini|\bagy\b/i);
    expect(pool.stats().processes).toBe(0);
    const h2 = pool.run(runOpts({ prompt: 'again' })).catch((x) => x);
    await until(() => spawn.mock.calls.length === 2);
    void h2;
  });

  it('prompt 进行中进程意外退出 -> 新进程 session/load 并加提示前缀重试一次，丢弃旧文字但累加 toolCalls', async () => {
    let promptNum = 0;
    const { pool, spawn, children } = h({}, (m, c) => {
      if (m.method !== 'session/prompt') return undefined;
      const sid = m.params.sessionId;
      if (++promptNum === 1) {
        c.update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '半截输出' } });
        c.update(sid, { sessionUpdate: 'tool_call', toolCallId: 't1', status: 'in_progress' });
        c.update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
        c.update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'failed' });
        return 'none';
      }
      c.update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't3', status: 'completed' });
      c.update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '继续完成' } });
      return { result: { stopReason: 'end_turn' } };
    });
    const p = pool.run(runOpts({ prompt: '原始任务' }));
    await until(() => children[0]?.prompts.length === 1);
    children[0].emit('close', 1);
    const r = await p;
    expect(r).toMatchObject({ stopReason: 'end_turn', response: '继续完成', sessionId: 's1', toolCalls: 3 });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(children[1].methods()).toEqual(['initialize', 'session/load', 'session/prompt']);
    expect(children[1].prompts[0].params.prompt[0].text).toBe(
      '(Your previous run of this task was interrupted because your process exited unexpectedly. Before continuing, check what has already been done, such as files changed and commands run, and do not repeat completed steps.)\n\n原始任务',
    );
  });

  it('prompt 进行中连续两次意外退出 -> BackendError 带 sessionId 与中性提示', async () => {
    const { pool, spawn, children } = h({}, (m) => (m.method === 'session/prompt' ? 'none' : undefined));
    const p = pool.run(runOpts()).catch((e) => e);
    await until(() => children[0]?.prompts.length === 1);
    children[0].emit('close', 1);
    await until(() => children[1]?.prompts.length === 1);
    children[1].stderr.write('boom\n');
    await tick();
    children[1].emit('close', 3);
    const e = await p;
    expect(e).toBeInstanceOf(BackendError);
    expect(e.sessionId).toBe('s1');
    expect(e.message).toContain('退出码 3');
    expect(e.message).toContain('boom');
    expect(e.message).not.toMatch(/Antigravity|Gemini|\bagy\b/i);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(pool.stats().processes).toBe(0);
  });

  it('进程 error 事件 -> 中性错误；stderr Authentication required -> AGY_NOT_LOGGED_IN 且不重试', async () => {
    const a = h({}, (m) => (m.method === 'initialize' ? 'none' : undefined));
    const p1 = a.pool.run(runOpts()).catch((e) => e);
    await until(() => a.children.length === 1);
    a.children[0].emit('error', new Error('ENOENT'));
    const e1 = await p1;
    expect(e1.message).toBe('无法启动委派进程: ENOENT');
    expect(e1.message).not.toMatch(/\bagy\b/i);

    const b = h({}, (m) => (m.method === 'session/prompt' ? 'none' : undefined));
    const p2 = b.pool.run(runOpts()).catch((e) => e);
    await until(() => b.children[0]?.prompts.length === 1);
    b.children[0].stderr.write('Error: Authentication required\n');
    expect((await p2).message).toBe(AGY_NOT_LOGGED_IN);
    expect(b.kill).toHaveBeenCalledWith(b.children[0].pid);
    expect(b.spawn).toHaveBeenCalledTimes(1);
  });
});

describe('排空（draining）与运行中看门狗', () => {
  it('共享进程中一个会话卡死不杀其它在跑的 prompt；排空进程不接新会话、续聊会迁移，等在跑的完成后才关闭', async () => {
    const { pool, spawn, children, kill } = h(
      { maxPromptsPerProc: 3, maxProcsPerCwd: 3, firstUpdateMs: 40, cancelGraceMs: 40 },
      (m, c) => {
        if (m.method !== 'session/prompt') return undefined;
        const text = m.params.prompt[0].text;
        if (text === 'idle-setup') return { result: { stopReason: 'end_turn' } };
        if (text === 'healthy') {
          c.update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } });
          return 'none';
        }
        if (text === 'stuck' && c === children[0]) return 'none';
        c.update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ok:${text}` } });
        return { result: { stopReason: 'end_turn' } };
      },
    );

    // 先在 proc 0 建一个空闲会话，稍后验证排空时会迁移走
    const idleSess = await pool.run(runOpts({ prompt: 'idle-setup' }));
    expect(spawn).toHaveBeenCalledTimes(1);

    // proc 0 上同时跑 healthy 和 stuck
    const pHealthy = pool.run(runOpts({ prompt: 'healthy' }));
    const pStuck = pool.run(runOpts({ prompt: 'stuck' }));

    // stuck 触发看门狗并排空 proc 0，随后在 proc 1 上 load 并完成
    const rStuck = await pStuck;
    expect(rStuck.response).toBe('ok:stuck');
    expect(spawn).toHaveBeenCalledTimes(2);
    // healthy 还在跑，proc 0 绝不能被杀
    expect(kill).not.toHaveBeenCalled();

    // 排空中的 proc 0 不接新会话
    const rNew = await pool.run(runOpts({ prompt: 'fresh' }));
    expect(rNew.response).toBe('ok:fresh');
    expect(children[0].prompts.some((p) => p.params.prompt[0].text === 'fresh')).toBe(false);
    expect(children[1].prompts.some((p) => p.params.prompt[0].text === 'fresh')).toBe(true);

    // 续聊归属在排空 proc 0 上的空闲会话 -> 在 proc 0 上 close，在 proc 1 上 load
    const rMoved = await pool.run(runOpts({ sessionId: idleSess.sessionId, prompt: 'moved' }));
    expect(rMoved.response).toBe('ok:moved');
    expect(children[0].msgs.some((m) => m.method === 'session/close' && m.params.sessionId === idleSess.sessionId)).toBe(true);
    expect(children[1].msgs.some((m) => m.method === 'session/load' && m.params.sessionId === idleSess.sessionId)).toBe(true);
    expect(kill).not.toHaveBeenCalled();

    // 放行 healthy -> proc 0 槽位归零，立刻关闭
    const healthyReq = children[0].prompts.find((p) => p.params.prompt[0].text === 'healthy')!;
    children[0].reply(healthyReq.id, { stopReason: 'end_turn' });
    const rHealthy = await pHealthy;
    expect(rHealthy.response).toBe('working');
    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith(children[0].pid);
  });

  it('调用方 abort 但 prompt 不返回 -> 排空进程并移除会话，下次同 sessionId 在新进程 session/load', async () => {
    const { pool, spawn, children, kill } = h({ cancelGraceMs: 40, maxPromptsPerProc: 2 }, (m, c) => {
      if (m.method !== 'session/prompt') return undefined;
      if (c === children[0]) {
        if (m.params.prompt[0].text === 'other') {
          c.update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'alive' } });
        }
        return 'none';
      }
      c.update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reloaded' } });
      return { result: { stopReason: 'end_turn' } };
    });

    const pOther = pool.run(runOpts({ prompt: 'other' }));
    const ctl = new AbortController();
    let abortedSid = '';
    const pAborted = pool
      .run(runOpts({ prompt: 'to-abort', signal: ctl.signal, onSession: (id) => { abortedSid = id; } }))
      .catch((e) => e);
    await until(() => children[0]?.prompts.length === 2);

    ctl.abort();
    const err = await pAborted;
    expect(err.message).toBe('已取消');
    // 另一个 prompt 还在跑，不杀 proc 0
    expect(kill).not.toHaveBeenCalled();

    // 下次用同一 sessionId -> 走新进程并 session/load
    const rNext = await pool.run(runOpts({ sessionId: abortedSid, prompt: 'continue' }));
    expect(rNext).toMatchObject({ sessionId: abortedSid, response: 'reloaded' });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(children[1].methods()).toEqual(['initialize', 'session/load', 'session/prompt']);

    // 放行 other -> proc 0 排空完成并关闭
    const otherReq = children[0].prompts.find((p) => p.params.prompt[0].text === 'other')!;
    children[0].reply(otherReq.id, { stopReason: 'end_turn' });
    expect((await pOther).response).toBe('alive');
    expect(kill).toHaveBeenCalledWith(children[0].pid);
  });

  it('运行中看门狗：无工具执行且超过 idleUpdateMs 无更新 -> 触发排空并换进程重试', async () => {
    const { pool, spawn, children, kill } = h(
      { firstUpdateMs: 500, idleUpdateMs: 50, cancelGraceMs: 30 },
      (m, c) => {
        if (m.method !== 'session/prompt') return undefined;
        if (c === children[0]) {
          // 发出首次进度后卡住
          c.update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '开始...' } });
          return 'none';
        }
        c.update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '恢复完成' } });
        return { result: { stopReason: 'end_turn' } };
      },
    );
    const r = await pool.run(runOpts());
    expect(r).toMatchObject({ response: '恢复完成', sessionId: 's1' });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(kill).toHaveBeenCalledWith(children[0].pid);
    expect(children[1].methods()).toEqual(['initialize', 'session/load', 'session/prompt']);
  });

  it('运行中看门狗：有工具执行中（未 completed/failed）时不触发', async () => {
    const { pool, spawn, children } = h(
      { firstUpdateMs: 500, idleUpdateMs: 40, cancelGraceMs: 30 },
      (m, c) => {
        if (m.method !== 'session/prompt') return undefined;
        c.update(m.params.sessionId, { sessionUpdate: 'tool_call', toolCallId: 'long-1', status: 'in_progress' });
        return 'none';
      },
    );
    const p = pool.run(runOpts());
    await until(() => children[0]?.prompts.length === 1);
    // 等待远超 idleUpdateMs 的时间，工具未结束不应触发 cancel
    await new Promise((r) => setTimeout(r, 120));
    expect(children[0].methods()).not.toContain('session/cancel');
    children[0].update('s1', { sessionUpdate: 'tool_call_update', toolCallId: 'long-1', status: 'completed' });
    children[0].update('s1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } });
    children[0].reply(children[0].prompts[0].id, { stopReason: 'end_turn' });
    const r = await p;
    expect(r).toMatchObject({ response: 'done', toolCalls: 1 });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('运行中看门狗连续两次失败 -> BackendError 带 sessionId 与中性文案', async () => {
    const { pool, spawn } = h(
      { firstUpdateMs: 500, idleUpdateMs: 40, cancelGraceMs: 30 },
      (m, c) => {
        if (m.method !== 'session/prompt') return undefined;
        c.update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } });
        return 'none';
      },
    );
    const e = await pool.run(runOpts()).catch((x) => x);
    expect(e).toBeInstanceOf(BackendError);
    expect(e.sessionId).toBe('s1');
    expect(e.message).toMatch(/委派任务无响应.*conversation_id/);
    expect(e.message).not.toMatch(/Antigravity|Gemini|\bagy\b/i);
    expect(spawn).toHaveBeenCalledTimes(2);
  });
});

describe('sweep 回收、hold 与 prewarm', () => {
  it('会话超时 -> session/close；hold 阻止进程回收，释放后回收；额外进程无会话 2min 回收', async () => {
    let t = 0;
    const { pool, kill, children, all } = h(
      { now: () => t, sessionIdleMs: 1000, extraProcessIdleMs: 2000, processIdleMs: 5000, maxPromptsPerProc: 1, maxProcsPerCwd: 2 },
      (m) => (m.method === 'session/prompt' && m.params.prompt[0].text === 'hold' ? 'none' : undefined),
    );
    const release = pool.hold('agy', process.cwd());
    const p1 = pool.run(runOpts({ prompt: 'hold' }));
    await until(() => children[0]?.prompts.length === 1);
    await pool.run(runOpts({ prompt: 'second' }));
    expect(children).toHaveLength(2);
    children[0].reply(children[0].prompts[0].id, { stopReason: 'end_turn' });
    await p1;

    // 超过 sessionIdleMs：两个会话被关闭，但 hold 阻止进程被回收
    t = 1500;
    pool.sweep();
    await until(() => all('session/close').length === 2);
    expect(pool.stats()).toEqual({ processes: 2, sessions: 0, busy: 0 });
    t = 10_000;
    pool.sweep();
    expect(kill).not.toHaveBeenCalled();
    expect(pool.stats().processes).toBe(2);

    // 释放 hold（幂等）：再次 sweep，额外进程和主进程被回收
    release();
    release();
    pool.sweep();
    expect(kill).toHaveBeenCalledTimes(2);
    expect(pool.stats().processes).toBe(0);
  });

  it('额外进程在无会话超过 extraProcessIdleMs 后回收，主进程仍保留至 processIdleMs', async () => {
    let t = 0;
    const { pool, kill, children } = h(
      { now: () => t, sessionIdleMs: 1000, extraProcessIdleMs: 2000, processIdleMs: 10_000, maxPromptsPerProc: 1, maxProcsPerCwd: 2 },
      (m) => (m.method === 'session/prompt' && m.params.prompt[0].text === 'hold' ? 'none' : undefined),
    );
    const p1 = pool.run(runOpts({ prompt: 'hold' }));
    await until(() => children[0]?.prompts.length === 1);
    await pool.run(runOpts({ prompt: 'second' }));
    children[0].reply(children[0].prompts[0].id, { stopReason: 'end_turn' });
    await p1;

    t = 1500;
    pool.sweep(); // 关闭两个会话，extra.emptySince = 1500
    expect(pool.stats().processes).toBe(2);

    t = 4000; // 4000 - 1500 = 2500 > 2000 (extraProcessIdleMs), 但 4000 < 10000 (processIdleMs)
    pool.sweep();
    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith(children[1].pid);
    expect(pool.stats().processes).toBe(1);
  });

  it('prewarm：initialize 后发送 session/new + session/close，重复调用不再触发，失败静默', async () => {
    const { pool, spawn, children, all } = h();
    pool.prewarm('agy', process.cwd());
    await until(() => all('session/close').length === 1);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(children[0].methods()).toEqual(['initialize', 'session/new', 'session/close']);
    expect(children[0].msgs[1].params).toEqual({ cwd: process.cwd(), mcpServers: [] });
    expect(children[0].msgs[2].params).toEqual({ sessionId: 's1' });
    expect(pool.stats()).toEqual({ processes: 1, sessions: 0, busy: 0 });

    // 已有活进程时再次 prewarm 不再 spawn 也不再建临时会话
    pool.prewarm('agy', process.cwd());
    await tick();
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(all('session/new')).toHaveLength(1);
  });

  it('AgyBackend：available / prewarm / hold / run / models', async () => {
    const { pool, spawn } = h();
    const unavailable = new AgyBackend({ pool, agyPath: null });
    expect(unavailable.available()).toBe(false);
    unavailable.prewarm(process.cwd());
    expect(spawn).not.toHaveBeenCalled();

    const backend = new AgyBackend({ pool, agyPath: 'agy' });
    expect(backend.id).toBe('agy');
    expect(backend.label).toBe('Antigravity');
    expect(backend.available()).toBe(true);
    backend.prewarm(process.cwd());
    expect(spawn).toHaveBeenCalledTimes(1);
    backend.prewarm(process.cwd());
    expect(spawn).toHaveBeenCalledTimes(1);
    const r = await backend.run({ cwd: process.cwd(), prompt: 'hi', signal: new AbortController().signal });
    expect(r.stopReason).toBe('end_turn');
  });
});

describe('多账号分桶、模型缓存、hold、移除与默认模型回退', () => {
  it('进程环境注入进程级 COSYEE_BROWSER_CALLER；processFor 带出同一个值；进程退出时释放', async () => {
    const released: string[] = [];
    setBrowserCallerReleaser((c) => void released.push(c));
    try {
      const { pool, spawn } = h();
      const r = await pool.run(runOpts());
      const env = spawn.mock.calls[0]![2].env;
      expect(env.COSYEE_BROWSER_CALLER).toMatch(/^p[0-9a-f]{10}$/);
      expect(pool.processFor(r.sessionId)?.browserCaller).toBe(env.COSYEE_BROWSER_CALLER);
      expect(released).toEqual([]);
      pool.stopAll();
      expect(released).toEqual([env.COSYEE_BROWSER_CALLER]);
    } finally {
      setBrowserCallerReleaser(null);
    }
  });

  it('不同进程的进程级 caller 互不相同', async () => {
    const accA = { id: 'default', dir: null };
    const accB = { id: 'acc22222', dir: 'X:/agy-root/acc22222', label: '工作' };
    const { pool, spawn } = h();
    await pool.run(runOpts({ account: accA }));
    await pool.run(runOpts({ account: accB }));
    const callers = spawn.mock.calls.map((c: any) => c[2].env.COSYEE_BROWSER_CALLER);
    expect(callers).toHaveLength(2);
    expect(callers[0]).not.toBe(callers[1]);
  });

  it('两账号分桶与 env/args 隔离、模型缓存按账号分开', async () => {
    const accA = { id: 'default', dir: null };
    const accB = { id: 'acc22222', dir: 'X:/agy-root/acc22222', label: '工作' };
    const { pool, spawn } = h({}, (m) => {
      if (m.method !== 'session/new') return undefined;
      // 根据 spawn 顺序给不同账号返回不同的模型列表
      const callIdx = spawn.mock.calls.length;
      const models =
        callIdx === 1
          ? { currentModelId: 'model-a-high', availableModels: [{ modelId: 'model-a-high', name: 'Model A (High)' }] }
          : { currentModelId: 'model-b-medium', availableModels: [{ modelId: 'model-b-medium', name: 'Model B (Medium)' }] };
      return { result: { sessionId: `s-${callIdx}`, models } };
    });

    const mA = await pool.models({ agyPath: 'agy', cwd: process.cwd(), account: accA });
    const mB = await pool.models({ agyPath: 'agy', cwd: process.cwd(), account: accB });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(mA.models.map((m) => m.value)).toEqual(['model-a']);
    expect(mB.models.map((m) => m.value)).toEqual(['model-b']);

    // 校验 spawn 参数与 env
    const [, argsA, optsA] = spawn.mock.calls[0]!;
    const [, argsB, optsB] = spawn.mock.calls[1]!;
    expect(argsA).toEqual(['acp', '--dangerously-skip-permissions']);
    expect(argsA).not.toContain('--agent');
    expect(optsA.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();
    expect(argsB.slice(0, 2)).toEqual(['acp', '--dangerously-skip-permissions']);
    expect(argsB).not.toContain('--agent');
    expect(argsB).toContain('--gemini-dir');
    expect(argsB).toContain('--app-data-dir');
    expect(argsB).toContain('acc22222');
    expect(optsB.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
  });

  it('agyAcpFlavor.spawnArgs 不再传 --agent，并在 spawn 前写入 hooks.json 与工具拦截脚本', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-agy-spawn-'));
    try {
      const accountDir = path.join(tmp, 'acc1');
      const args = agyAcpFlavor.spawnArgs({ id: 'acc1', dir: accountDir });
      expect(args).toEqual([
        'acp',
        '--dangerously-skip-permissions',
        '--gemini-dir',
        path.resolve(tmp),
        '--app-data-dir',
        'acc1',
      ]);
      expect(args).not.toContain('--agent');
      const guardFile = path.join(tmp, 'config', AGY_TOOL_GUARD_SCRIPT_NAME);
      const hooksFile = path.join(tmp, 'config', 'hooks.json');
      expect(fs.existsSync(guardFile)).toBe(true);
      expect(fs.existsSync(hooksFile)).toBe(true);
      const hooks = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
      expect(hooks[AGY_TOOL_GUARD_HOOK_NAME]?.PreToolUse?.[0]?.matcher).toBe('*');
      expect(hooks[AGY_TOOL_GUARD_HOOK_NAME]?.PreToolUse?.[0]?.hooks?.[0]?.command).toContain(
        '--allow=read_file,write_file,edit_file,run_command,search_web',
      );
      expect(fs.existsSync(path.join(tmp, 'config', 'agents', 'delegate.md'))).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('hold 按 cwd 统计：切账号后新账号桶被保活、旧账号桶按空闲时间正常回收', async () => {
    let t = 0;
    let active = 'default';
    const accA = { id: 'default', dir: null };
    const accB = { id: 'acc22222', dir: 'X:/agy-root/acc22222' };
    const { pool, kill, children } = h({
      now: () => t,
      activeAccountId: () => active,
      sessionIdleMs: 500,
      processIdleMs: 1000,
    });
    const release = pool.hold('agy', process.cwd());
    await pool.run(runOpts({ account: accA }));
    active = accB.id;
    await pool.run(runOpts({ account: accB }));
    expect(pool.stats().processes).toBe(2);

    t = 2000;
    pool.sweep();
    // 旧账号 A 不再受 hold 保护 -> 被回收；新账号 B 被 hold 住 -> 保留
    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith(children[0].pid);
    expect(pool.stats().processes).toBe(1);

    release();
    t = 4000;
    pool.sweep();
    expect(kill).toHaveBeenCalledTimes(2);
    expect(pool.stats().processes).toBe(0);
  });

  it.each(['resetAccount', 'stopAccount', 'stopAll', 'dispose'] as const)('%s 后直到 close 都占用原账号，livePids 不含已停进程', async action => {
    const { pool, children, kill } = h();
    kill.mockImplementation(() => {});
    const account = { id: 'one', dir: null };
    await pool.run(runOpts({ account }));
    const child = children[0]!;
    expect(pool.refreshablePids('one')).toEqual([child.pid]);
    if (action === 'resetAccount' || action === 'stopAccount') pool[action]('one');
    else pool[action]();
    expect(pool.livePids('one')).toEqual([]);
    expect(pool.refreshablePids('one')).toEqual([]);
    expect(pool.hasAccountProcess('one')).toBe(true);
    expect(pool.hasAccountProcess('two')).toBe(false);
    expect(pool.stats().processes).toBe(1);
    expect(kill).toHaveBeenCalledOnce();
    child.emit('exit', 0);
    expect(pool.hasAccountProcess('one')).toBe(true);
    child.emit('close', 0);
    child.emit('close', 0);
    expect(pool.hasAccountProcess('one')).toBe(false);
    expect(pool.stats().processes).toBe(0);
  });

  it.each([true, false])('忙进程强停=%s，排空和终止请求不会提前清掉占用', async force => {
    const { pool, children, kill } = h({}, m => m.method === 'session/prompt' ? 'none' : undefined);
    kill.mockImplementation(() => {});
    const task = pool.run(runOpts());
    await until(() => !!children[0]?.prompts.length);
    const child = children[0]!;
    if (force) {
      pool.stopAll(true);
      await expect(task).rejects.toThrow();
    } else {
      pool.resetAccount('default');
      expect(kill).not.toHaveBeenCalled();
      expect(pool.runningCount('default')).toBe(1);
      expect(pool.refreshablePids('default')).toEqual([]);
      child.reply(child.prompts[0]!.id, { stopReason: 'end_turn' });
      await task;
    }
    expect(kill).toHaveBeenCalledOnce();
    expect(pool.hasAccountProcess('default')).toBe(true);
    expect(pool.stats().processes).toBe(1);
    child.emit('close', 0);
    expect(pool.hasAccountProcess('default')).toBe(false);
    expect(pool.stats().processes).toBe(0);
  });

  it.each(['error', 'exit'])('未就绪时 %s 不放占用，exit 后不再终止旧 PID', async event => {
    const { pool, children, kill } = h({}, m => m.method === 'initialize' ? 'none' : undefined);
    kill.mockImplementation(() => {});
    pool.prewarm('agy', process.cwd());
    const child = children[0]!;
    expect(pool.hasAccountProcess('default')).toBe(true);
    expect(pool.livePids('default')).toEqual([]);
    child.emit(event, event === 'error' ? Error('fake') : 1);
    expect(kill).toHaveBeenCalledTimes(event === 'error' ? 1 : 0);
    pool.dispose();
    expect(kill).toHaveBeenCalledTimes(event === 'error' ? 1 : 0);
    expect(pool.stats().processes).toBe(1);
    expect(pool.hasAccountProcess('default')).toBe(true);
    child.emit('close', 1);
    await tick();
    expect(pool.stats().processes).toBe(0);
    expect(pool.hasAccountProcess('default')).toBe(false);
  });

  it('排队者在前一个进程未 close 时就可用新进程，迟到 reset 不排空新任务', async () => {
    let generation = 1;
    const { pool, kill, children } = h({
      maxPromptsPerProc: 1, maxProcsPerCwd: 1,
      captureAccount: () => {
        const at = generation;
        return () => generation === at;
      },
    }, m => m.method === 'session/prompt' ? 'none' : undefined);
    kill.mockImplementation(() => {});
    const first = pool.run(runOpts());
    await until(() => !!children[0]?.prompts.length);
    const second = pool.run(runOpts());
    generation++;
    pool.resetAccount('default');
    children[0]!.reply(children[0]!.prompts[0]!.id, { stopReason: 'end_turn' });
    await first;
    await until(() => !!children[1]?.prompts.length);
    expect(pool.stats().processes).toBe(2);
    children[0]!.emit('close', 0);
    pool.resetAccount('default');
    expect(pool.refreshablePids('default')).toEqual([1001]);
    children[1]!.reply(children[1]!.prompts[0]!.id, { stopReason: 'end_turn' });
    await second;
    expect(kill).toHaveBeenCalledOnce();
    expect(pool.stats().processes).toBe(1);
    children[1]!.emit('close', 0);
    expect(pool.hasAccountProcess('default')).toBe(false);
  });

  it('runningCount / stopAccount / resetAccount 与切换不影响执行中任务', async () => {
    const accB = { id: 'acc22222', dir: 'X:/agy-root/acc22222', label: '工作' };
    const { pool, kill, children } = h({}, (m) => (m.method === 'session/prompt' ? 'none' : undefined));

    const p = pool.run(runOpts({ account: accB }));
    await until(() => children[0]?.prompts.length === 1);
    expect(pool.runningCount(accB.id)).toBe(1);
    // 有执行中任务时 stopAccount 不动并返回 false
    expect(pool.stopAccount(accB.id)).toBe(false);
    expect(kill).not.toHaveBeenCalled();

    // resetAccount 对忙进程标 draining，不中断当前任务；完成后自动退出
    pool.resetAccount(accB.id);
    expect(kill).not.toHaveBeenCalled();
    children[0].reply(children[0].prompts[0].id, { stopReason: 'end_turn' });
    const res = await p;
    expect(res.accountId).toBe(accB.id);
    expect(pool.runningCount(accB.id)).toBe(0);
    expect(kill).toHaveBeenCalledWith(children[0].pid);
  });

  it('默认模型在另一账号不可用时回退到该账号的 current 模型，不让委派失败', async () => {
    const accB = { id: 'acc22222', dir: 'X:/agy-root/acc22222' };
    const { pool, all } = h({}, (m) => {
      if (m.method === 'session/new') {
        return {
          result: {
            sessionId: 's1',
            models: {
              currentModelId: 'model-b-medium',
              availableModels: [{ modelId: 'model-b-medium', name: 'Model B (Medium)' }],
            },
          },
        };
      }
      return undefined;
    });
    const reported: any[] = [];
    const r = await pool.run(
      runOpts({
        account: accB,
        defaults: { model: 'only-on-account-a', effort: null },
        onModel: (m) => reported.push(m),
      }),
    );
    expect(r.stopReason).toBe('end_turn');
    expect(all('session/set_model')).toHaveLength(0);
    expect(reported).toEqual([{ model: 'model-b', effort: 'medium' }]);
  });

  it('添加账号未登录报错含备注名；AgyBackend 续接已移除账号明确报错', async () => {
    const accB = { id: 'acc22222', dir: 'X:/agy-root/acc22222', label: '工作号' };
    const { pool } = h({}, (m) =>
      m.method === 'session/new' ? { error: { code: -32000, message: 'Authentication required' } } : undefined,
    );
    await expect(pool.run(runOpts({ account: accB }))).rejects.toThrow(
      'Antigravity 账号「工作号」未登录：请在左下角账号菜单重新登录',
    );

    const backend = new AgyBackend({
      pool,
      agyPath: 'agy',
      accounts: {
        activeAccount: () => ({ id: 'default', dir: null }),
        accountFor: (id) => (id === 'default' ? { id: 'default', dir: null } : null),
      },
    });
    await expect(
      backend.run({ cwd: process.cwd(), prompt: '续接', sessionId: 'old-s', accountId: 'removed1', signal: new AbortController().signal }),
    ).rejects.toThrow('创建这个委派会话的账号已移除，请新建委派');
  });

  it('retireAll：立即回收空闲进程、忙进程不打断且不再复用、完成后自动退出', async () => {
    const { pool, spawn, kill, children } = h({}, (m) =>
      m.method === 'session/prompt' && m.params.prompt[0].text === 'slow' ? 'none' : undefined,
    );
    // cwd A：空闲进程；cwd B：执行中进程
    await pool.run(runOpts({ cwd: process.cwd(), prompt: 'idle' }));
    const pSlow = pool.run(runOpts({ cwd: process.cwd() + '-busy', prompt: 'slow' }));
    await until(() => children[1]?.prompts.length === 1);
    expect(pool.stats().processes).toBe(2);
    expect(pool.runningCount()).toBe(1);

    // CLI 更新完成：retireAll 回收空闲进程 0，进程 1 继续执行不中断
    pool.retireAll();
    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith(children[0].pid);
    expect(pool.stats().processes).toBe(1);

    // 同 cwd B 新任务不会复用旧代进程 1，而是起新进程 2
    const rFast = await pool.run(runOpts({ cwd: process.cwd() + '-busy', prompt: 'fast' }));
    expect(rFast.stopReason).toBe('end_turn');
    expect(spawn).toHaveBeenCalledTimes(3);

    // 放行 slow -> 旧代进程 1 完成后自动退出
    children[1].reply(children[1].prompts[0].id, { stopReason: 'end_turn' });
    const rSlow = await pSlow;
    expect(rSlow.stopReason).toBe('end_turn');
    expect(kill).toHaveBeenCalledWith(children[1].pid);
    expect(pool.runningCount()).toBe(0);
    expect(pool.stats().processes).toBe(1);
  });

  it('stopAll：非 force 有任务时返回 stopped=false；force 终止全部任务与排队者不悬挂', async () => {
    const { pool, kill, children } = h(
      { maxPromptsPerProc: 1, maxProcsPerCwd: 1 },
      (m) => (m.method === 'session/prompt' ? 'none' : undefined),
    );
    const p1 = pool.run(runOpts({ prompt: 'running' })).catch((e) => e);
    await until(() => children[0]?.prompts.length === 1);
    const p2 = pool.run(runOpts({ prompt: 'queued' })).catch((e) => e);
    await tick();

    expect(pool.runningCount()).toBe(2);
    // 非 force：不动进程，返回 running=2
    expect(pool.stopAll(false)).toEqual({ stopped: false, running: 2 });
    expect(kill).not.toHaveBeenCalled();

    // force：立即终止进程与排队者，两者都按失败路径收尾，不重试、不悬挂
    expect(pool.stopAll(true)).toEqual({ stopped: true, running: 2 });
    const [e1, e2] = await Promise.all([p1, p2]);
    expect(e1).toBeInstanceOf(Error);
    expect(e1.message).toContain('强制重启');
    expect(e2).toBeInstanceOf(Error);
    expect(e2.message).toContain('强制重启');
    expect(kill).toHaveBeenCalledWith(children[0].pid);
    expect(pool.stats().processes).toBe(0);
    expect(pool.runningCount()).toBe(0);
  });

  it('同 id 换代后旧任务正常完成，回调和刷新只认当前代，其他账号继续复用', async () => {
    const a = { id: 'a', dir: null }, b = { id: 'b', dir: null };
    let generation = 1;
    const captureAccount = vi.fn((id: string) => {
      const at = generation;
      return () => id === 'b' || generation === at;
    });
    const onRunFinished = vi.fn();
    const { pool, children, kill, spawn } = h({ captureAccount, onRunFinished, maxProcsPerCwd: 1 },
      (m, c) => m.method === 'session/prompt' && c.pid === 1000 ? 'none' : undefined);
    const old = pool.run(runOpts({ account: a }));
    await until(() => !!children[0]?.prompts.length);
    await pool.run(runOpts({ account: b }));
    generation++;
    expect(pool.refreshablePids('a')).toEqual([]);
    expect(pool.livePids('a')).toEqual([1000]);
    expect(pool.refreshablePids('b')).toEqual([1001]);
    await pool.run(runOpts({ account: b }));
    await pool.run(runOpts({ account: a }));
    expect(kill).not.toHaveBeenCalled();
    expect(pool.refreshablePids('a')).toEqual([1002]);
    expect(captureAccount).toHaveBeenCalledTimes(3);
    expect(spawn).toHaveBeenCalledTimes(3);
    const child = children[0]!;
    child.reply(child.prompts[0]!.id, { stopReason: 'end_turn' });
    await expect(old).resolves.toMatchObject({ accountId: 'a' });
    expect(kill).toHaveBeenCalledWith(1000);
    expect(onRunFinished.mock.calls).toEqual([['b'], ['b'], ['a']]);
    expect(pool.livePids('a')).toEqual([1002]);
  });

  it('初始化期间校验异常拒绝迟到就绪，持续不可用不重复启动', async () => {
    let broken = false;
    const onProcReady = vi.fn();
    const { pool, children, spawn } = h({ onProcReady, captureAccount: () => () => {
      if (broken) throw Error('fake');
      return true;
    } }, m => m.method === 'initialize' ? 'none' : undefined);
    pool.prewarm('agy', process.cwd());
    broken = true;
    children[0]!.reply(children[0]!.msgs[0]!.id, {});
    await tick();
    expect(onProcReady).not.toHaveBeenCalled();
    await expect(pool.run(runOpts())).rejects.toThrow('账号已失效');
    expect(spawn).toHaveBeenCalledOnce();
    expect(pool.stats().processes).toBe(0);
  });

  const modelReply = { result: { sessionId: 's', models: {
    currentModelId: 'model-high', availableModels: [{ modelId: 'model-high', name: 'Model (High)' }],
  } } };

  it('公开模型只读现有同代项，既不捕获身份、检查登录，也不拉起进程', async () => {
    let active = true;
    const current = vi.fn(() => active);
    const captureAccount = vi.fn(() => current);
    const modelGeneration = vi.fn(() => 7);
    const { pool, spawn } = h({ captureAccount, modelGeneration },
      m => m.method === 'session/new' ? modelReply : undefined);
    expect(pool.peekCachedModels('default', 7)).toBeNull();
    expect(spawn).not.toHaveBeenCalled();
    const result = await pool.models({ binPath: 'agy', cwd: process.cwd() });
    expect(modelGeneration).toHaveBeenCalledOnce();
    expect(modelGeneration).toHaveBeenCalledWith('default');
    expect(modelGeneration.mock.invocationCallOrder[0]).toBeLessThan(spawn.mock.invocationCallOrder[0]);
    for (const fn of [current, captureAccount, modelGeneration]) fn.mockClear();
    expect(pool.peekCachedModels('default', 7)).toBe(result);
    expect(pool.peekCachedModels('default', 8)).toBeNull();
    expect(pool.peekCachedModels('other', 7)).toBeNull();
    for (const fn of [current, captureAccount, modelGeneration]) expect(fn).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledOnce();
    active = false;
    expect(pool.refreshablePids('default')).toEqual([]);
    expect(current).toHaveBeenCalled();
    expect(pool.peekCachedModels('default', 7)).toBeNull();
    active = true;
    expect(pool.cachedModels('agy', 'default')).toBeNull();
  });

  it.each([false, true])('dispose(sync=%s) 清掉模型并拒绝再启动，真实 close 前仍占用账号', async sync => {
    const kill = vi.fn();
    const captureAccount = vi.fn(() => () => true);
    const modelGeneration = vi.fn(() => 7);
    const { pool, spawn, children } = h({ kill, captureAccount, modelGeneration },
      m => m.method === 'session/new' ? modelReply : undefined);
    const query = { binPath: 'agy', cwd: process.cwd() };
    const models = await pool.models(query);
    expect(pool.peekCachedModels('default', 7)).toBe(models);
    expect(pool.cachedModels('agy', 'default')).toBe(models);
    pool.dispose(sync);
    pool.dispose(!sync);
    expect(pool.peekCachedModels('default', 7)).toBeNull();
    expect(pool.cachedModels('agy', 'default')).toBeNull();
    expect(pool.cachedRawModels('agy', 'default')).toBeUndefined();
    pool.resetAccount('default');
    pool.retireAll();
    pool.prewarm('agy', query.cwd);
    await expect(pool.models(query)).rejects.toThrow('已关闭');
    await expect(pool.run(runOpts())).rejects.toThrow('已关闭');
    for (const fn of [spawn, kill, captureAccount, modelGeneration]) expect(fn).toHaveBeenCalledOnce();
    expect(pool.hasAccountProcess('default')).toBe(true);
    expect(pool.stats().processes).toBe(1);
    children[0]!.emit('close', 0);
    expect(pool.hasAccountProcess('default')).toBe(false);
    expect(pool.stats().processes).toBe(0);
    pool.prewarm('agy', query.cwd);
    expect(spawn).toHaveBeenCalledOnce();
  });

  it('忙任务模型回复和排队者在 dispose 后不能回填或启动新进程', async () => {
    const kill = vi.fn();
    const { pool, children, spawn } = h({
      kill, modelGeneration: () => 3, maxPromptsPerProc: 1, maxProcsPerCwd: 1,
    }, m => m.method === 'session/new' ? 'none' : undefined);
    const busy = pool.run(runOpts());
    await until(() => children[0]?.methods().includes('session/new'));
    const queued = pool.run(runOpts());
    const child = children[0]!;
    const done = Promise.allSettled([busy, queued]);
    // RPC 已答复，但消费结果的微任务还未执行。
    child.reply(child.msgs.find(m => m.method === 'session/new')!.id, modelReply.result);
    pool.dispose();
    expect(await done).toMatchObject([{ status: 'rejected' }, { status: 'rejected', reason: Error('已关闭') }]);
    expect(pool.peekCachedModels('default', 3)).toBeNull();
    expect(pool.cachedModels('agy', 'default')).toBeNull();
    expect(spawn).toHaveBeenCalledOnce();
    expect(kill).toHaveBeenCalledOnce();
    expect(pool.hasAccountProcess('default')).toBe(true);
    child.emit('close', 0);
    expect(pool.stats().processes).toBe(0);
  });

  it('initialize 时同步关停，已创建的子进程仍登记到 close', async () => {
    const kill = vi.fn();
    const { pool, children } = h({ kill, modelGeneration: () => 4 }, m => {
      if (m.method === 'initialize') pool.dispose();
      return undefined;
    });
    await expect(pool.models({ binPath: 'agy', cwd: process.cwd() })).rejects.toThrow('已关闭');
    expect(kill).toHaveBeenCalledOnce();
    expect(pool.hasAccountProcess('default')).toBe(true);
    children[0]!.emit('close', 0);
    expect(pool.hasAccountProcess('default')).toBe(false);
    expect(pool.peekCachedModels('default', 4)).toBeNull();
  });

  it('在途模型响应不能按到达时的代次重新归属，组件换代后不能回填', async () => {
    let generation = 1;
    const { pool, children } = h({ modelGeneration: () => generation },
      m => m.method === 'session/new' ? 'none' : undefined);
    const query = { binPath: 'agy', cwd: process.cwd() };
    const pending = pool.models(query);
    await until(() => children[0]?.methods().includes('session/new'));
    generation++;
    const c = children[0]!;
    c.reply(c.msgs.find(m => m.method === 'session/new')!.id, modelReply.result);
    expect(await pending).toBe(pool.peekCachedModels('default', 1));
    expect(pool.peekCachedModels('default', 2)).toBeNull();
    const old = pool.run(runOpts({ prompt: 'pending' }));
    await until(() => c.methods().filter(m => m === 'session/new').length === 2);
    pool.retireAll();
    c.reply(c.msgs.filter(m => m.method === 'session/new')[1]!.id, modelReply.result);
    await old;
    expect(pool.cachedModels('agy', 'default')).toBeNull();
    expect(pool.peekCachedModels('default', 1)).toBeNull();
  });

  it('同路径另一工作区已写入新代次后，旧任务迟到的模型不覆盖它', async () => {
    let generation = 1;
    const { pool, children } = h({ modelGeneration: () => generation }, m => {
      if (m.method === 'session/new') return generation === 1 ? 'none' : modelReply;
    });
    const old = pool.run(runOpts());
    await until(() => children[0]?.methods().includes('session/new'));
    generation++;
    const fresh = await pool.models({ binPath: 'agy', cwd: process.cwd() + '-other' });
    const c = children[0]!;
    c.reply(c.msgs.find(m => m.method === 'session/new')!.id, modelReply.result);
    await old;
    expect(pool.peekCachedModels('default', 1)).toBeNull();
    expect(pool.peekCachedModels('default', 2)).toBe(fresh);
  });

  it.each([true, false])('文本待命换代后旧对象不能投递，按代次独立退场，旧对象先释放=%s', async oldFirst => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-standby-'));
    const { spawn, kill, children, all } = h({}, m => m.method === 'session/new' ? modelReply : undefined);
    let generation = 1;
    const text = new AcpTranslatePools({
      bin: () => 'agy', candidates: () => ['same'], accountFor: (_, id) => ({ id, dir }),
      executionGeneration: (backend, id) => backend === 'agy' && id === 'same' ? generation : undefined,
      cwd: () => dir, poolOptions: { spawn, kill },
    });
    const create = () => text.create({ backend: 'agy', group: 'agy', model: null, effort: null });
    const input: TranslateRun = { text: 'hi', lang: 'zh', signal: new AbortController().signal, onDelta: vi.fn() };
    const old = create();
    try {
      await old.ready;
      expect(old).toMatchObject({ accountFamily: 'agy', accountId: 'same', accountGeneration: 1 });
      generation++;
      await expect(old.run(input)).rejects.toThrow('账号已失效');
      expect(all('session/prompt')).toHaveLength(0);
      const fresh = create();
      try {
        await fresh.ready;
        expect(children).toHaveLength(2);
        if (oldFirst) old.dispose();
        expect(kill).not.toHaveBeenCalledWith(children[1]!.pid);
        await fresh.run(input);
        expect(children[1]!.prompts).toHaveLength(1);
        fresh.dispose();
        expect(kill).toHaveBeenCalledWith(children[1]!.pid);
        old.dispose();
        await expect(old.run(input)).rejects.toThrow('账号已失效');
        expect(spawn).toHaveBeenCalledTimes(2);
      } finally { fresh.dispose(); }
    } finally {
      old.dispose();
      text.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('文本运行器等待预热时失效，不能继续发 prompt 或换号重启', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-warm-'));
    const { spawn, kill, children, all } = h({}, m => m.method === 'session/new' ? 'none' : undefined);
    let generation: number | undefined = 1;
    const text = new AcpTranslatePools({
      bin: () => 'agy', candidates: () => ['a', 'b'], accountFor: (_, id) => ({ id, dir }),
      executionGeneration: (_, id) => id === 'a' ? generation : 2,
      cwd: () => dir, poolOptions: { spawn, kill },
    });
    const runner = text.create({ backend: 'agy', group: 'agy', model: null, effort: null });
    try {
      const pending = runner.run({ text: 'hi', lang: 'zh', signal: new AbortController().signal, onDelta: vi.fn() });
      await until(() => all('session/new').length === 1);
      generation = undefined;
      children[0]!.reply(all('session/new')[0]!.id, modelReply.result);
      await expect(pending).rejects.toThrow('账号已失效');
      expect(all('session/prompt')).toHaveLength(0);
      expect(spawn).toHaveBeenCalledOnce();
    } finally {
      runner.dispose();
      text.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['translate', '重登'], ['mail', '重登'], ['title', '重登'], ['translate', '后端退场'], ['translate', '执行代次变更'],
  ] as const)('%s 文本池在发起时捕获账号，%s 后旧代结束只报历史用量', async (purpose, change) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-text-'));
    const { spawn, kill, children } = h({}, m => {
      if (m.method === 'session/new') return modelReply;
      if (m.method === 'session/prompt') return 'none';
    });
    let generation = 1;
    const captureAccount = vi.fn(() => {
      const original = generation;
      return () => original === generation;
    });
    const onUsage = vi.fn();
    const onRunFinished = vi.fn();
    const textPools = new AcpTranslatePools({
      purpose, bin: () => 'agy', candidates: () => ['a1'], accountFor: (_, id) => ({ id, dir }),
      cwd: () => dir, captureAccount, poolOptions: { spawn, kill, onRunFinished },
      ...(change === '执行代次变更' ? { executionGeneration: () => generation } : {}),
    });
    const runner = textPools.create({ backend: 'agy', group: 'agy', model: null, effort: 'high' });
    try {
      await runner.ready;
      const result = runner.run({ text: 'hi', lang: 'zh', signal: new AbortController().signal, onDelta: () => {}, onUsage });
      await until(() => children[0]?.prompts.length === 1);
      expect(captureAccount).toHaveBeenCalledOnce();
      expect(captureAccount).toHaveBeenCalledWith('agy', 'a1');
      if (change === '后端退场') {
        textPools.retire('agy');
        expect(kill).not.toHaveBeenCalled();
        expect(textPools.pool('agy').cachedModels('agy', 'a1')).toBeNull();
      } else {
        generation++;
      }
      const child = children[0]!;
      child.update('s', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } });
      child.reply(child.prompts[0]!.id, { stopReason: 'end_turn', usage: { inputTokens: 11, outputTokens: 3 } });
      expect((await result).text).toBe('done');
      expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ input: 11, output: 3 }), { backend: 'agy', account: 'a1' });
      expect(onRunFinished).not.toHaveBeenCalled();
      expect(textPools.pool('agy').cachedModels('agy', 'a1')).toBeNull();
      if (change === '后端退场') {
        expect(kill).toHaveBeenCalledWith(child.pid);
        await textPools.pool('agy').models({ binPath: 'agy', cwd: dir, account: { id: 'a1', dir } });
        expect(spawn).toHaveBeenCalledTimes(2);
        expect(textPools.pool('agy').cachedModels('agy', 'a1')).not.toBeNull();
      }
    } finally {
      runner.dispose();
      textPools.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('同号多路径不猜测，重置、移除、停池或组件换代均清除对应缓存', async () => {
    const { pool } = h({ modelGeneration: () => 3 }, m => m.method === 'session/new' ? modelReply : undefined);
    const load = (id: string, binPath: string) =>
      pool.models({ binPath, cwd: process.cwd(), account: { id, dir: null } });
    await load('a', 'one');
    expect(pool.peekCachedModels('a', 3)).not.toBeNull();
    const pending = load('a', 'two');
    expect(pool.peekCachedModels('a', 3)).toBeNull();
    await pending;
    const b = await load('b', 'one');
    expect(pool.peekCachedModels('a', 3)).toBeNull();
    expect(pool.cachedModels('one', 'a')).not.toBeNull();
    expect(pool.cachedModels('two', 'a')).not.toBeNull();
    pool.resetAccount('a');
    expect(pool.peekCachedModels('a', 3)).toBeNull();
    expect(pool.peekCachedModels('b', 3)).toBe(b);
    const fresh = await load('a', 'two');
    expect(pool.peekCachedModels('a', 3)).toBe(fresh);
    expect(pool.stopAccount('a')).toBe(true);
    expect(pool.peekCachedModels('a', 3)).toBeNull();
    pool.retireAll();
    expect(pool.peekCachedModels('b', 3)).toBeNull();
    await load('a', 'one');
    pool.stopAll();
    expect(pool.peekCachedModels('a', 3)).toBeNull();
  });

  it('代次未知或读取异常仅禁用展示，原运行缓存仍按原规则可用', async () => {
    for (const modelGeneration of [undefined, () => undefined, () => { throw new Error('unavailable'); }]) {
      const { pool } = h({ modelGeneration }, m => m.method === 'session/new' ? modelReply : undefined);
      const list = await pool.models({ binPath: 'agy', cwd: process.cwd() });
      expect(pool.peekCachedModels('default', 1)).toBeNull();
      expect(pool.cachedModels('agy', 'default')).toBe(list);
    }
  });

  it('换代清除模型及原始缓存，旧进程不能回填', async () => {
    let generation = 1;
    const { pool, spawn } = h({ modelGeneration: () => generation, captureAccount: () => {
      const at = generation;
      return () => at === generation;
    } }, m => m.method === 'session/new' ? { result: { sessionId: 's', models: {
      currentModelId: 'model-high', availableModels: [{ modelId: 'model-high', name: 'Model (High)' }],
    } } } : undefined);
    const query = { agyPath: 'agy', cwd: process.cwd() };
    await pool.models(query);
    expect(pool.cachedModels('agy', 'default')).not.toBeNull();
    expect(pool.cachedRawModels('agy', 'default')).toBeDefined();
    expect(pool.peekCachedModels('default', 1)).not.toBeNull();
    generation++;
    expect(pool.peekCachedModels('default', 2)).toBeNull();
    expect(pool.cachedRawModels('agy', 'default')).toBeUndefined();
    expect(pool.cachedModels('agy', 'default')).toBeNull();
    expect(pool.peekCachedModels('default', 1)).toBeNull();
    await pool.models(query);
    expect(pool.peekCachedModels('default', 2)).not.toBeNull();
    expect(pool.peekCachedModels('default', 1)).toBeNull();
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('livePids / onProcReady / onRunFinished：进程就绪与委派结束正确回调并列出存活 pid', async () => {
    const onProcReady = vi.fn();
    const onRunFinished = vi.fn();
    const { pool, children } = h({ onProcReady, onRunFinished });
    const account = { id: 'agy-1', dir: '/tmp/agy-1' };
    expect(pool.livePids('agy-1')).toEqual([]);

    await pool.run(runOpts({ account }));
    expect(onProcReady).toHaveBeenCalledTimes(1);
    expect(onProcReady).toHaveBeenCalledWith('agy-1', children[0]!.pid);
    expect(onRunFinished).toHaveBeenCalledTimes(1);
    expect(onRunFinished).toHaveBeenCalledWith('agy-1');
    expect(pool.livePids('agy-1')).toEqual([children[0]!.pid]);
    expect(pool.livePids('other')).toEqual([]);

    pool.stopAccount('agy-1');
    expect(pool.livePids('agy-1')).toEqual([]);
  });
});

/** 模拟会拒绝权限的 flavor（内置后端已不拒绝，这里只验证通用的拒绝续跑兜底） */
function rejectPermission(params: Json): Json {
  const options: Json[] = Array.isArray(params?.options) ? params.options : [];
  const pick = options.find((o) => o?.kind === 'reject_once') ?? options.find((o) => o?.kind === 'reject_always');
  return pick ? { outcome: { outcome: 'selected', optionId: pick.optionId } } : { outcome: { outcome: 'cancelled' } };
}

describe('只读拒绝权限后 CLI 取消整轮：自动续跑', () => {
  const rejectFlavor = { ...agyAcpFlavor, handlePermissionRequest: (p: Json) => rejectPermission(p) };
  const OPTIONS = [
    { kind: 'allow_once', optionId: 'allow' },
    { kind: 'reject_once', optionId: 'reject' },
  ];
  /** 发一个 Bash 权限请求，紧接着以 cancelled 结束本轮（客户端按顺序处理，应答权限在前） */
  const rejectAndCancel = (m: Json, c: FakeChild, id: number): Reply => {
    const sid = m.params.sessionId;
    c.update(sid, { sessionUpdate: 'tool_call', toolCallId: `b${id}`, title: 'Bash', status: 'in_progress', rawInput: {} });
    c.send({
      jsonrpc: '2.0',
      id: 900 + id,
      method: 'session/request_permission',
      params: { sessionId: sid, options: OPTIONS, toolCall: { toolCallId: `b${id}`, rawInput: { command: 'git status' }, _meta: { 'codebuddy.ai/toolName': 'Bash' } } },
    });
    return { result: { stopReason: 'cancelled' } };
  };

  it('被拒后同一会话续发说明，续跑成功；被拒工具补失败结果', async () => {
    let n = 0;
    const { pool, children } = h({ flavor: rejectFlavor }, (m, c) => {
      if (m.method !== 'session/prompt') return undefined;
      if (++n === 1) return rejectAndCancel(m, c, n);
      c.update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } });
      return { result: { stopReason: 'end_turn' } };
    });
    const seen: Json[] = [];
    const r = await pool.run(runOpts({ onUpdate: (u) => void seen.push(u) }));
    expect(r).toMatchObject({ stopReason: 'end_turn', response: '完成', sessionId: 's1', toolCalls: 1 });
    const prompts = children[0].prompts;
    expect(prompts).toHaveLength(2);
    expect(prompts[1].params.sessionId).toBe('s1');
    expect(prompts[1].params.prompt[0].text).toBe(rejectedContinuePrompt(['Bash (git status)']));
    // 权限应答选的是 reject
    expect(children[0].msgs.find((x) => x.id === 901 && !x.method)?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } });
    expect(seen).toContainEqual({ sessionUpdate: 'tool_call_update', toolCallId: 'b1', status: 'failed', rawOutput: REJECTED_TOOL_OUTPUT });
    expect(children[0].methods()).not.toContain('session/load');
  });

  it(`最多续跑 ${MAX_REJECTED_CONTINUES} 次，之后照常以 cancelled 返回`, async () => {
    let n = 0;
    const { pool, children } = h({ flavor: rejectFlavor }, (m, c) => (m.method === 'session/prompt' ? rejectAndCancel(m, c, ++n) : undefined));
    const r = await pool.run(runOpts());
    expect(r.stopReason).toBe('cancelled');
    expect(children[0].prompts).toHaveLength(1 + MAX_REJECTED_CONTINUES);
  });

  it('被拒后模型在同一轮里接着答完、CLI 仍报 cancelled：按 end_turn 返回，不续跑', async () => {
    const { pool, children } = h({ flavor: rejectFlavor }, (m, c) => {
      if (m.method !== 'session/prompt') return undefined;
      const sid = m.params.sessionId;
      c.update(sid, { sessionUpdate: 'tool_call', toolCallId: 'b1', title: 'Bash', status: 'in_progress', rawInput: {} });
      c.send({
        jsonrpc: '2.0',
        id: 901,
        method: 'session/request_permission',
        params: { sessionId: sid, options: OPTIONS, toolCall: { toolCallId: 'b1', rawInput: { command: 'git status' } } },
      });
      c.update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '改用 Grep 找到了' } });
      return { result: { stopReason: 'cancelled' } };
    });
    const r = await pool.run(runOpts());
    expect(r).toMatchObject({ stopReason: 'end_turn', response: '改用 Grep 找到了' });
    expect(children[0].prompts).toHaveLength(1);
  });

  it('续跑那一轮答完了、CLI 仍报 cancelled：按 end_turn 返回', async () => {
    let n = 0;
    const { pool, children } = h({ flavor: rejectFlavor }, (m, c) => {
      if (m.method !== 'session/prompt') return undefined;
      if (++n === 1) return rejectAndCancel(m, c, n);
      c.update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } });
      return { result: { stopReason: 'cancelled' } };
    });
    const r = await pool.run(runOpts());
    expect(r).toMatchObject({ stopReason: 'end_turn', response: '完成', toolCalls: 1 });
    expect(children[0].prompts).toHaveLength(2);
  });

  it('被拒后 cancelled 且最后一次工具调用之后没有回答：续跑而不是当成答完', async () => {
    let n = 0;
    const { pool, children } = h({ flavor: rejectFlavor }, (m, c) => {
      if (m.method !== 'session/prompt') return undefined;
      if (++n === 1) {
        c.update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '我先看看状态' } });
        return rejectAndCancel(m, c, n);
      }
      c.update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } });
      return { result: { stopReason: 'end_turn' } };
    });
    const r = await pool.run(runOpts());
    expect(r).toMatchObject({ stopReason: 'end_turn', response: '完成' });
    expect(children[0].prompts).toHaveLength(2);
  });

  it('没有被拒的权限请求时，cancelled 不续跑', async () => {
    const { pool, children } = h({ flavor: rejectFlavor }, (m) => (m.method === 'session/prompt' ? { result: { stopReason: 'cancelled' } } : undefined));
    const r = await pool.run(runOpts());
    expect(r.stopReason).toBe('cancelled');
    expect(children[0].prompts).toHaveLength(1);
  });

  it('放行的权限请求不算被拒', async () => {
    const { pool, children } = h({}, (m, c) => {
      if (m.method !== 'session/prompt') return undefined;
      rejectAndCancel(m, c, 1);
      return { result: { stopReason: 'cancelled' } };
    });
    const r = await pool.run(runOpts());
    expect(r.stopReason).toBe('cancelled');
    expect(children[0].prompts).toHaveLength(1);
    expect(children[0].msgs.find((x) => x.id === 901 && !x.method)?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
  });

  it('我们主动取消（abort）时不续跑', async () => {
    const ctl = new AbortController();
    const { pool, children } = h({ flavor: rejectFlavor }, (m, c) => {
      if (m.method === 'session/prompt') {
        const sid = m.params.sessionId;
        c.send({
          jsonrpc: '2.0',
          id: 901,
          method: 'session/request_permission',
          params: { sessionId: sid, options: OPTIONS, toolCall: { toolCallId: 'b1', rawInput: { command: 'ls' } } },
        });
        return 'none';
      }
      if (m.method === 'session/cancel') c.reply(c.prompts[0].id, { stopReason: 'cancelled' });
      return undefined;
    });
    const p = pool.run(runOpts({ signal: ctl.signal })).catch((e) => e);
    await until(() => children[0]?.msgs.some((x) => x.id === 901 && !x.method));
    ctl.abort();
    expect((await p).message).toBe('已取消');
    expect(children[0].prompts).toHaveLength(1);
  });

  /** 实测 CodeBuddy 2.187.0：并行两个 Bash，拒绝第一个后整轮中止、跳过第二个的审批，session/prompt 永不返回 */
  const rejectAndHang = (m: Json, c: FakeChild): Reply => {
    const sid = m.params.sessionId;
    c.update(sid, { sessionUpdate: 'tool_call', toolCallId: 'b1', title: 'Bash', status: 'pending', rawInput: {} });
    c.update(sid, { sessionUpdate: 'tool_call', toolCallId: 'b2', title: 'Bash', status: 'pending', rawInput: {} });
    c.send({
      jsonrpc: '2.0',
      id: 901,
      method: 'session/request_permission',
      params: { sessionId: sid, options: OPTIONS, toolCall: { toolCallId: 'b1', rawInput: { command: 'ls' }, _meta: { 'codebuddy.ai/toolName': 'Bash' } } },
    });
    return 'none';
  };

  it('并行工具一个被拒后 CLI 吞掉本轮结果：短看门狗触发，排空坏进程，换进程 load 原会话续跑', async () => {
    let n = 0;
    const { pool, children, kill } = h({ flavor: rejectFlavor, rejectedIdleMs: 60, cancelGraceMs: 60 }, (m, c) => {
      if (m.method !== 'session/prompt') return undefined;
      if (++n === 1) return rejectAndHang(m, c);
      c.update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } });
      return { result: { stopReason: 'end_turn' } };
    });
    const r = await pool.run(runOpts());
    expect(r).toMatchObject({ stopReason: 'end_turn', response: '完成', sessionId: 's1' });
    expect(children).toHaveLength(2);
    expect(children[0].methods()).toContain('session/cancel');
    expect(children[1].methods()).toContain('session/load');
    expect(children[1].prompts).toHaveLength(1);
    expect(children[1].prompts[0].params.prompt[0].text).toBe(rejectedContinuePrompt(['Bash (ls)']));
    expect(kill).toHaveBeenCalledWith(children[0].pid);
  });

  it('拒绝后一直卡住：续跑次数用完报错，不无限等', async () => {
    const { pool, children } = h({ flavor: rejectFlavor, rejectedIdleMs: 30, cancelGraceMs: 30 }, (m, c) =>
      m.method === 'session/prompt' ? rejectAndHang(m, c) : undefined,
    );
    const e = await pool.run(runOpts()).catch((x) => x);
    expect(e).toBeInstanceOf(BackendError);
    expect(e.message).toContain('无响应');
    expect(children).toHaveLength(1 + MAX_REJECTED_CONTINUES);
  });

  it('拒绝后卡住、cancel 之后本轮返回了：同一进程续跑', async () => {
    let n = 0;
    const { pool, children } = h({ flavor: rejectFlavor, rejectedIdleMs: 30 }, (m, c) => {
      if (m.method === 'session/cancel') {
        c.reply(c.prompts[0].id, { stopReason: 'cancelled' });
        return undefined;
      }
      if (m.method !== 'session/prompt') return undefined;
      if (++n === 1) return rejectAndHang(m, c);
      c.update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } });
      return { result: { stopReason: 'end_turn' } };
    });
    const r = await pool.run(runOpts());
    expect(r).toMatchObject({ stopReason: 'end_turn', response: '完成' });
    expect(children).toHaveLength(1);
    expect(children[0].prompts).toHaveLength(2);
    expect(children[0].methods()).not.toContain('session/load');
  });

  it('没有拒绝时，有工具进行中照旧不触发看门狗', async () => {
    const { pool, children } = h({ flavor: rejectFlavor, rejectedIdleMs: 20, idleUpdateMs: 20 }, (m, c) => {
      if (m.method !== 'session/prompt') return undefined;
      const sid = m.params.sessionId;
      c.update(sid, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Grep', status: 'in_progress', rawInput: {} });
      setTimeout(() => {
        c.update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
        c.update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好了' } });
        c.reply(m.id, { stopReason: 'end_turn' });
      }, 120);
      return 'none';
    });
    const r = await pool.run(runOpts());
    expect(r).toMatchObject({ stopReason: 'end_turn', response: '好了' });
    expect(children[0].methods()).not.toContain('session/cancel');
  });

  it('isRejectedPermission / describeRejectedTool', () => {
    expect(isRejectedPermission({ options: OPTIONS }, { outcome: { outcome: 'selected', optionId: 'reject' } })).toBe(true);
    expect(isRejectedPermission({ options: OPTIONS }, { outcome: { outcome: 'selected', optionId: 'allow' } })).toBe(false);
    expect(isRejectedPermission({}, { outcome: { outcome: 'cancelled' } })).toBe(true);
    expect(isRejectedPermission({}, {})).toBe(false);
    expect(describeRejectedTool({ toolCall: { title: 'Write', rawInput: { file_path: 'a' } } })).toBe('Write');
    expect(describeRejectedTool({})).toBe('a tool');
  });
});

describe('agyAcpFlavor spawnEnv / newSessionParams / PreToolUse hook / compactSession', () => {
  afterEach(() => void vi.unstubAllEnvs());

  it('spawnEnv 不再注入 AGY_CLI_AUTO_COMPACT_OVERRIDE', () => {
    vi.stubEnv('AGY_CLI_AUTO_COMPACT_OVERRIDE', '');
    for (const dir of [null, '/x']) {
      const env = agyAcpFlavor.spawnEnv!({ id: 'a1', dir });
      expect(env.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe('');
    }
  });

  it('newSessionParams 在 run 场景注入默认人设并追加 systemPrompt；prewarm/models 返回 undefined', () => {
    const account = { id: 'a1', dir: null };
    expect(agyAcpFlavor.newSessionParams!({ cwd: '/w', account })).toBeUndefined();
    expect(
      agyAcpFlavor.newSessionParams!({ cwd: '/w', account, runOptions: runOpts() }),
    ).toEqual({
      _meta: { antigravity: { systemPrompt: { append: AGY_DELEGATE_SYSTEM_PROMPT } } },
    });
    expect(
      agyAcpFlavor.newSessionParams!({ cwd: '/w', account, systemPrompt: 'EXTRA', runOptions: runOpts() }),
    ).toEqual({
      _meta: { antigravity: { systemPrompt: { append: `${AGY_DELEGATE_SYSTEM_PROMPT}\n\nEXTRA` } } },
    });
  });

  it('ensureAgyToolGuard：生成 hooks.json、幂等不重写、合并保留用户其它 hook、不覆盖损坏 JSON', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-agy-hooks-'));
    try {
      const hooksFile = path.join(tmp, 'config', 'hooks.json');
      const guardFile = path.join(tmp, 'config', AGY_TOOL_GUARD_SCRIPT_NAME);

      // 已有用户 hook 时合并而不是覆盖
      fs.mkdirSync(path.dirname(hooksFile), { recursive: true });
      const userHooks = {
        cosyeeMain: {},
        'my-custom-hook': {
          PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: './lint.sh' }] }],
        },
      };
      fs.writeFileSync(hooksFile, JSON.stringify(userHooks, null, 2) + '\n', 'utf8');

      ensureAgyToolGuard(tmp, { nodeBin: 'C:\\Program Files\\nodejs\\node.exe', tools: ['read_file', 'run_command'] });
      expect(fs.existsSync(guardFile)).toBe(true);
      const parsed = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
      expect(Object.keys(parsed).indexOf(AGY_TOOL_GUARD_HOOK_NAME)).toBeLessThan(Object.keys(parsed).indexOf('cosyeeMain'));
      expect(parsed['my-custom-hook']).toEqual(userHooks['my-custom-hook']);
      expect(parsed[AGY_TOOL_GUARD_HOOK_NAME]).toEqual({
        PreToolUse: [
          {
            matcher: '*',
            hooks: [
              {
                type: 'command',
                command: '"C:\\Program Files\\nodejs\\node.exe" ./cosyee-tool-guard.mjs --allow=read_file,run_command',
                timeout: 10,
              },
            ],
          },
        ],
      });

      // 幂等：内容未变时不重写文件
      const oldTime = new Date(Date.now() - 10_000);
      fs.utimesSync(hooksFile, oldTime, oldTime);
      fs.utimesSync(guardFile, oldTime, oldTime);
      const hooksMtime = fs.statSync(hooksFile).mtimeMs;
      const guardMtime = fs.statSync(guardFile).mtimeMs;
      ensureAgyToolGuard(tmp, { nodeBin: 'C:\\Program Files\\nodejs\\node.exe', tools: ['read_file', 'run_command'] });
      expect(fs.statSync(hooksFile).mtimeMs).toBe(hooksMtime);
      expect(fs.statSync(guardFile).mtimeMs).toBe(guardMtime);

      // 白名单变化时更新本条目，仍保留用户其它 hook
      ensureAgyToolGuard(tmp, { nodeBin: 'C:\\Program Files\\nodejs\\node.exe', tools: ['read_file'] });
      const updated = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
      expect(updated['my-custom-hook']).toEqual(userHooks['my-custom-hook']);
      expect(updated[AGY_TOOL_GUARD_HOOK_NAME].PreToolUse[0].hooks[0].command).toContain('--allow=read_file');

      // 损坏的 hooks.json 不覆盖
      expect(mergeAgyHooksJson('{bad json', { PreToolUse: [] })).toBeNull();
      expect(mergeAgyHooksJson('[]', { PreToolUse: [] })).toBeNull();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('agy-tool-guard.mjs 决策逻辑：白名单 allow、非白名单 deny、坏输入 deny 且始终 exit 0', () => {
    const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-')), 'cosyee-tool-guard.mjs');
    fs.writeFileSync(script, AGY_TOOL_GUARD_SCRIPT, 'utf8');
    const runGuard = (input: string, extraArgs = ['--allow=read_file,write_file,edit_file,run_command,search_web']) => {
      const r = spawnSync(process.execPath, [script, ...extraArgs], {
        input,
        encoding: 'utf8',
      });
      expect(r.status).toBe(0);
      return JSON.parse(r.stdout.trim());
    };

    expect(runGuard(JSON.stringify({ toolCall: { name: 'read_file', args: {} } }))).toEqual({ decision: 'allow' });
    expect(runGuard(JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }))).toEqual({
      decision: 'allow',
    });

    const denied = runGuard(JSON.stringify({ toolCall: { name: 'manage_task', args: {} } }));
    expect(denied.decision).toBe('deny');
    expect(denied.reason).toContain('manage_task');

    // 坏输入全部默认 deny
    expect(runGuard('')).toMatchObject({ decision: 'deny' });
    expect(runGuard('{not-json')).toMatchObject({ decision: 'deny' });
    expect(runGuard(JSON.stringify({}))).toMatchObject({ decision: 'deny' });
    expect(runGuard(JSON.stringify({ toolCall: { name: '' } }))).toMatchObject({ decision: 'deny' });
    expect(runGuard(JSON.stringify({ toolCall: { name: 123 } }))).toMatchObject({ decision: 'deny' });
  });

  it('compactSession：发 /compact，正常结束即 ok:true；after 只在用量回落时报告；取消 / 非 end_turn 返回 ok:false', async () => {
    const makeCtx = (opts: {
      before?: number;
      afterViaUpdate?: number;
      afterViaLast?: number;
      stopReason?: string;
    }) => {
      let currentTokens = opts.before;
      const listeners = new Set<(u: Json) => void>();
      const forwarded: Json[] = [];
      const requests: Array<{ method: string; params: Json }> = [];
      const ctx: AcpCompactContext = {
        sessionId: 's-compact',
        account: { id: 'a1', dir: null },
        variant: '',
        cwd: '/w',
        signal: new AbortController().signal,
        request: async (method, params) => {
          requests.push({ method, params });
          if (opts.afterViaUpdate !== undefined) {
            for (const fn of listeners) {
              fn({ sessionUpdate: 'usage_update', used: opts.afterViaUpdate, size: 200000 });
            }
          }
          if (opts.afterViaLast !== undefined) {
            currentTokens = opts.afterViaLast;
          }
          return { stopReason: opts.stopReason ?? 'end_turn' };
        },
        onSessionUpdate: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        lastContextTokens: () => currentTokens,
        closeSession: async () => {},
        spawnSpecFor: () => ({ command: 'agy', args: [], env: {}, verbatim: false }),
        onUpdate: (u) => void forwarded.push(u),
      };
      return { ctx, requests, forwarded, listeners };
    };

    // 用量通过 usage_update 回落 -> ok: true，带 after
    const c1 = makeCtx({ before: 19433, afterViaUpdate: 11478 });
    const r1 = await agyAcpFlavor.compactSession!(c1.ctx);
    expect(r1).toEqual({ ok: true, before: 19433, after: 11478 });
    expect(c1.requests).toEqual([
      { method: 'session/prompt', params: { sessionId: 's-compact', prompt: [{ type: 'text', text: '/compact' }] } },
    ]);
    expect(c1.forwarded).toHaveLength(1);
    expect(c1.listeners.size).toBe(0);

    // 实测：/compact 期间的 usage_update 是摘要请求本身的用量（大于压缩前）-> 仍 ok: true，不报 after
    const c2 = makeCtx({ before: 41803, afterViaUpdate: 45886 });
    expect(await agyAcpFlavor.compactSession!(c2.ctx)).toEqual({ ok: true, before: 41803 });

    // 没有 usage_update -> ok: true，不报 after
    const c3 = makeCtx({ before: 19433 });
    expect(await agyAcpFlavor.compactSession!(c3.ctx)).toEqual({ ok: true, before: 19433 });

    // 压缩前用量未知 -> ok: true，不报 before / after
    const c5 = makeCtx({ before: undefined, afterViaUpdate: 11478 });
    expect(await agyAcpFlavor.compactSession!(c5.ctx)).toEqual({ ok: true });

    // 压缩被取消 -> ok: false
    const c6 = makeCtx({ before: 19433, afterViaUpdate: 11478, stopReason: 'cancelled' });
    expect(await agyAcpFlavor.compactSession!(c6.ctx)).toEqual({ ok: false, before: 19433, detail: '压缩被取消' });

    // 其它非 end_turn -> ok: false
    const c7 = makeCtx({ before: 19433, stopReason: 'refusal' });
    expect(await agyAcpFlavor.compactSession!(c7.ctx)).toMatchObject({ ok: false, detail: '压缩未正常结束（refusal）' });
  });
});

describe('agy 额度用完：回答只有额度提示时按出错结束', () => {
  const QUOTA = '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h36m4s.\n';

  it('agyQuotaError 识别额度提示并带上重置时间；普通回答不受影响', () => {
    expect(agyQuotaError(QUOTA, { id: 'default', dir: null })).toBe('Antigravity 账号额度已用完，约 3h36m4s 后重置：请换一个账号或稍后再试');
    expect(agyQuotaError(QUOTA, { id: 'a1', dir: '/x', label: '工作号' })).toContain('Antigravity 账号「工作号」额度已用完');
    expect(agyQuotaError('Individual quota reached.', { id: 'a1', dir: '/x' })).toBe('Antigravity 账号「a1」额度已用完：请换一个账号或稍后再试');
    expect(agyQuotaError('结论：没有问题。Individual quota reached 只是日志里的一句', { id: 'a1', dir: '/x' })).toBeNull();
    expect(agyQuotaError('', { id: 'a1', dir: '/x' })).toBeNull();
  });

  it('agyQuotaError 识别第三方模型（Claude 等）额度用完的提示', () => {
    const THIRD = '\n⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h32m15s.\n';
    expect(agyQuotaError(THIRD, { id: 'a1', dir: '/x' })).toBe('Antigravity 账号「a1」的 Claude 等第三方模型额度已用完，约 4h32m15s 后重置：请改用 Gemini 模型、换一个账号或稍后再试');
    expect(agyQuotaError('说明：Third-party quota reached 出现在日志里', { id: 'a1', dir: '/x' })).toBeNull();
  });

  it('agyQuotaError 识别账号被停用（违反服务条款）的提示', () => {
    const DISABLED = '\n⚠ This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.\n';
    expect(agyQuotaError(DISABLED, { id: 'a1', dir: '/x' })).toBe('Antigravity 账号「a1」已被 Google 停用（违反服务条款）：请换一个账号，或按提示提交申诉');
    expect(agyQuotaError(DISABLED, { id: 'default', dir: null })).toContain('Antigravity 账号已被 Google 停用');
    expect(agyQuotaError('日志里提到 This service has been disabled in this account 这句话', { id: 'a1', dir: '/x' })).toBeNull();
  });

  it('agyUpstreamError 识别回答结尾的上游接口报错（含已有输出之后）；正文里提到不算', () => {
    const ERR = '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n';
    expect(agyUpstreamError(ERR)).toBe('Antigravity 上游接口报错：NOT_FOUND (code 404): Requested entity was not found.');
    expect(agyUpstreamError(`已读完相关文件，开始改代码。${ERR}`)).toBe('Antigravity 上游接口报错：NOT_FOUND (code 404): Requested entity was not found.');
    expect(agyUpstreamError('排查结论：接口返回 NOT_FOUND (code 404): Requested entity was not found. 是因为路径写错，已修复。')).toBeNull();
    expect(agyUpstreamError('⚠ NOT_FOUND (code 404): x\n\n后面还有正常内容')).toBeNull();
    expect(agyUpstreamError('')).toBeNull();
    expect(agyAcpFlavor.resultError!({ response: ERR, stopReason: 'end_turn', toolCalls: 15 } as never, { id: 'a1', dir: '/x' })).toContain('NOT_FOUND (code 404)');
  });

  it('pool 把额度提示变成 BackendError，带会话与账号', async () => {
    const { pool } = h({ flavor: agyAcpFlavor }, (m, c) => {
      if (m.method !== 'session/prompt') return undefined;
      c.update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: QUOTA } });
      return { result: { stopReason: 'end_turn' } };
    });
    const e = await pool.run(runOpts()).catch((x) => x);
    expect(e).toBeInstanceOf(BackendError);
    expect(e.message).toContain('额度已用完');
    expect(e.sessionId).toBe('s1');
  });
});

describe('AcpBackend.compact（宿主按需压缩）', () => {
  function baseFlavor(compactSession?: AcpFlavor['compactSession']): AcpFlavor {
    return {
      id: 'fake',
      label: 'Fake',
      spawnArgs: () => ['--acp'],
      spawnEnv: (acc) => ({ FAKE_ACCOUNT: acc.id }),
      notLoggedInMessage: () => 'not logged in',
      parseModels: () => null,
      ...(compactSession ? { compactSession } : {}),
    };
  }

  it.each(['session/load', 'request', 'spawnSpecFor'])('压缩在 %s 前失效，禁止请求和临时启动', async phase => {
    let generation = 1;
    const compact = vi.fn(async (ctx: AcpCompactContext) => {
      generation++;
      if (phase === 'request') await ctx.request('custom/compact', {});
      else ctx.spawnSpecFor();
      return { ok: true };
    });
    const { pool, all } = h({ flavor: baseFlavor(compact), executionGeneration: () => generation }, m => {
      if (phase === 'session/load' && m.method === phase) generation++;
      return undefined;
    });
    const result = await pool.compact({ binPath: 'fake', cwd: process.cwd(), sessionId: 's', accountId: 'default',
      signal: new AbortController().signal });
    expect(result).toMatchObject({ ok: false, detail: expect.stringContaining('失效') });
    expect(compact).toHaveBeenCalledTimes(phase === 'session/load' ? 0 : 1);
    expect(all('custom/compact')).toHaveLength(0);
    expect(pool.runningCount()).toBe(0);
  });

  it('flavor 未实现 compactSession 时，AcpBackend.compact 为 undefined', () => {
    const flavor = baseFlavor();
    const { pool } = h({ flavor });
    const backend = new AcpBackend({ flavor, pool, binPath: 'fake-bin' });
    expect(backend.compact).toBeUndefined();
  });

  it('命中已加载的空闲会话不重复 load；期间标 busy 防止并发；lastContextTokens 取最近 usage_update.used', async () => {
    let releaseCompact!: () => void;
    let observedBefore: number | undefined;
    let observedSpec: ReturnType<AcpCompactContext['spawnSpecFor']> | undefined;
    const flavor = baseFlavor(async (ctx) => {
      observedBefore = ctx.lastContextTokens();
      observedSpec = ctx.spawnSpecFor(['--resume', ctx.sessionId]);
      await new Promise<void>((r) => {
        releaseCompact = r;
      });
      await ctx.request('custom/compact', { sessionId: ctx.sessionId });
      return { ok: true, before: observedBefore, after: 12_000 };
    });

    const { pool, children } = h({ flavor }, (m, c) => {
      if (m.method === 'session/prompt') {
        c.update(m.params.sessionId, { sessionUpdate: 'usage_update', used: 0, size: 200_000 });
        c.update(m.params.sessionId, { sessionUpdate: 'usage_update', used: 55_000, size: 200_000 });
        return { result: { stopReason: 'end_turn' } };
      }
      return undefined;
    });
    const backend = new AcpBackend({ flavor, pool, binPath: 'fake-bin' });
    expect(backend.compact).toBeTypeOf('function');

    const runRes = await backend.run({ cwd: process.cwd(), prompt: 'hi', signal: new AbortController().signal });
    expect(pool.stats()).toEqual({ processes: 1, sessions: 1, busy: 0 });

    const pCompact = backend.compact!({
      cwd: process.cwd(),
      sessionId: runRes.sessionId,
      accountId: 'default',
      signal: new AbortController().signal,
    });
    await until(() => typeof releaseCompact === 'function');
    // 压缩进行中：会话已标 busy，并发 compact 直接返回 ok:false
    expect(pool.stats().busy).toBe(1);
    const dup = await backend.compact!({
      cwd: process.cwd(),
      sessionId: runRes.sessionId,
      accountId: 'default',
      signal: new AbortController().signal,
    });
    expect(dup.ok).toBe(false);

    releaseCompact();
    const res = await pCompact;
    expect(res).toEqual({ ok: true, before: 55_000, after: 12_000 });
    expect(observedBefore).toBe(55_000);
    expect(observedSpec!.args).toEqual(['--acp', '--resume', runRes.sessionId]);
    expect(observedSpec!.env.FAKE_ACCOUNT).toBe('default');
    // 复用已有进程且未调 session/load
    expect(children).toHaveLength(1);
    expect(children[0]!.methods()).not.toContain('session/load');
    expect(children[0]!.methods()).toContain('custom/compact');
    // 结束后恢复空闲
    expect(pool.stats()).toEqual({ processes: 1, sessions: 1, busy: 0 });
  });

  it('会话不在任何进程里时走 session/load 加载后再压缩', async () => {
    const flavor = baseFlavor(async (ctx) => {
      await ctx.request('custom/compact', { sessionId: ctx.sessionId });
      return { ok: true };
    });
    const { pool, children } = h({ flavor });
    const backend = new AcpBackend({ flavor, pool, binPath: 'fake-bin' });

    const res = await backend.compact!({
      cwd: process.cwd(),
      sessionId: 'cold-sid',
      accountId: 'default',
      signal: new AbortController().signal,
    });
    expect(res).toEqual({ ok: true });
    expect(children).toHaveLength(1);
    expect(children[0]!.methods()).toEqual(['initialize', 'session/load', 'custom/compact']);
    expect(pool.stats()).toEqual({ processes: 1, sessions: 1, busy: 0 });
  });

  it('会话正忙（run 执行中）时 compact 立即返回 ok:false', async () => {
    let promptId = 0;
    const flavor = baseFlavor(async () => ({ ok: true }));
    const { pool, children } = h({ flavor }, (m) => {
      if (m.method === 'session/prompt') {
        promptId = m.id;
        return 'none';
      }
      return undefined;
    });
    const backend = new AcpBackend({ flavor, pool, binPath: 'fake-bin' });

    const runP = backend.run({ cwd: process.cwd(), prompt: 'busy', signal: new AbortController().signal });
    await until(() => promptId > 0);

    const compactRes = await backend.compact!({
      cwd: process.cwd(),
      sessionId: 's1',
      accountId: 'default',
      signal: new AbortController().signal,
    });
    expect(compactRes.ok).toBe(false);

    children[0]!.reply(promptId, { stopReason: 'end_turn' });
    await runP;
    expect(pool.stats()).toEqual({ processes: 1, sessions: 1, busy: 0 });
  });

  it('closeSession 严格 await session/close 返回后再从 proc.sessions 删除，之后 request 报错', async () => {
    let closeReqId = 0;
    let afterCloseRequestErr: string | null = null;
    const flavor = baseFlavor(async (ctx) => {
      await ctx.closeSession();
      try {
        await ctx.request('session/prompt', { sessionId: ctx.sessionId, prompt: [] });
      } catch (e) {
        afterCloseRequestErr = e instanceof Error ? e.message : String(e);
      }
      return { ok: true };
    });
    const { pool, children } = h({ flavor }, (m) => {
      if (m.method === 'session/close') {
        closeReqId = m.id;
        return 'none';
      }
      return undefined;
    });
    const backend = new AcpBackend({ flavor, pool, binPath: 'fake-bin' });
    const runRes = await backend.run({ cwd: process.cwd(), prompt: 'hi', signal: new AbortController().signal });

    const compactP = backend.compact!({
      cwd: process.cwd(),
      sessionId: runRes.sessionId,
      accountId: 'default',
      signal: new AbortController().signal,
    });
    await until(() => closeReqId > 0);
    // session/close 尚未返回时，会话仍在 proc.sessions 中
    expect(pool.stats().sessions).toBe(1);

    children[0]!.reply(closeReqId, {});
    const res = await compactP;
    expect(res).toEqual({ ok: true });
    expect(pool.stats().sessions).toBe(0);
    expect(afterCloseRequestErr).toContain('已关闭');
  });

  it('signal 取消时结束等待并恢复会话空闲', async () => {
    const flavor = baseFlavor(async (ctx) => {
      await ctx.request('slow/compact', { sessionId: ctx.sessionId });
      return { ok: true };
    });
    let slowId = 0;
    const { pool } = h({ flavor }, (m) => {
      if (m.method === 'slow/compact') {
        slowId = m.id;
        return 'none';
      }
      return undefined;
    });
    const backend = new AcpBackend({ flavor, pool, binPath: 'fake-bin' });
    const runRes = await backend.run({ cwd: process.cwd(), prompt: 'hi', signal: new AbortController().signal });

    const ac = new AbortController();
    const compactP = backend.compact!({
      cwd: process.cwd(),
      sessionId: runRes.sessionId,
      accountId: 'default',
      signal: ac.signal,
    });
    await until(() => slowId > 0);
    ac.abort();
    await expect(compactP).rejects.toThrow('已取消');
    expect(pool.stats()).toEqual({ processes: 1, sessions: 1, busy: 0 });
  });

  it('CodeBuddy：发 /compact，识别完成标记与 usage_update 返回 before/after；轮内错误返回 ok:false', async () => {
    let failNext = false;
    let bigAfter = false;
    const { pool, children } = h({ flavor: codebuddyAcpFlavor }, (m, c) => {
      if (m.method !== 'session/prompt') return undefined;
      const text = m.params.prompt?.[0]?.text;
      if (text === '/compact') {
        if (failNext) {
          return { error: { code: -32603, message: 'history_changed' } };
        }
        c.update(m.params.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: { 'codebuddy.ai/isCompactInternal': true, compactType: 'user-command' },
        });
        c.update(m.params.sessionId, { sessionUpdate: 'usage_update', used: bigAfter ? 900_000 : 40_017, size: 200_000 });
        return { result: { stopReason: 'end_turn' } };
      }
      c.update(m.params.sessionId, { sessionUpdate: 'usage_update', used: 59_464, size: 200_000 });
      return { result: { stopReason: 'end_turn' } };
    });
    const backend = new CodeBuddyBackend({ pool, binPath: 'codebuddy' });

    const runRes = await backend.run({ cwd: process.cwd(), prompt: 'hello', systemPrompt: 'SYS', signal: new AbortController().signal });
    const res = await backend.compact!({
      cwd: process.cwd(),
      sessionId: runRes.sessionId,
      accountId: 'default',
      signal: new AbortController().signal,
    });
    expect(res).toEqual({ ok: true, before: 59_464, after: 40_017 });
    // 确认发出去的正文是纯净的 /compact，没有被加系统提示词前缀
    const compactPrompt = children[0]!.prompts.at(-1)!;
    expect(compactPrompt.params.prompt).toEqual([{ type: 'text', text: '/compact' }]);

    // 压缩期间报的用量比压缩前还大（摘要请求本身的用量）：有完成标记仍 ok，但不当作 after 展示
    bigAfter = true;
    const bigRes = await backend.compact!({
      cwd: process.cwd(),
      sessionId: runRes.sessionId,
      accountId: 'default',
      signal: new AbortController().signal,
    });
    expect(bigRes.ok).toBe(true);
    expect(bigRes.before).toBeDefined();
    expect(bigRes.after).toBeUndefined();

    failNext = true;
    const errRes = await backend.compact!({
      cwd: process.cwd(),
      sessionId: runRes.sessionId,
      accountId: 'default',
      signal: new AbortController().signal,
    });
    expect(errRes.ok).toBe(false);
    expect(errRes.detail).toContain('history_changed');
  });

  it('Kiro CLI：调 _kiro/session/compact（带 value），识别 summarization_completed + context_usage；success:false 返回 ok:false', async () => {
    let mode: 'ok' | 'fail' = 'ok';
    const compactCalls: Json[] = [];
    const { pool } = h({ flavor: kirocliAcpFlavor, modelsRetryMs: 10 }, (m, c) => {
      if (m.method === 'session/new') {
        return {
          result: {
            sessionId: 'ks1',
            configOptions: [{ id: 'model', currentValue: 'auto', options: [{ value: 'auto', name: 'Auto', description: 'default', _meta: { kiro: { rateMultiplier: 1 } } }] }],
          },
        };
      }
      if (m.method === 'session/prompt') {
        c.update(m.params.sessionId, {
          sessionUpdate: 'session_info_update',
          _meta: { kiro: { kind: 'context_usage', usagePercentage: 25, breakdown: { a: { tokens: 50_000, percent: 25 } } } },
        });
        c.update(m.params.sessionId, {
          sessionUpdate: 'session_info_update',
          _meta: { kiro: { kind: 'turn_completion', turnId: 't1', status: 'success', promptTurnSummaries: [{ unit: 'credit', usage: 0.05 }] } },
        });
        return { result: { stopReason: 'end_turn' } };
      }
      if (m.method === KIRO_COMPACT_METHOD) {
        compactCalls.push(m.params);
        if (mode === 'fail') return { result: { success: false } };
        setTimeout(() => {
          c.update(m.params.sessionId, {
            sessionUpdate: 'session_info_update',
            _meta: { kiro: { kind: 'summarization_completed' } },
          });
          c.update(m.params.sessionId, {
            sessionUpdate: 'session_info_update',
            _meta: { kiro: { kind: 'context_usage', usagePercentage: 8, breakdown: { a: { tokens: 16_000, percent: 8 } } } },
          });
        }, 5);
        return { result: { success: true } };
      }
      return undefined;
    });
    const backend = new KiroCliBackend({ pool, binPath: 'kiro-cli' });

    const runRes = await backend.run({
      cwd: process.cwd(),
      prompt: 'hello',
      signal: new AbortController().signal,
      onUsage: () => {},
    });
    const okRes = await backend.compact!({
      cwd: process.cwd(),
      sessionId: runRes.sessionId,
      accountId: 'default',
      instructions: '保留关键路径',
      signal: new AbortController().signal,
    });
    expect(compactCalls[0]).toEqual({ sessionId: runRes.sessionId, value: '保留关键路径' });
    expect(okRes).toEqual({ ok: true, before: 50_000, after: 16_000 });

    mode = 'fail';
    const failRes = await backend.compact!({
      cwd: process.cwd(),
      sessionId: runRes.sessionId,
      accountId: 'default',
      signal: new AbortController().signal,
    });
    expect(failRes.ok).toBe(false);
  });
});
