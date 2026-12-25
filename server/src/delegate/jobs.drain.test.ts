import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DelegateJobInfo, DelegateNotification } from '@cosyee/shared';
import { pathKey } from '../paths.js';
import { AcpBackend, AcpPool, type AcpFlavor } from './acpPool.js';
import { BackendError, type BackendResult, type BackendRunOptions, type DelegateBackend } from './backend.js';
import { ClaudeBackend } from './claudeBackend.js';
import { createCodexAdapter } from '../engine/adapters/codex/index.js';
import type { DriverProcess } from '../engine/contract.js';
import { createDelegateBackend } from '../engine/host/delegateBackend.js';
import { createHostTestRegistry } from '../engine/runtime/testing.js';
import type { GitRunner } from './context.js';
import { type DelegateCtx, DelegateJobs, type DelegateJobsOptions } from './jobs.js';
import { accountLimiterKey, WorkspaceLimiter } from './limiter.js';
import { PiBackend } from './piBackend.js';
import { DelegateRecorder, type DelegateIdRecord, type PersistedJobs } from './recordFixture.js';

type Json = Record<string, any>;

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const noGit: GitRunner = async () => {
  throw new Error('no git');
};

async function waitUntil(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('waitUntil timeout');
    await tick(5);
  }
}

function makeFakeBackend(run?: (o: BackendRunOptions) => Promise<BackendResult>, id = 'fake'): DelegateBackend {
  return {
    id,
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

function extractConvId(res: Json): string {
  const text: string = res?.content?.[0]?.text ?? '';
  const m = /conversation_id:\s*(dlg_[0-9a-f]+)/.exec(text);
  if (!m) throw new Error(`未找到 conversation_id: ${text}`);
  return m[1]!;
}

describe('DelegateJobs.drain / cancelDrain', () => {
  const tmps: string[] = [];
  const cleanups: Array<() => void> = [];
  const mkTmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-drain-'));
    tmps.push(d);
    return d;
  };
  afterEach(async () => {
    await DelegateRecorder.closeAll();
    for (const fn of cleanups.splice(0)) fn();
    for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('纯文本回复中的任务不打断，等自然完成后归 finished 并正常通知', async () => {
    let releaseRun!: (r: BackendResult) => void;
    let runOpts: BackendRunOptions | null = null;
    const finished: DelegateNotification[] = [];
    const jobs = new DelegateJobs({
      git: noGit,
      limiter: new WorkspaceLimiter(),
      onFinish: (n) => finished.push(n),
      run: (o) => {
        runOpts = o;
        o.onSession?.('sess-text', 'default');
        o.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正在思考...' } });
        return new Promise<BackendResult>((r) => {
          releaseRun = r;
        });
      },
    });
    const ac = new AbortController();
    const res = await jobs.callTool('delegate', { agent: 'general-purpose', prompt: '写一段总结', run_in_background: true }, makeCtx(), 'tu-text', ac.signal);
    const cid = extractConvId(res);
    await waitUntil(() => runOpts !== null);

    const drainP = jobs.drain({ timeoutMs: 5000 });
    await tick(15);
    expect(runOpts!.signal.aborted).toBe(false);

    releaseRun({ stopReason: 'end_turn', response: '总结完成', sessionId: 'sess-text', toolCalls: 0 });
    const report = await drainP;

    expect(report).toEqual({ paused: [], finished: [cid], forced: [] });
    expect(jobs.list().find((j) => j.conversationId === cid)?.state).toBe('done');
    expect(finished).toHaveLength(1);
    expect(finished[0]!.status).toBe('done');
  });

  it('工具进行中等终态后协议级取消并置 paused、立即落盘、不发通知、不走失败分类/换号', async () => {
    let runOpts: BackendRunOptions | null = null;
    let runCount = 0;
    const saves: PersistedJobs[] = [];
    const finished: DelegateNotification[] = [];
    const fallbackRoute = vi.fn(() => null);
    const jobs = new DelegateJobs({
      git: noGit,
      limiter: new WorkspaceLimiter(),
      persistDebounceMs: 60_000,
      persist: {
        save: async (d) => {
          saves.push(structuredClone(d));
        },
        load: () => null,
      },
      onFinish: (n) => finished.push(n),
      run: (o) => {
        runCount++;
        runOpts = o;
        o.onSession?.('sess-tool', 'default');
        o.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'Bash', status: 'in_progress' });
        return new Promise<BackendResult>((_res, rej) => {
          o.signal.addEventListener('abort', () => rej(new BackendError('已取消', 'sess-tool', 'default')), { once: true });
        });
      },
    });

    const ctx = makeCtx({ fallbackRoute });
    const res = await jobs.callTool('delegate', { agent: 'general-purpose', prompt: '跑测试', run_in_background: true }, ctx, 'tu-tool', new AbortController().signal);
    const cid = extractConvId(res);
    await waitUntil(() => runOpts !== null);

    const drainP = jobs.drain({ timeoutMs: 5000 });
    await tick(15);
    // 工具仍在跑：不应提前取消
    expect(runOpts!.signal.aborted).toBe(false);

    // 工具终态到达：随即触发协议级取消
    runOpts!.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', rawOutput: 'ok' });
    const report = await drainP;

    expect(runOpts!.signal.aborted).toBe(true);
    expect(runOpts!.signal.reason).toBe('drain');
    expect(report).toEqual({ paused: [cid], finished: [], forced: [] });
    expect(jobs.list().find((j) => j.conversationId === cid)?.state).toBe('paused');
    expect(finished).toHaveLength(0);
    expect(runCount).toBe(1);
    expect(fallbackRoute).not.toHaveBeenCalled();
    // 立即落盘（非 60s 防抖）
    const lastSaved = saves[saves.length - 1];
    expect(lastSaved?.jobs.find((j) => j.conversationId === cid)?.state).toBe('paused');
  });

  it('前台委派在排空中暂停时返回暂停文本（非错误且不含品牌名）', async () => {
    let runOpts: BackendRunOptions | null = null;
    const jobs = new DelegateJobs({
      git: noGit,
      limiter: new WorkspaceLimiter(),
      run: (o) => {
        runOpts = o;
        o.onSession?.('sess-fg', 'default');
        o.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'Read', status: 'in_progress' });
        return new Promise<BackendResult>((_res, rej) => {
          o.signal.addEventListener('abort', () => rej(new BackendError('已取消', 'sess-fg', 'default')), { once: true });
        });
      },
    });

    const fgP = jobs.callTool('delegate', { agent: 'general-purpose', prompt: '读文件', run_in_background: false }, makeCtx(), 'tu-fg', new AbortController().signal);
    await waitUntil(() => runOpts !== null);

    const drainP = jobs.drain({ timeoutMs: 5000 });
    runOpts!.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' });
    const [fgRes, report] = await Promise.all([fgP, drainP]);

    expect(fgRes.isError).not.toBe(true);
    expect(fgRes.content[0].text).toContain('暂停');
    expect(fgRes.content[0].text).not.toMatch(/cosyee/i);
    expect(report.paused).toHaveLength(1);
  });

  it('取消前又开始了新工具：等新工具跑完再取消', async () => {
    let runOpts: BackendRunOptions | null = null;
    const jobs = new DelegateJobs({
      git: noGit,
      limiter: new WorkspaceLimiter(),
      run: (o) => {
        runOpts = o;
        o.onSession?.('sess-chain', 'default');
        o.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 't1', name: 'Read', status: 'in_progress' });
        return new Promise<BackendResult>((_res, rej) => {
          o.signal.addEventListener('abort', () => rej(new BackendError('已取消', 'sess-chain', 'default')), { once: true });
        });
      },
    });

    const res = await jobs.callTool('delegate', { agent: 'general-purpose', prompt: '链式工具', run_in_background: true }, makeCtx(), 'tu-chain', new AbortController().signal);
    const cid = extractConvId(res);
    await waitUntil(() => runOpts !== null);

    const drainP = jobs.drain({ timeoutMs: 5000 });
    await tick(10);

    // t1 结束的同时紧接着发起新工具 t2（取消微任务执行前已有新工具在跑）
    runOpts!.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
    runOpts!.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 't2', name: 'Edit', status: 'in_progress' });
    await tick(15);
    expect(runOpts!.signal.aborted).toBe(false);

    // 等 t2 结束后才取消
    runOpts!.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'completed' });
    const report = await drainP;

    expect(runOpts!.signal.aborted).toBe(true);
    expect(report).toEqual({ paused: [cid], finished: [], forced: [] });
    expect(jobs.list().find((j) => j.conversationId === cid)?.state).toBe('paused');
  });

  it('纯文本回复期间开始 drain，中途又发起新工具：等该工具结束后取消并置 paused', async () => {
    let runOpts: BackendRunOptions | null = null;
    const jobs = new DelegateJobs({
      git: noGit,
      limiter: new WorkspaceLimiter(),
      run: (o) => {
        runOpts = o;
        o.onSession?.('sess-late-tool', 'default');
        o.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '先分析一下' } });
        return new Promise<BackendResult>((_res, rej) => {
          o.signal.addEventListener('abort', () => rej(new BackendError('已取消', 'sess-late-tool', 'default')), { once: true });
        });
      },
    });

    const res = await jobs.callTool('delegate', { agent: 'general-purpose', prompt: '先分析再改', run_in_background: true }, makeCtx(), 'tu-late', new AbortController().signal);
    const cid = extractConvId(res);
    await waitUntil(() => runOpts !== null);

    const drainP = jobs.drain({ timeoutMs: 5000 });
    await tick(10);
    expect(runOpts!.signal.aborted).toBe(false);

    // 排空开始后模型又发起了新工具调用
    runOpts!.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 't-late', name: 'Read', status: 'in_progress' });
    await tick(10);
    expect(runOpts!.signal.aborted).toBe(false);

    // 等新工具结束后触发取消
    runOpts!.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 't-late', status: 'completed' });
    const report = await drainP;

    expect(runOpts!.signal.aborted).toBe(true);
    expect(report).toEqual({ paused: [cid], finished: [], forced: [] });
    expect(jobs.list().find((j) => j.conversationId === cid)?.state).toBe('paused');
  });

  it('超时未停下的任务强制 abort，仍置 paused 并归 forced', async () => {
    let runOpts: BackendRunOptions | null = null;
    const finished: DelegateNotification[] = [];
    const jobs = new DelegateJobs({
      git: noGit,
      limiter: new WorkspaceLimiter(),
      onFinish: (n) => finished.push(n),
      run: (o) => {
        runOpts = o;
        o.onSession?.('sess-hang', 'default');
        o.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'stuck', name: 'Bash', status: 'in_progress' });
        // 永不主动返回（甚至不理会 abort）
        return new Promise<BackendResult>(() => {});
      },
    });

    const res = await jobs.callTool('delegate', { agent: 'general-purpose', prompt: '卡住', run_in_background: true }, makeCtx(), 'tu-hang', new AbortController().signal);
    const cid = extractConvId(res);
    await waitUntil(() => runOpts !== null);

    const report = await jobs.drain({ timeoutMs: 40 });
    expect(runOpts!.signal.aborted).toBe(true);
    expect(report).toEqual({ paused: [], finished: [], forced: [cid] });
    expect(jobs.list().find((j) => j.conversationId === cid)?.state).toBe('paused');
    expect(finished).toHaveLength(0);
  });

  it('draining 时新委派（前台/后台）一律不启动并返回提示文本；已排队未开始任务保持排队并落盘', async () => {
    const limiter = new WorkspaceLimiter(1);
    const startedPrompts: string[] = [];
    const optsList: BackendRunOptions[] = [];
    const saves: PersistedJobs[] = [];
    const jobs = new DelegateJobs({
      git: noGit,
      limiter,
      persist: {
        save: async (d) => {
          saves.push(structuredClone(d));
        },
        load: () => null,
      },
      run: (o) => {
        startedPrompts.push(o.prompt);
        optsList.push(o);
        o.onSession?.(`sess-${optsList.length}`, 'default');
        o.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: `t-${optsList.length}`, name: 'Bash', status: 'in_progress' });
        return new Promise<BackendResult>((_res, rej) => {
          o.signal.addEventListener('abort', () => rej(new BackendError('已取消', `sess-${optsList.length}`, 'default')), { once: true });
        });
      },
    });

    const ctx = makeCtx();
    const r1 = await jobs.callTool('delegate', { agent: 'general-purpose', prompt: '任务一', run_in_background: true }, ctx, 'tu-1', new AbortController().signal);
    const cid1 = extractConvId(r1);
    await waitUntil(() => optsList.length === 1);

    // 任务二因工作区名额满进入排队
    const r2 = await jobs.callTool('delegate', { agent: 'general-purpose', prompt: '任务二', run_in_background: true }, ctx, 'tu-2', new AbortController().signal);
    const cid2 = extractConvId(r2);
    await tick(15);
    expect(optsList).toHaveLength(1);

    const drainP = jobs.drain({ timeoutMs: 5000 });

    // draining 期间新委派（后台 & 前台）都被拒且不启动
    const rejectBg = await jobs.callTool('delegate', { agent: 'general-purpose', prompt: '新后台', run_in_background: true }, ctx, 'tu-3', new AbortController().signal);
    const rejectFg = await jobs.callTool('delegate', { agent: 'general-purpose', prompt: '新前台', run_in_background: false }, ctx, 'tu-4', new AbortController().signal);
    for (const rej of [rejectBg, rejectFg]) {
      expect(rej.isError).not.toBe(true);
      expect(rej.content[0].text).toBe('服务即将重启，重启后再试。');
      expect(rej.content[0].text).not.toMatch(/cosyee/i);
    }

    // 结束任务一的工具，触发排空暂停
    optsList[0]!.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 't-1', status: 'completed' });
    const report = await drainP;

    expect(report).toEqual({ paused: [cid1], finished: [], forced: [] });
    // 任务二没有在 drain 期间启动
    expect(startedPrompts).toHaveLength(1);
    const lastSaved = saves[saves.length - 1]!;
    expect(lastSaved.jobs.find((j) => j.conversationId === cid1)?.state).toBe('paused');
    expect(lastSaved.jobs.find((j) => j.conversationId === cid2)?.state).toBe('running');
  });

  it('paused 落盘与重启后 restore() 自动续跑', async () => {
    const dir = mkTmp();
    const rec = new DelegateRecorder(dir);
    const sid = 'sess-main-1';
    let firstOpts: BackendRunOptions | null = null;

    const jobs1 = new DelegateJobs({
      git: noGit,
      limiter: new WorkspaceLimiter(),
      ...rec.ports(sid),
      run: (o) => {
        firstOpts = o;
        o.onSession?.('backend-sid-1', 'default');
        o.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'Bash', status: 'in_progress' });
        return new Promise<BackendResult>((_res, rej) => {
          o.signal.addEventListener('abort', () => rej(new BackendError('已取消', 'backend-sid-1', 'default')), { once: true });
        });
      },
    });

    const r = await jobs1.callTool('delegate', { agent: 'general-purpose', prompt: '初始任务', run_in_background: true }, makeCtx(), 'tu-p1', new AbortController().signal);
    const cid = extractConvId(r);
    await waitUntil(() => firstOpts !== null);

    const drainP = jobs1.drain({ timeoutMs: 5000 });
    firstOpts!.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' });
    await drainP;

    // 验证磁盘上确为 paused
    const disk = rec.readJobs(sid);
    expect(disk?.jobs.find((j) => j.conversationId === cid)?.state).toBe('paused');

    // 模拟重启：新建 DelegateJobs，restore() 对 paused 走 resumeInterruptedJob
    const resumedCalls: BackendRunOptions[] = [];
    const notifications: DelegateNotification[] = [];
    const jobs2 = new DelegateJobs({
      git: noGit,
      limiter: new WorkspaceLimiter(),
      ...rec.ports(sid),
      resolveResumeCtx: () => makeCtx(),
      onFinish: (n) => notifications.push(n),
      run: async (o) => {
        resumedCalls.push(o);
        return { stopReason: 'end_turn', response: '续跑完成', sessionId: o.sessionId ?? 'backend-sid-1', toolCalls: 1 };
      },
    });

    await waitUntil(() => notifications.length === 1);
    expect(resumedCalls).toHaveLength(1);
    expect(resumedCalls[0]!.sessionId).toBe('backend-sid-1');
    expect(resumedCalls[0]!.prompt).toContain('继续完成原任务');
    expect(jobs2.list().find((j) => j.conversationId === cid)?.state).toBe('done');
    expect(notifications[0]!.status).toBe('done');
    await jobs2.flushPersist();
  });

  it('cancelDrain() 恢复：paused 任务立即续跑，排队任务继续启动，新委派放行', async () => {
    const limiter = new WorkspaceLimiter(1);
    const calls: BackendRunOptions[] = [];
    const notifications: DelegateNotification[] = [];
    const idStore = new Map<string, DelegateIdRecord>();
    let firstRun = true;

    const jobs = new DelegateJobs({
      git: noGit,
      limiter,
      ids: {
        saveId: async (id, r) => void idStore.set(id, r),
        readId: async (id) => idStore.get(id) ?? null,
      },
      onFinish: (n) => notifications.push(n),
      run: (o) => {
        calls.push(o);
        if (firstRun) {
          firstRun = false;
          o.onSession?.('sess-cancel-1', 'default');
          o.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'Bash', status: 'in_progress' });
          return new Promise<BackendResult>((_res, rej) => {
            o.signal.addEventListener('abort', () => rej(new BackendError('已取消', 'sess-cancel-1', 'default')), { once: true });
          });
        }
        return Promise.resolve({ stopReason: 'end_turn', response: '已恢复完成', sessionId: o.sessionId ?? 'sess-new', toolCalls: 0 });
      },
    });

    const ctx = makeCtx();
    const r1 = await jobs.callTool('delegate', { agent: 'general-purpose', prompt: '原任务', run_in_background: true }, ctx, 'tu-c1', new AbortController().signal);
    const cid1 = extractConvId(r1);
    await waitUntil(() => calls.length === 1);

    // 第二个任务排队
    const r2 = await jobs.callTool('delegate', { agent: 'general-purpose', prompt: '排队任务', run_in_background: true }, ctx, 'tu-c2', new AbortController().signal);
    const cid2 = extractConvId(r2);
    await tick(10);

    const drainP = jobs.drain({ timeoutMs: 5000 });
    calls[0]!.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' });
    const report = await drainP;
    expect(report).toEqual({ paused: [cid1], finished: [], forced: [] });
    expect(jobs.list().find((j) => j.conversationId === cid1)?.state).toBe('paused');

    // 放弃排空：paused 续跑 + 排队任务启动 + 新委派放行
    jobs.cancelDrain();

    const r3 = await jobs.callTool('delegate', { agent: 'general-purpose', prompt: '恢复后新任务', run_in_background: true }, ctx, 'tu-c3', new AbortController().signal);
    const cid3 = extractConvId(r3);

    await waitUntil(() => notifications.length === 3);
    expect(jobs.list().find((j) => j.conversationId === cid1)?.state).toBe('done');
    expect(jobs.list().find((j) => j.conversationId === cid2)?.state).toBe('done');
    expect(jobs.list().find((j) => j.conversationId === cid3)?.state).toBe('done');
    // 原任务续跑带上了原 sessionId
    expect(calls.some((c) => c.sessionId === 'sess-cancel-1')).toBe(true);
  });

  // ───────────── 各后端取消方式集成验证 ─────────────

  it('ACP 后端：工具终态后发送 session/cancel，不杀进程，任务置 paused', async () => {
    const receivedMethods: string[] = [];
    let emitUpdate!: (u: Json) => void;
    let finishPrompt!: (stopReason: string) => void;
    const kill = vi.fn();

    const spawn = vi.fn(() => {
      const ee = new EventEmitter() as any;
      ee.stdout = new PassThrough();
      ee.stderr = new PassThrough();
      ee.pid = 4100;
      const send = (o: Json) => void ee.stdout.write(JSON.stringify(o) + '\n');
      let buf = '';
      ee.stdin = new Writable({
        write(chunk, _enc, cb) {
          buf += chunk.toString();
          let i: number;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            if (!line.trim()) continue;
            const m = JSON.parse(line);
            receivedMethods.push(m.method);
            if (m.method === 'initialize') {
              send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });
            } else if (m.method === 'session/new') {
              send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'acp-sess-1' } });
            } else if (m.method === 'session/prompt') {
              emitUpdate = (u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-sess-1', update: u } });
              finishPrompt = (stopReason) => send({ jsonrpc: '2.0', id: m.id, result: { stopReason } });
              emitUpdate({ sessionUpdate: 'tool_call', toolCallId: 'acp-t1', name: 'Bash', status: 'in_progress' });
            } else if (m.method === 'session/cancel') {
              finishPrompt('cancelled');
            }
          }
          cb();
        },
      });
      return ee;
    });

    const flavor: AcpFlavor = {
      id: 'agy',
      label: 'FakeACP',
      spawnArgs: () => [],
      notLoggedInMessage: () => 'not logged in',
      parseModels: () => null,
    };
    const pool = new AcpPool({ flavor, spawn: spawn as any, kill, cancelGraceMs: 2000 });
    cleanups.push(() => pool.dispose());
    const backend = new AcpBackend({ flavor, pool, binPath: '/fake/acp' });

    const jobs = new DelegateJobs({ git: noGit, limiter: new WorkspaceLimiter() });
    const ctx = makeCtx({ backend });
    const res = await jobs.callTool('delegate', { agent: 'general-purpose', prompt: 'run acp', run_in_background: true }, ctx, 'tu-acp', new AbortController().signal);
    const cid = extractConvId(res);
    await waitUntil(() => typeof emitUpdate === 'function');
    await tick(10);

    const drainP = jobs.drain({ timeoutMs: 5000 });
    await tick(15);
    expect(receivedMethods).not.toContain('session/cancel');

    emitUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'acp-t1', status: 'completed', rawOutput: 'done' });
    const report = await drainP;

    expect(receivedMethods).toContain('session/cancel');
    expect(kill).not.toHaveBeenCalled();
    expect(report).toEqual({ paused: [cid], finished: [], forced: [] });
    expect(jobs.list().find((j) => j.conversationId === cid)?.state).toBe('paused');
  });

  it('Codex 后端：在 item/completed 之后才发送 turn/interrupt，任务置 paused', async () => {
    const dir = mkTmp();
    const events: string[] = [];
    let sendNotif!: (method: string, params: Json) => void;
    const stopSpy = vi.fn();
    const exits: Array<() => void> = [];

    const spawn = vi.fn((): DriverProcess => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let exit!: () => void;
      const exited: DriverProcess['exited'] = new Promise((resolve) => {
        exit = () => resolve({ code: 0, signal: null });
      });
      exits.push(exit);
      const send = (o: Json) => void stdout.write(JSON.stringify(o) + '\n');
      sendNotif = (method, params) => send({ method, params });
      let buf = '';
      const stdin = new Writable({
        write(chunk, _enc, cb) {
          buf += chunk.toString();
          let i: number;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            if (!line.trim()) continue;
            const m = JSON.parse(line);
            if (m.method === 'initialize') {
              send({ id: m.id, result: { userAgent: 'codex/0.179.0' } });
            } else if (m.method === 'model/list') {
              send({ id: m.id, result: { data: [{ model: 'gpt-5', displayName: 'GPT-5', isDefault: true, supportedReasoningEfforts: [], defaultReasoningEffort: null }] } });
            } else if (m.method === 'thread/start') {
              send({ id: m.id, result: { thread: { id: 'th-1' }, model: 'gpt-5' } });
            } else if (m.method === 'turn/start') {
              send({ id: m.id, result: { turn: { id: 'turn-1' } } });
              sendNotif('turn/started', { threadId: 'th-1', turn: { id: 'turn-1', status: 'inProgress' } });
              sendNotif('item/started', {
                threadId: 'th-1',
                turnId: 'turn-1',
                item: { id: 'cmd-1', type: 'commandExecution', command: 'npm test', status: 'inProgress' },
              });
            } else if (m.method === 'turn/interrupt') {
              events.push('turn/interrupt');
              send({ id: m.id, result: {} });
              sendNotif('turn/completed', { threadId: 'th-1', turn: { id: 'turn-1', status: 'interrupted' } });
            } else if (m.id != null) {
              send({ id: m.id, result: {} });
            }
          }
          cb();
        },
      });
      const child = Object.assign(new PassThrough(), { stdin, stdout, stderr }) as unknown as DriverProcess['child'];
      return {
        child,
        pid: 4200,
        exited,
        async stop() {
          stopSpy();
          exit();
          await exited;
        },
      };
    });

    const adapter = createCodexAdapter({
      machine: 'local',
      cli: { command: 'fake-codex', version: '0.179.0' },
      accounts: {
        list: () => ({ list: [{ id: 'default', label: 'Default', active: true, loggedIn: true }] }),
        accountFor: () => ({ dir }),
      },
    });
    const registry = createHostTestRegistry([adapter], { spawn, workRoot: dir, skills: [], mcp: [], cosyeeTools: [] });
    try {
      const backend = await createDelegateBackend(registry, 'codex');
      const jobs = new DelegateJobs({ git: noGit, limiter: new WorkspaceLimiter() });
      const ctx = makeCtx({ backend, cwd: dir });
      const res = await jobs.callTool('delegate', { agent: 'general-purpose', prompt: 'run codex', run_in_background: true }, ctx, 'tu-codex', new AbortController().signal);
      const cid = extractConvId(res);
      await waitUntil(() => typeof sendNotif === 'function' && jobs.list()[0]?.state === 'running');
      await tick(20);

      const drainP = jobs.drain({ timeoutMs: 5000 });
      await tick(20);
      // 命令未结束前绝不发 turn/interrupt
      expect(events).toEqual([]);

      events.push('item/completed');
      sendNotif('item/completed', {
        threadId: 'th-1',
        turnId: 'turn-1',
        item: { id: 'cmd-1', type: 'commandExecution', command: 'npm test', status: 'completed', exitCode: 0, aggregatedOutput: 'ok' },
      });
      const report = await drainP;

      expect(events).toEqual(['item/completed', 'turn/interrupt']);
      expect(stopSpy).not.toHaveBeenCalled();
      expect(report).toEqual({ paused: [cid], finished: [], forced: [] });
      expect(jobs.list().find((j) => j.conversationId === cid)?.state).toBe('paused');
    } finally {
      for (const exit of exits) exit();
      await registry.dispose();
    }
  });

  it('Pi 后端：在 tool_execution_end 之后发送 abort，任务置 paused', async () => {
    const dir = mkTmp();
    const events: string[] = [];
    let sendEv!: (o: Json) => void;
    const kill = vi.fn();

    const spawn = vi.fn(() => {
      const ee = new EventEmitter() as any;
      ee.stdin = new PassThrough();
      ee.stdout = new PassThrough();
      ee.stderr = new PassThrough();
      ee.pid = 4300;
      ee.exitCode = null;
      ee.exit = (code = 0) => {
        if (ee.exitCode !== null) return;
        ee.exitCode = code;
        ee.emit('exit', code, null);
      };
      sendEv = (o: Json) => {
        if (ee.exitCode === null) ee.stdout.write(JSON.stringify(o) + '\n');
      };
      let buf = '';
      ee.stdin.setEncoding('utf8');
      ee.stdin.on('data', (d: string) => {
        buf += d;
        let i: number;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (!line.trim()) continue;
          const cmd = JSON.parse(line);
          if (cmd.type === 'get_available_models') {
            sendEv({ type: 'response', id: cmd.id, command: cmd.type, success: true, data: { models: [{ id: 'm1', name: 'M1', provider: 'prov', reasoning: false }] } });
          } else if (cmd.type === 'get_state') {
            sendEv({ type: 'response', id: cmd.id, command: cmd.type, success: true, data: { model: { id: 'm1', provider: 'prov', contextWindow: 100_000 }, thinkingLevel: 'off' } });
          } else if (cmd.type === 'prompt') {
            sendEv({ type: 'response', id: cmd.id, command: cmd.type, success: true });
            sendEv({ type: 'tool_execution_start', toolCallId: 'pi-t1', toolName: 'bash', args: { command: 'echo hi' } });
          } else if (cmd.type === 'abort') {
            events.push('abort');
            sendEv({ type: 'agent_settled', aborted: true });
          }
        }
      });
      kill.mockImplementation((pid: number) => {
        if (pid === ee.pid) ee.exit(0);
      });
      return ee;
    });

    const backend = new PiBackend({
      resolve: () => ({ rawPath: '/fake/pi', cliJs: '/fake/pi.js', pkgRoot: null, installKind: 'npm' }),
      accounts: {
        active: () => ({ id: 'pi-1', dir, provider: 'prov' }),
        accountFor: () => ({ id: 'pi-1', dir, provider: 'prov' }),
        loggedIn: () => true,
      },
      spawn: spawn as any,
      kill,
      abortGraceMs: 2000,
    });
    cleanups.push(() => backend.dispose());

    const jobs = new DelegateJobs({ git: noGit, limiter: new WorkspaceLimiter() });
    const ctx = makeCtx({ backend });
    const res = await jobs.callTool('delegate', { agent: 'general-purpose', prompt: 'run pi', run_in_background: true }, ctx, 'tu-pi', new AbortController().signal);
    const cid = extractConvId(res);
    await waitUntil(() => typeof sendEv === 'function' && spawn.mock.calls.length >= 2);
    await tick(20);

    const drainP = jobs.drain({ timeoutMs: 5000 });
    await tick(20);
    expect(events).toEqual([]);

    events.push('tool_execution_end');
    sendEv({ type: 'tool_execution_end', toolCallId: 'pi-t1', toolName: 'bash', result: 'hi', isError: false });
    const report = await drainP;

    expect(events).toEqual(['tool_execution_end', 'abort']);
    expect(report).toEqual({ paused: [cid], finished: [], forced: [] });
    expect(jobs.list().find((j) => j.conversationId === cid)?.state).toBe('paused');
  });

  it('Claude 委派后端：在 tool_result 之后调用 killTree，任务置 paused', async () => {
    const events: string[] = [];
    let sendLine!: (o: Json) => void;
    let procRef: any = null;
    const kill = vi.fn((pid: number) => {
      events.push(`kill:${pid}`);
      if (procRef) {
        procRef.stdout.end();
        procRef.emit('exit', null, 'SIGTERM');
        procRef.emit('close', null, 'SIGTERM');
      }
    });

    const spawn = vi.fn(() => {
      const ee = new EventEmitter() as any;
      ee.stdin = new Writable({
        write(_chunk, _enc, cb) {
          cb();
        },
      });
      ee.stdout = new PassThrough();
      ee.stderr = new PassThrough();
      ee.pid = 4400;
      procRef = ee;
      sendLine = (o: Json) => void ee.stdout.write(JSON.stringify(o) + '\n');
      ee.stdin.on('finish', () => {
        sendLine({ type: 'system', subtype: 'init', session_id: 'cl-sess-1', model: 'claude-sonnet-4-5' });
        sendLine({
          type: 'assistant',
          message: {
            id: 'm1',
            content: [{ type: 'tool_use', id: 'cl-t1', name: 'Bash', input: { command: 'echo 1' } }],
          },
        });
      });
      return ee;
    });

    const backend = new ClaudeBackend({
      claudePath: '/fake/claude',
      spawn: spawn as any,
      kill,
    });

    const jobs = new DelegateJobs({ git: noGit, limiter: new WorkspaceLimiter() });
    const ctx = makeCtx({ backend });
    const res = await jobs.callTool('delegate', { agent: 'general-purpose', prompt: 'run claude', run_in_background: true }, ctx, 'tu-cl', new AbortController().signal);
    const cid = extractConvId(res);
    await waitUntil(() => typeof sendLine === 'function');
    await tick(20);

    const drainP = jobs.drain({ timeoutMs: 5000 });
    await tick(20);
    // tool_result 未产生前不杀进程
    expect(events).toEqual([]);

    events.push('tool_result');
    sendLine({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'cl-t1', content: '1', is_error: false }],
      },
    });
    const report = await drainP;

    expect(events).toEqual(['tool_result', 'kill:4400']);
    expect(report).toEqual({ paused: [cid], finished: [], forced: [] });
    expect(jobs.list().find((j) => j.conversationId === cid)?.state).toBe('paused');
  });

  it('D6: restore() 先置 resuming 并立即落盘推送，拉起后端（onSession）后转 running', async () => {
    const dir = mkTmp();
    const rec = new DelegateRecorder(dir);
    const sid = 'sess-resume-1';
    const cid = 'dlg_111111111111111111111111';
    await rec.saveId(cid, { backend: 'fake', group: 'agy', sessionId: 'bk-s1', accountId: 'default', agent: 'general-purpose', cwd: '/work', createdAt: 100 }, sid);
    await rec.saveJobs(sid, {
      jobs: [
        {
          conversationId: cid,
          toolUseId: 'tu-r1',
          description: '重启任务',
          agent: 'general-purpose',
          background: true,
          state: 'running',
          startedAt: 100,
          prompt: '原任务',
          cwd: '/work',
        },
      ],
      pendingNotifications: [],
    });

    const snapshots: DelegateJobInfo[][] = [];
    let releaseCtx!: () => void;
    const ctxGate = new Promise<void>((r) => (releaseCtx = r));
    let runOpts: BackendRunOptions | null = null;
    let finishRun!: (r: BackendResult) => void;

    const jobs = new DelegateJobs({
      git: noGit,
      limiter: new WorkspaceLimiter(),
      ...rec.ports(sid),
      onChange: (list) => snapshots.push(list),
      resolveResumeCtx: async () => {
        await ctxGate;
        return makeCtx();
      },
      run: (o) => {
        runOpts = o;
        return new Promise<BackendResult>((r) => (finishRun = r));
      },
    });

    // restore() 同步完成后立刻处于 resuming，并已推送快照与落盘
    expect(jobs.list().find((j) => j.conversationId === cid)?.state).toBe('resuming');
    expect(snapshots[0]?.find((j) => j.conversationId === cid)?.state).toBe('resuming');
    await jobs.flushPersist();
    expect(rec.readJobs(sid)?.jobs.find((j) => j.conversationId === cid)?.state).toBe('resuming');

    // 放行 resolveResumeCtx，进入 backend.run，但在收到会话/首个事件前仍保持 resuming
    releaseCtx();
    await waitUntil(() => runOpts !== null);
    expect(jobs.list().find((j) => j.conversationId === cid)?.state).toBe('resuming');

    // 后端真正拉起（触发 onSession）后转 running 并落盘推送
    runOpts!.onSession?.('bk-s1', 'default');
    expect(jobs.list().find((j) => j.conversationId === cid)?.state).toBe('running');
    expect(snapshots[snapshots.length - 1]?.find((j) => j.conversationId === cid)?.state).toBe('running');
    await jobs.flushPersist();
    expect(rec.readJobs(sid)?.jobs.find((j) => j.conversationId === cid)?.state).toBe('running');

    finishRun({ stopReason: 'end_turn', response: '完成', sessionId: 'bk-s1', toolCalls: 0 });
    await waitUntil(() => jobs.list().find((j) => j.conversationId === cid)?.state === 'done');
    await jobs.flushPersist();
  });

  it('D6: 续跑在工作区名额排队期间保持 resuming，拿到名额并收到事件后转 running', async () => {
    const dir = mkTmp();
    const rec = new DelegateRecorder(dir);
    const sid = 'sess-resume-queue';
    const cid = 'dlg_222222222222222222222222';
    await rec.saveId(cid, { backend: 'fake', group: 'agy', sessionId: 'bk-q1', accountId: 'default', agent: 'general-purpose', cwd: '/work', createdAt: 100 }, sid);
    await rec.saveJobs(sid, {
      jobs: [
        {
          conversationId: cid,
          toolUseId: 'tu-rq1',
          description: '排队续跑',
          agent: 'general-purpose',
          background: true,
          state: 'paused',
          startedAt: 100,
          prompt: '原任务',
          cwd: '/work',
        },
      ],
      pendingNotifications: [],
    });

    // 先占满唯一的工作区名额
    const limiter = new WorkspaceLimiter(1);
    const holder = limiter.tryAcquire(accountLimiterKey('agy', 'default'));
    expect(holder).not.toBeNull();

    let runOpts: BackendRunOptions | null = null;
    let finishRun!: (r: BackendResult) => void;
    const jobs = new DelegateJobs({
      git: noGit,
      limiter,
      ...rec.ports(sid),
      resolveResumeCtx: () => makeCtx(),
      run: (o) => {
        runOpts = o;
        return new Promise<BackendResult>((r) => (finishRun = r));
      },
    });

    // 排队等待名额期间一直保持 resuming，且未拉起后端
    await vi.waitFor(() => {
      const queued = jobs.list().find((j) => j.conversationId === cid);
      expect(queued?.state).toBe('resuming');
      expect(queued?.tail).toContain('排队中');
    });
    expect(runOpts).toBeNull();
    await jobs.flushPersist();
    expect(rec.readJobs(sid)?.jobs.find((j) => j.conversationId === cid)?.state).toBe('resuming');

    // 释放名额后进入后端，收到首个事件（onUpdate）转 running
    holder!();
    await waitUntil(() => runOpts !== null);
    expect(jobs.list().find((j) => j.conversationId === cid)?.state).toBe('resuming');
    runOpts!.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '继续执行' } });
    expect(jobs.list().find((j) => j.conversationId === cid)?.state).toBe('running');

    finishRun({ stopReason: 'end_turn', response: '继续执行完毕', sessionId: 'bk-q1', toolCalls: 0 });
    await waitUntil(() => jobs.list().find((j) => j.conversationId === cid)?.state === 'done');
    await jobs.flushPersist();
  });

  it('D6: resuming 状态落盘后，服务再次重启与 running/paused 一样自动续跑', async () => {
    const dir = mkTmp();
    const rec = new DelegateRecorder(dir);
    const sid = 'sess-resume-restart';
    const cid = 'dlg_333333333333333333333333';
    await rec.saveId(cid, { backend: 'fake', group: 'agy', sessionId: 'bk-r2', accountId: 'default', agent: 'general-purpose', cwd: '/work', createdAt: 100 }, sid);
    await rec.saveJobs(sid, {
      jobs: [
        {
          conversationId: cid,
          toolUseId: 'tu-rr1',
          description: '二次重启续跑',
          agent: 'general-purpose',
          background: true,
          state: 'resuming',
          startedAt: 100,
          prompt: '原任务',
          cwd: '/work',
        },
      ],
      pendingNotifications: [],
    });

    // readJobs 正确读取 resuming
    expect(rec.readJobs(sid)?.jobs[0]?.state).toBe('resuming');

    // 第一次恢复时服务又关闭（abortAll 保留磁盘上的 resuming 状态）
    const limiter1 = new WorkspaceLimiter(1);
    const holder = limiter1.tryAcquire(accountLimiterKey('agy', 'default'));
    const jobs1 = new DelegateJobs({
      git: noGit,
      limiter: limiter1,
      ...rec.ports(sid),
      resolveResumeCtx: () => makeCtx(),
      run: () => new Promise<BackendResult>(() => {}),
    });
    await tick(20);
    await jobs1.flushPersist();
    jobs1.abortAll();
    holder!();
    expect(rec.readJobs(sid)?.jobs.find((j) => j.conversationId === cid)?.state).toBe('resuming');

    // 第二次重启：从 resuming 自动续跑并完成
    const notifications: DelegateNotification[] = [];
    const jobs2 = new DelegateJobs({
      git: noGit,
      limiter: new WorkspaceLimiter(),
      ...rec.ports(sid),
      resolveResumeCtx: () => makeCtx(),
      onFinish: (n) => notifications.push(n),
      run: async (o) => {
        o.onPid?.(12345);
        return { stopReason: 'end_turn', response: '二次重启后完成', sessionId: o.sessionId ?? 'bk-r2', toolCalls: 0 };
      },
    });
    await waitUntil(() => notifications.length === 1);
    expect(jobs2.list().find((j) => j.conversationId === cid)?.state).toBe('done');
    expect(notifications[0]?.status).toBe('done');
    await jobs2.flushPersist();
  });

  it('D6: cancelDrain() 续跑先置 resuming 并落盘推送，拿到会话后转 running', async () => {
    const dir = mkTmp();
    const rec = new DelegateRecorder(dir);
    const sid = 'sess-cancel-resuming';
    const snapshots: DelegateJobInfo[][] = [];
    let runCount = 0;
    let firstOpts: BackendRunOptions | null = null;
    let secondOpts: BackendRunOptions | null = null;
    let finishSecond!: (r: BackendResult) => void;

    const jobs = new DelegateJobs({
      git: noGit,
      limiter: new WorkspaceLimiter(),
      ...rec.ports(sid),
      onChange: (list) => snapshots.push(list),
      onFinish: vi.fn(),
      run: (o) => {
        runCount++;
        if (runCount === 1) {
          firstOpts = o;
          o.onSession?.('bk-cd-1', 'default');
          o.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'Bash', status: 'in_progress' });
          return new Promise<BackendResult>((_res, rej) => {
            o.signal.addEventListener('abort', () => rej(new BackendError('已取消', 'bk-cd-1', 'default')), { once: true });
          });
        }
        secondOpts = o;
        return new Promise<BackendResult>((r) => (finishSecond = r));
      },
    });

    const res = await jobs.callTool('delegate', { agent: 'general-purpose', prompt: '原任务', run_in_background: true }, makeCtx(), 'tu-cd1', new AbortController().signal);
    const cid = extractConvId(res);
    await waitUntil(() => firstOpts !== null);

    const drainP = jobs.drain({ timeoutMs: 5000 });
    firstOpts!.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' });
    await drainP;
    expect(jobs.list().find((j) => j.conversationId === cid)?.state).toBe('paused');

    // 在排空期间触发交接，要记住暂停的任务，不能提前将其作为完成结果。
    jobs.beginWrapUp();
    expect(jobs.handoffDigest()).toBeNull();
    // cancelDrain 立即置 resuming 并落盘推送
    jobs.cancelDrain();
    expect(jobs.list().find((j) => j.conversationId === cid)?.state).toBe('resuming');
    expect(snapshots[snapshots.length - 1]?.find((j) => j.conversationId === cid)?.state).toBe('resuming');
    await jobs.flushPersist();
    expect(rec.readJobs(sid)?.jobs.find((j) => j.conversationId === cid)?.state).toBe('resuming');

    await waitUntil(() => secondOpts !== null);
    secondOpts!.onSession?.('bk-cd-1', 'default');
    expect(jobs.list().find((j) => j.conversationId === cid)?.state).toBe('running');

    finishSecond({ stopReason: 'end_turn', response: '已恢复完成', sessionId: 'bk-cd-1', toolCalls: 0 });
    await waitUntil(() => jobs.list().find((j) => j.conversationId === cid)?.state === 'done');
    expect(jobs.handoffDigest()?.text).toContain('已恢复完成');
    jobs.endWrapUp();
    await jobs.flushPersist();
  });

  it('D7: unread 随 jobs.json 落盘往返、重启恢复，delegate_result 读完后标已读并落盘', async () => {
    const dir = mkTmp();
    const rec = new DelegateRecorder(dir);
    const sid = 'sess-unread-1';
    const finished: DelegateNotification[] = [];
    // 超过 RESULT_CHUNK（20_000）的结果，便于验证分段读取未读完时不标已读
    const longOutput = 'A'.repeat(25_000);

    const jobs1 = new DelegateJobs({
      git: noGit,
      limiter: new WorkspaceLimiter(),
      ...rec.ports(sid),
      onFinish: (n) => finished.push(n),
      run: async () => ({ stopReason: 'end_turn', response: longOutput, sessionId: 'bk-u1', toolCalls: 0 }),
    });

    await jobs1.callTool('delegate', { agent: 'general-purpose', prompt: '生成长输出', description: '长输出任务', run_in_background: true }, makeCtx(), 'tu-u1', new AbortController().signal);
    await waitUntil(() => finished.length === 1);
    const notif = finished[0]!;
    expect(notif.resultId).toBeTruthy();

    // ackNotification 将通知移入 unread 并落盘
    jobs1.ackNotification(notif);
    await jobs1.flushPersist();

    const disk1 = rec.readJobs(sid);
    expect(disk1?.pendingNotifications).toHaveLength(0);
    expect(disk1?.unreadNotifications).toHaveLength(1);
    expect(disk1?.unreadNotifications?.[0]?.resultId).toBe(notif.resultId);
    expect(disk1?.unreadNotifications?.[0]?.description).toBe('长输出任务');
    expect(disk1?.unreadNotifications?.[0]?.result).toBe('');

    // 模拟重启：restore() 恢复 unread，compactNote() 仍列出该未读结果
    const jobs2 = new DelegateJobs({
      git: noGit,
      limiter: new WorkspaceLimiter(),
      ...rec.ports(sid),
    });
    const noteBefore = jobs2.compactNote();
    expect(noteBefore).toContain(notif.resultId!);
    expect(noteBefore).toContain('长输出任务');

    // 只读第一段（offset 0，未到结尾）：仍保留在 unread 与磁盘上
    const rPart1 = await jobs2.callTool('delegate_result', { result_id: notif.resultId, offset: 0 }, makeCtx(), 'tu-res1', new AbortController().signal);
    expect(rPart1.content[0].text).toContain('continue with offset: 20000');
    await jobs2.flushPersist();
    expect(jobs2.compactNote()).toContain(notif.resultId!);
    expect(rec.readJobs(sid)?.unreadNotifications).toHaveLength(1);

    // 读完剩余段（offset 20000）：标已读并立即落盘
    const rPart2 = await jobs2.callTool('delegate_result', { result_id: notif.resultId, offset: 20000 }, makeCtx(), 'tu-res2', new AbortController().signal);
    expect(rPart2.isError).toBeUndefined();
    await jobs2.flushPersist();
    expect(jobs2.compactNote()).toBeNull();
    expect(rec.readJobs(sid)?.unreadNotifications).toBeUndefined();

    // 再次重启后不再出现已读结果
    const jobs3 = new DelegateJobs({
      git: noGit,
      limiter: new WorkspaceLimiter(),
      ...rec.ports(sid),
    });
    expect(jobs3.compactNote()).toBeNull();
  });
});
