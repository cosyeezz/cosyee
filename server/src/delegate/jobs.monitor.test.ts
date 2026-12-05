import { setBrowserCallerReleaser } from '../browser/caller.js';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { JobRecord, OrphanProcess, ToolCallRecord } from '@cosyee/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcessInfo } from '../claude/bin.js';
import { Monitor, type MonitorSignal } from '../evolve/monitor.js';
import { AcpPool, type AcpFlavor } from './acpPool.js';
import type { BackendResult, BackendRunOptions, DelegateBackend } from './backend.js';
import type { GitRunner } from './context.js';
import {
  type DelegateCtx,
  DelegateJobs,
  type DelegateJobResultInfo,
  type DelegateJobsOptions,
  type DelegateLongRunInfo,
  type DelegateProgressNotice,
} from './jobs.js';
import { WorkspaceLimiter } from './limiter.js';

const noGit: GitRunner = async () => {
  throw new Error('no git');
};

function makeBackend(
  run?: (o: BackendRunOptions) => Promise<BackendResult>,
  extra: Partial<DelegateBackend> = {},
): DelegateBackend {
  return {
    id: 'fake',
    label: 'Fake',
    available: () => true,
    models: async () => ({ models: [], current: null, at: 0 }),
    run: run ?? (async () => ({ stopReason: 'end_turn', response: 'ok', sessionId: 'bs-1', toolCalls: 0 })),
    ...extra,
  };
}

function makeCtx(backend: DelegateBackend, over: Partial<DelegateCtx> = {}): DelegateCtx {
  return {
    cwd: '/work',
    backend,
    agents: { configDir: '', cwd: '', disabled: [] },
    ...over,
  };
}

function readJsonl(dir: string, sessionId: string): (ToolCallRecord | JobRecord)[] {
  const file = path.join(dir, `${sessionId}.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

describe('DelegateJobs 监控埋点与孤儿检测', () => {
  let rootDir: string;
  let monDir: string;
  let now: number;
  let signals: MonitorSignal[];
  let monitor: Monitor;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-monitor-'));
    monDir = path.join(rootDir, 'monitor');
    now = 1_000_000;
    signals = [];
    monitor = new Monitor({
      dir: monDir,
      config: () => ({ slowCallMs: 60_000, severeCallMs: 120_000, repeatCount: 3 }),
      now: () => now,
      onSignal: (s) => signals.push(s),
    });
  });

  afterEach(() => {
    monitor.stopTimer();
    vi.useRealTimers();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function mkJobs(extra: Partial<DelegateJobsOptions> = {}): DelegateJobs {
    return new DelegateJobs({
      sessionId: 'sess-1',
      monitor,
      git: noGit,
      limiter: new WorkspaceLimiter(),
      retryDelaysMs: [0, 0, 0],
      now: () => now,
      ...extra,
    });
  }

  it('onUpdate 记录完整的开始、成功、失败与 CodeBuddy 补齐 summary，且 JobRecord 只写一次', async () => {
    const backend = makeBackend(async (o) => {
      // 1) 普通调用：开始 + 完成
      o.onUpdate?.({
        sessionUpdate: 'tool_call',
        toolCallId: 'c1',
        name: 'Bash',
        status: 'in_progress',
        rawInput: { command: 'npm test' },
      });
      now += 250;
      o.onUpdate?.({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c1',
        status: 'completed',
        rawOutput: 'pass',
      });

      // 2) CodeBuddy 风格：第一帧 rawInput 为空，后续 update 补齐，再发同 id 的 tool_call，最后 failed 带错误摘要
      o.onUpdate?.({
        sessionUpdate: 'tool_call',
        toolCallId: 'c2',
        _meta: { 'codebuddy.ai/toolName': 'Bash' },
        title: 'Bash',
        rawInput: {},
        status: 'in_progress',
      });
      expect(monitor.runningFor('tu-1')?.summary).toBe('');
      now += 100;
      o.onUpdate?.({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c2',
        rawInput: { command: 'rg --foo' },
        status: 'in_progress',
      });
      expect(monitor.runningFor('tu-1')?.summary).toBe('rg --foo');
      o.onUpdate?.({
        sessionUpdate: 'tool_call',
        toolCallId: 'c2',
        _meta: { 'codebuddy.ai/toolName': 'Bash' },
        rawInput: { command: 'rg --foo src/' },
        status: 'pending',
      });
      expect(monitor.runningFor('tu-1')?.summary).toBe('rg --foo src/');
      now += 400;
      o.onUpdate?.({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c2',
        status: 'failed',
        rawOutput: { text: 'unrecognized flag --foo' },
      });

      // 3) 转后台调用（显式 backgrounded 与 run_in_background）
      o.onUpdate?.({
        sessionUpdate: 'tool_call',
        toolCallId: 'c3',
        name: 'Bash',
        status: 'in_progress',
        rawInput: { command: 'npm run dev', run_in_background: true },
      });
      now += 50;
      o.onUpdate?.({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c3',
        status: 'completed',
      });

      return { stopReason: 'end_turn', response: 'done', sessionId: 'bs-1', toolCalls: 3 };
    });

    const jobs = mkJobs();
    const res = await jobs.callTool(
      'delegate',
      { agent: 'research', description: 'check', prompt: 'run checks', run_in_background: false },
      makeCtx(backend),
      'tu-1',
      new AbortController().signal,
    );
    expect(res.isError).toBeUndefined();

    const entries = readJsonl(monDir, 'sess-1');
    const calls = entries.filter((e): e is ToolCallRecord => e.kind === 'call');
    const jobRecs = entries.filter((e): e is JobRecord => e.kind === 'job');

    expect(calls).toHaveLength(3);
    expect(calls[0]).toMatchObject({
      id: 'tu-1:c1',
      sessionId: 'sess-1',
      scope: 'delegate',
      jobId: 'tu-1',
      backend: 'fake',
      agent: 'research',
      tool: 'Bash',
      summary: 'npm test',
      status: 'ok',
      durationMs: 250,
    });
    expect(calls[1]).toMatchObject({
      id: 'tu-1:c2',
      tool: 'Bash',
      summary: 'rg --foo src/',
      status: 'error',
      error: 'unrecognized flag --foo',
      durationMs: 500,
    });
    expect(calls[2]).toMatchObject({
      id: 'tu-1:c3',
      tool: 'Bash',
      summary: 'npm run dev run_in_background',
      status: 'backgrounded',
      durationMs: 50,
    });
    expect(jobRecs).toHaveLength(1);
    expect(jobRecs[0]).toMatchObject({
      kind: 'job',
      jobId: 'tu-1',
      sessionId: 'sess-1',
      agent: 'research',
      backend: 'fake',
      state: 'done',
      retries: 0,
    });
    expect(monitor.running()).toEqual([]);
  });

  it('分段 Read/read_file 摘要保留范围不触发 repeat_cmd；agy run_command IsDaemon:true 标后台且不触发 slow', async () => {
    const signals: unknown[] = [];
    const mon = new Monitor({
      dir: monDir,
      config: () => ({ slowCallMs: 1000, severeCallMs: 5000, repeatCount: 3 }),
      now: () => now,
      onSignal: (s) => signals.push(s),
    });

    const backend = makeBackend(async (o) => {
      // 1) agy read_file 分段读取同一文件 3 次，摘要带 StartLine-EndLine 不触发 repeat_cmd
      for (const [idx, range] of [
        { StartLine: 1, EndLine: 100 },
        { StartLine: 101, EndLine: 200 },
        { StartLine: 201, EndLine: 300 },
      ].entries()) {
        const cid = `rf-${idx}`;
        o.onUpdate?.({
          sessionUpdate: 'tool_call',
          toolCallId: cid,
          name: 'read_file',
          status: 'in_progress',
          rawInput: { Path: 'F:/Cosyee/big.ts', ...range },
        });
        now += 20;
        o.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: cid, status: 'completed' });
      }

      // 2) Read 带 offset/limit 分段读取 3 次，不触发 repeat_cmd
      for (const [idx, offset] of [1, 101, 201].entries()) {
        const cid = `rd-${idx}`;
        o.onUpdate?.({
          sessionUpdate: 'tool_call',
          toolCallId: cid,
          name: 'Read',
          status: 'in_progress',
          rawInput: { file_path: 'F:/Cosyee/other.ts', offset, limit: 100 },
        });
        now += 20;
        o.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: cid, status: 'completed' });
      }

      // 3) agy run_command IsDaemon: true 即使耗时超过 slowCallMs 也不在 backgrounded 结束时触发 slow
      o.onUpdate?.({
        sessionUpdate: 'tool_call',
        toolCallId: 'daemon-1',
        name: 'run_command',
        status: 'in_progress',
        rawInput: { CommandLine: 'npm run dev', IsDaemon: true },
      });
      now += 6000;
      o.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 'daemon-1', status: 'completed' });

      return { stopReason: 'end_turn', response: 'done', sessionId: 'bs-range', toolCalls: 7 };
    });

    const jobs = mkJobs({ monitor: mon });
    const res = await jobs.callTool(
      'delegate',
      { agent: 'research', description: 'range and daemon', prompt: 'read and daemon', run_in_background: false },
      makeCtx(backend),
      'tu-range',
      new AbortController().signal,
    );
    expect(res.isError).toBeUndefined();

    const calls = readJsonl(monDir, 'sess-1').filter((e): e is ToolCallRecord => e.kind === 'call');
    expect(calls.slice(0, 3).map((c) => c.summary)).toEqual([
      'F:/Cosyee/big.ts [1-100]',
      'F:/Cosyee/big.ts [101-200]',
      'F:/Cosyee/big.ts [201-300]',
    ]);
    expect(calls.slice(3, 6).map((c) => c.summary)).toEqual([
      'F:/Cosyee/other.ts [1+100]',
      'F:/Cosyee/other.ts [101+100]',
      'F:/Cosyee/other.ts [201+100]',
    ]);
    expect(calls[6]).toMatchObject({
      tool: 'run_command',
      summary: 'npm run dev run_in_background',
      status: 'backgrounded',
    });
    expect(signals).toEqual([]);
  });

  it('onJobResult：任务结束回调带上状态、回答与只读标记；出错带 error；用户停止不回调', async () => {
    const results: { info: DelegateJobResultInfo; agent: string }[] = [];
    const onJobResult = (info: DelegateJobResultInfo, agent: string): void => {
      results.push({ info, agent });
    };

    const ok = mkJobs({ onJobResult });
    await ok.callTool(
      'delegate',
      { agent: 'research', description: 'look', prompt: 'find it', run_in_background: false },
      makeCtx(makeBackend(async () => ({ stopReason: 'end_turn', response: '结论\n## 问题反馈\n- 说明不对', sessionId: 'bs', toolCalls: 0 }))),
      'tu-ok',
      new AbortController().signal,
    );
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ agent: 'research', info: { state: 'done', readOnly: true, jobId: 'tu-ok', cwd: '/work' } });
    expect(results[0]!.info.response).toContain('## 问题反馈');

    const bad = mkJobs({ onJobResult });
    await bad.callTool(
      'delegate',
      { agent: 'implement', description: 'fix', prompt: 'fix it', run_in_background: false },
      makeCtx(
        makeBackend(async () => {
          throw new Error('invalid_request_error: prompt is malformed');
        }),
      ),
      'tu-bad',
      new AbortController().signal,
    );
    expect(results).toHaveLength(2);
    expect(results[1]).toMatchObject({ agent: 'implement', info: { state: 'error', readOnly: false } });
    expect(results[1]!.info.error).toContain('malformed');

    let release!: () => void;
    const hang = mkJobs({ onJobResult });
    await hang.callTool(
      'delegate',
      { agent: 'research', description: 'slow', prompt: 'wait', run_in_background: true },
      makeCtx(
        makeBackend(async () => {
          await new Promise<void>((r) => (release = r));
          return { stopReason: 'end_turn', response: 'late', sessionId: 'bs', toolCalls: 0 };
        }),
      ),
      'tu-user',
      new AbortController().signal,
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(hang.stopByToolUse('tu-user')).toBe(true);
    release?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(results).toHaveLength(2);
  });

  it('stopJob 先把未结束的调用标为 cancelled，再写一次 JobRecord（即使后端稍后才返回也不重复写）', async () => {
    let releaseRun!: () => void;
    let started!: () => void;
    const toolStarted = new Promise<void>((r) => (started = r));

    const backend = makeBackend(async (o) => {
      o.onUpdate?.({
        sessionUpdate: 'tool_call',
        toolCallId: 'hang-1',
        name: 'Bash',
        status: 'in_progress',
        rawInput: { command: 'sleep 999' },
      });
      started();
      await new Promise<void>((r) => (releaseRun = r));
      return { stopReason: 'end_turn', response: 'late', sessionId: 'bs-2', toolCalls: 0 };
    });

    const jobs = mkJobs();
    const bgRes = await jobs.callTool(
      'delegate',
      { agent: 'research', description: 'slow', prompt: 'run slow cmd', run_in_background: true },
      makeCtx(backend),
      'tu-stop',
      new AbortController().signal,
    );
    expect(bgRes.isError).toBeUndefined();
    await toolStarted;
    expect(monitor.runningFor('tu-stop')?.summary).toBe('sleep 999');

    now += 3000;
    expect(jobs.stopByToolUse('tu-stop')).toBe(true);
    // 再次停止应为 no-op，不能多写 JobRecord
    expect(jobs.stopByToolUse('tu-stop')).toBe(false);

    // 后端迟到返回
    releaseRun();
    await new Promise((r) => setTimeout(r, 20));

    const entries = readJsonl(monDir, 'sess-1');
    const calls = entries.filter((e): e is ToolCallRecord => e.kind === 'call');
    const jobRecs = entries.filter((e): e is JobRecord => e.kind === 'job');

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      id: 'tu-stop:hang-1',
      status: 'cancelled',
      summary: 'sleep 999',
      durationMs: 3000,
    });
    expect(jobRecs).toHaveLength(1);
    expect(jobRecs[0]).toMatchObject({
      kind: 'job',
      jobId: 'tu-stop',
      state: 'stopped',
      stopBy: 'user',
      durationMs: 3000,
    });
  });

  it('新委派调用 noteDelegateStart（触发 redelegated），delegate_send 续聊不算新任务', async () => {
    const spy = vi.spyOn(monitor, 'noteDelegateStart');
    const backend = makeBackend(async () => ({ stopReason: 'end_turn', response: 'ok', sessionId: 'bs-3', toolCalls: 0 }));
    const jobs = mkJobs();
    const ctx = makeCtx(backend);
    const prompt = 'Investigate why the build pipeline fails when compiling server package on windows';

    // 第一次新任务
    const r1 = await jobs.callTool(
      'delegate',
      { agent: 'research', description: 'first', prompt, run_in_background: false },
      ctx,
      'tu-a',
      new AbortController().signal,
    );
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('sess-1', 'tu-a', prompt, 'research', expect.stringMatching(/^dlg_/));

    const cidMatch = /conversation_id: (dlg_[0-9a-f]+)/.exec(r1.content[0].text);
    expect(cidMatch).not.toBeNull();
    const cid = cidMatch![1]!;

    // 用 delegate_send 续聊：不应再调用 noteDelegateStart
    const sendDone = new Promise<void>((r) => setTimeout(r, 20));
    await jobs.callTool('delegate_send', { conversation_id: cid, message: prompt }, ctx, 'tu-send', new AbortController().signal);
    await sendDone;
    expect(spy).toHaveBeenCalledTimes(1);

    // 用 delegate(conversation_id) 续聊：也不算新任务
    await jobs.callTool(
      'delegate',
      { conversation_id: cid, description: 'cont', prompt, run_in_background: false },
      ctx,
      'tu-cont',
      new AbortController().signal,
    );
    expect(spy).toHaveBeenCalledTimes(1);

    // 第二次新任务（相似 prompt）→ 调用 noteDelegateStart 并发出 redelegated 信号
    await jobs.callTool(
      'delegate',
      { agent: 'research', description: 'second', prompt, run_in_background: false },
      ctx,
      'tu-b',
      new AbortController().signal,
    );
    expect(spy).toHaveBeenCalledTimes(2);
    expect(signals.some((s) => s.type === 'redelegated' && s.jobId === 'tu-b')).toBe(true);
  });

  it('进度提醒 warn() 带上 monitor.runningFor(jobId) 的当前命令与已运行时长', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const notices: DelegateProgressNotice[] = [];
    let releaseRun!: () => void;
    let started!: () => void;
    const toolStarted = new Promise<void>((r) => (started = r));

    const backend = makeBackend(async (o) => {
      o.onUpdate?.({
        sessionUpdate: 'tool_call',
        toolCallId: 'slow-1',
        name: 'Bash',
        status: 'in_progress',
        rawInput: { command: 'grep -rE "(a+)+$" .' },
      });
      started();
      await new Promise<void>((r) => (releaseRun = r));
      return { stopReason: 'end_turn', response: 'ok', sessionId: 'bs-4', toolCalls: 1 };
    });

    const jobs = mkJobs({
      warnAfterMs: 120_000,
      onProgress: (n) => notices.push(n),
    });

    await jobs.callTool(
      'delegate',
      { agent: 'research', description: 'grep', prompt: 'search', run_in_background: true },
      makeCtx(backend),
      'tu-warn',
      new AbortController().signal,
    );
    await toolStarted;

    // 推进到超过 warnAfterMs（2 分钟）
    now += 120_000;
    await vi.advanceTimersByTimeAsync(120_000);

    expect(notices).toHaveLength(1);
    expect(notices[0]!.text).toContain('current tool: grep -rE "(a+)+$" . (running 2m)');

    releaseRun();
    await vi.advanceTimersByTimeAsync(10);
  });

  it('孤儿检测：stopped 时两次快照筛选仍存活的同 pid 同 cmd 进程，排除已退出、PID 复用与后端自身，且不杀进程', async () => {
    vi.useFakeTimers();
    const reported: Array<{ o: OrphanProcess; agent: string }> = [];
    let started!: () => void;
    const toolStarted = new Promise<void>((r) => (started = r));

    const backend = makeBackend(async (o) => {
      o.onPid?.(1000);
      o.onUpdate?.({
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        name: 'Bash',
        status: 'in_progress',
        rawInput: { command: 'sleep 999' },
      });
      started();
      await new Promise<void>((_, rej) => o.signal.addEventListener('abort', () => rej(new Error('已取消')), { once: true }));
      return { stopReason: 'end_turn', response: '', sessionId: 'bs-5', toolCalls: 0 };
    });

    let snapCall = 0;
    // 工具调用之后启动的进程；会话初始化时就在的（MCP 服务等）启动时间早于第一次工具调用 → 排除
    const late = Date.now() + 3_600_000;
    const early = Date.now() - 3_600_000;
    const snap1: ProcessInfo[] = [
      { pid: 1000, ppid: 1, cmd: 'claude -p', startedAt: early },
      { pid: 1001, ppid: 1000, cmd: 'bash -c sleep 999', startedAt: late },
      { pid: 1002, ppid: 1001, cmd: 'sleep 999', startedAt: late },
      { pid: 1003, ppid: 1000, cmd: 'short-helper', startedAt: late },
      { pid: 1004, ppid: 1000, cmd: 'will-be-reused', startedAt: late },
      { pid: 1005, ppid: 1000, cmd: 'mcp-server', startedAt: early },
      { pid: 1006, ppid: 1000, cmd: 'no-start-time' },
      { pid: 2000, ppid: 1, cmd: 'unrelated' },
    ];
    const snap2: ProcessInfo[] = [
      { pid: 1000, ppid: 1, cmd: 'claude -p' }, // 后端自身必须排除
      { pid: 1002, ppid: 1, cmd: 'sleep 999' }, // 即使父进程 1001 已退、被重新托管到 1，仍存活 → 孤儿
      { pid: 1004, ppid: 1, cmd: 'different-cmd-reused-pid' }, // PID 复用但 cmd 不同 → 排除
      { pid: 1005, ppid: 1000, cmd: 'mcp-server' }, // 第一次工具调用前就在 → 排除
      { pid: 1006, ppid: 1000, cmd: 'no-start-time' }, // 取不到启动时间 → 不报
      { pid: 2000, ppid: 1, cmd: 'unrelated' },
    ];

    const jobs = mkJobs({
      orphanCheckDelayMs: 10_000,
      listProcesses: async () => (snapCall++ === 0 ? snap1 : snap2),
      onOrphans: (o, agent) => reported.push({ o, agent }),
    });

    await jobs.callTool(
      'delegate',
      { agent: 'implement', description: 'bg', prompt: 'start server', run_in_background: true },
      makeCtx(backend),
      'tu-orp',
      new AbortController().signal,
    );
    await toolStarted;

    jobs.stopByToolUse('tu-orp');
    // 让第一次快照完成并注册 10s 定时器
    await vi.advanceTimersByTimeAsync(1);
    expect(reported).toHaveLength(0);

    // 10 秒后二次快照
    now += 10_000;
    await vi.advanceTimersByTimeAsync(10_000);

    expect(reported).toHaveLength(1);
    expect(reported[0]).toEqual({
      agent: 'implement',
      o: {
        jobId: 'tu-orp',
        conversationId: expect.stringMatching(/^dlg_/),
        sessionId: 'sess-1',
        at: now,
        procs: [{ pid: 1002, ppid: 1001, cmd: 'sleep 999' }],
      },
    });
  });

  it('孤儿检测：后端进程仍存活时，还挂在它进程树下的子进程不报；后端已退出时残留的照报', async () => {
    vi.useFakeTimers();
    const late = Date.now() + 3_600_000;
    const run = async (snap2: ProcessInfo[], tu: string) => {
      const reported: OrphanProcess[] = [];
      let started!: () => void;
      const toolStarted = new Promise<void>((r) => (started = r));
      const backend = makeBackend(async (o) => {
        o.onPid?.(3000);
        o.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 't1', name: 'Bash', status: 'in_progress', rawInput: { command: 'npm test' } });
        started();
        await new Promise<void>((_, rej) => o.signal.addEventListener('abort', () => rej(new Error('已取消')), { once: true }));
        return { stopReason: 'end_turn', response: '', sessionId: 'bs-6', toolCalls: 0 };
      });
      const snap1: ProcessInfo[] = [
        { pid: 3000, ppid: 1, cmd: 'codebuddy --acp', startedAt: Date.now() - 3_600_000 },
        { pid: 3001, ppid: 3000, cmd: 'sandbox-center.exe --app_home x', startedAt: late },
        { pid: 3002, ppid: 3000, cmd: 'bash.exe -c npm test', startedAt: late },
      ];
      let snapCall = 0;
      const jobs = mkJobs({
        orphanCheckDelayMs: 10_000,
        listProcesses: async () => (snapCall++ === 0 ? snap1 : snap2),
        onOrphans: (o) => reported.push(o),
      });
      await jobs.callTool('delegate', { agent: 'verify', description: 'bg', prompt: 'p', run_in_background: true }, makeCtx(backend), tu, new AbortController().signal);
      await toolStarted;
      jobs.stopByToolUse(tu);
      await vi.advanceTimersByTimeAsync(1);
      now += 10_000;
      await vi.advanceTimersByTimeAsync(10_000);
      return reported;
    };

    // 池化 CLI 还活着：sandbox-center / 工具 bash 仍是它的子进程 → 不报
    expect(await run([
      { pid: 3000, ppid: 1, cmd: 'codebuddy --acp' },
      { pid: 3001, ppid: 3000, cmd: 'sandbox-center.exe --app_home x' },
      { pid: 3002, ppid: 3000, cmd: 'bash.exe -c npm test' },
    ], 'tu-alive')).toEqual([]);

    // CLI 已退出（Windows 上子进程 ppid 仍指向已死的 pid）→ 照报
    const dead = await run([
      { pid: 3001, ppid: 3000, cmd: 'sandbox-center.exe --app_home x' },
    ], 'tu-dead');
    expect(dead).toHaveLength(1);
    expect(dead[0]!.procs).toEqual([{ pid: 3001, ppid: 3000, cmd: 'sandbox-center.exe --app_home x' }]);
  });

  it('孤儿检测：正常 done 且无 cancelled/backgrounded 不检查；池化后端非独占进程跳过检查', async () => {
    vi.useFakeTimers();
    const listProcs = vi.fn(async (): Promise<ProcessInfo[]> => [
      { pid: 500, ppid: 1, cmd: 'acp' },
      { pid: 501, ppid: 500, cmd: 'sleep 999' },
    ]);
    const onOrphans = vi.fn();

    // 1) 正常完成且无 cancelled/backgrounded：不调用 listProcesses
    const okBackend = makeBackend(async (o) => {
      o.onPid?.(500);
      return { stopReason: 'end_turn', response: 'done', sessionId: 's-ok', toolCalls: 0 };
    });
    const jobs = mkJobs({ orphanCheckDelayMs: 10_000, listProcesses: listProcs, onOrphans });
    await jobs.callTool(
      'delegate',
      { agent: 'research', description: 'ok', prompt: 'ok', run_in_background: false },
      makeCtx(okBackend),
      'tu-ok',
      new AbortController().signal,
    );
    await vi.advanceTimersByTimeAsync(15_000);
    expect(listProcs).not.toHaveBeenCalled();

    // 2) 池化后端有其他活跃会话（exclusive: false）→ 即使 stopped 也跳过
    let started!: () => void;
    const p = new Promise<void>((r) => (started = r));
    const sharedBackend = makeBackend(
      async (o) => {
        o.onSession?.('acp-s1', 'default');
        started();
        await new Promise<void>((_, rej) => o.signal.addEventListener('abort', () => rej(new Error('已取消')), { once: true }));
        return { stopReason: 'end_turn', response: '', sessionId: 'acp-s1', toolCalls: 0 };
      },
      {
        processFor: () => ({ pid: 500, activeSessions: 2, exclusive: false }),
      },
    );
    await jobs.callTool(
      'delegate',
      { agent: 'research', description: 'shared', prompt: 'shared', run_in_background: true },
      makeCtx(sharedBackend),
      'tu-shared',
      new AbortController().signal,
    );
    await p;
    jobs.stopByToolUse('tu-shared');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(listProcs).not.toHaveBeenCalled();
    expect(onOrphans).not.toHaveBeenCalled();
  });

  it('浏览器进程级 caller：委派结束时仅当独占所在后端进程才释放；非独占 / 没有 caller 不释放', async () => {
    const released: string[] = [];
    setBrowserCallerReleaser((c) => void released.push(c));
    try {
      const jobs = mkJobs({});
      const runOnce = async (info: { pid: number; activeSessions: number; exclusive: boolean; browserCaller?: string }, tu: string) => {
        const backend = makeBackend(
          async (o) => {
            o.onSession?.('acp-bc', 'default');
            return { stopReason: 'end_turn', response: 'done', sessionId: 'acp-bc', toolCalls: 0 };
          },
          { processFor: () => info },
        );
        await jobs.callTool(
          'delegate',
          { agent: 'research', description: tu, prompt: tu, run_in_background: false },
          makeCtx(backend),
          tu,
          new AbortController().signal,
        );
      };
      await runOnce({ pid: 1, activeSessions: 2, exclusive: false, browserCaller: 'pshared0001' }, 'tu-bc-shared');
      expect(released).not.toContain('pshared0001');
      await runOnce({ pid: 1, activeSessions: 1, exclusive: true }, 'tu-bc-none');
      expect(released.filter((c) => c.startsWith('p'))).toEqual([]);
      await runOnce({ pid: 1, activeSessions: 1, exclusive: true, browserCaller: 'pexcl00001' }, 'tu-bc-excl');
      expect(released).toContain('pexcl00001');
    } finally {
      setBrowserCallerReleaser(null);
    }
  });

  it('长上下文与长耗时：超阈值各报一次且只报一次，按单次输入侧上下文计算，且 JobRecord 带峰值', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const longRuns: Array<{ info: DelegateLongRunInfo; agent: string }> = [];
    let releaseRun!: () => void;
    let emitUsage!: (pt: { id: string; input: number; read: number; create: number; output?: number; contextTokens?: number }) => void;
    let started!: () => void;
    const ready = new Promise<void>((r) => (started = r));

    const backend = makeBackend(async (o) => {
      emitUsage = (pt) =>
        o.onUsage?.(
          { id: pt.id, turn: 0, input: pt.input, read: pt.read, create: pt.create, rate: 0, output: pt.output ?? 0, ...(pt.contextTokens !== undefined ? { contextTokens: pt.contextTokens } : {}) },
          1_000_000,
        );
      started();
      await new Promise<void>((r) => (releaseRun = r));
      return { stopReason: 'end_turn', response: 'done', sessionId: 'bs-lr', toolCalls: 0 };
    });

    const jobs = mkJobs({
      longContextTokens: 300_000,
      longJobMs: 1_200_000,
      onLongRun: (info, agent) => longRuns.push({ info, agent }),
    });

    await jobs.callTool(
      'delegate',
      { agent: 'research', description: '分析大型仓库', prompt: '请排查全部模块', run_in_background: true },
      makeCtx(backend),
      'tu-long',
      new AbortController().signal,
    );
    await ready;

    // 两次单次请求各 200k：累计已 400k，但单次上下文未超 300k → 不报 long_context
    emitUsage({ id: 'p1', input: 50_000, read: 100_000, create: 50_000, output: 150_000 });
    emitUsage({ id: 'p2', input: 20_000, read: 180_000, create: 0, output: 200_000 });
    expect(longRuns).toHaveLength(0);

    // 第三次单次输入侧 320k（超过 300k）→ 首次上报 long_context
    emitUsage({ id: 'p3', input: 20_000, read: 250_000, create: 50_000, output: 1_000 });
    expect(longRuns).toHaveLength(1);
    expect(longRuns[0]).toEqual({
      agent: 'research',
      info: {
        kind: 'long_context',
        sessionId: 'sess-1',
        jobId: 'tu-long',
        conversationId: expect.stringMatching(/^dlg_/),
        backend: 'fake',
        contextTokens: 320_000,
        elapsedMs: 0,
        threshold: 300_000,
        description: '分析大型仓库',
        prompt: '请排查全部模块',
        at: now,
      },
    });

    // 第四次更高（450k）→ 不重复报，但峰值更新为 450k
    emitUsage({ id: 'p4', input: 50_000, read: 400_000, create: 0, output: 500 });
    expect(longRuns).toHaveLength(1);

    // 推进到 20 分钟 → 上报一次 long_job
    now += 1_200_000;
    await vi.advanceTimersByTimeAsync(1_200_000);
    expect(longRuns).toHaveLength(2);
    expect(longRuns[1]!.info).toMatchObject({
      kind: 'long_job',
      jobId: 'tu-long',
      elapsedMs: 1_200_000,
      threshold: 1_200_000,
    });

    // 继续推进时间 → 不会重复上报 long_job
    now += 1_200_000;
    await vi.advanceTimersByTimeAsync(1_200_000);
    expect(longRuns).toHaveLength(2);

    releaseRun();
    await vi.advanceTimersByTimeAsync(10);

    const jobRecs = readJsonl(monDir, 'sess-1').filter((e): e is JobRecord => e.kind === 'job');
    expect(jobRecs).toHaveLength(1);
    expect(jobRecs[0]!.peakContextTokens).toBe(450_000);
  });

  it('运行超过 silentJobMs 仍无工具调用和输出时报一次 silent；有输出的不报', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const longRuns: Array<{ info: DelegateLongRunInfo; agent: string }> = [];
    const releases: Array<() => void> = [];
    let emit: ((output: number) => void) | null = null;
    const backend = makeBackend(async (o) => {
      emit = (output) => o.onUsage?.({ id: 'u1', turn: 0, input: 10, read: 0, create: 0, rate: 0, output }, 1_000_000);
      await new Promise<void>((r) => releases.push(r));
      return { stopReason: 'end_turn', response: 'done', sessionId: 'bs-silent', toolCalls: 0 };
    });
    const jobs = mkJobs({ longJobMs: 3_600_000, silentJobMs: 300_000, onLongRun: (info, agent) => longRuns.push({ info, agent }) });

    await jobs.callTool('delegate', { agent: 'verify', description: 'silent', prompt: 'run tests', run_in_background: true }, makeCtx(backend), 'tu-silent', new AbortController().signal);
    await vi.advanceTimersByTimeAsync(10);
    now += 300_000;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(longRuns.map((r) => [r.info.kind, r.agent, r.info.threshold])).toEqual([['silent', 'verify', 300_000]]);
    releases.shift()?.();
    await vi.advanceTimersByTimeAsync(10);

    await jobs.callTool('delegate', { agent: 'verify', description: 'talky', prompt: 'run other tests', run_in_background: true }, makeCtx(backend), 'tu-talky', new AbortController().signal);
    await vi.advanceTimersByTimeAsync(10);
    emit!(50);
    now += 300_000;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(longRuns).toHaveLength(1);
    releases.shift()?.();
    await vi.advanceTimersByTimeAsync(10);
  });

  it('长上下文支持 kirocli 的 contextTokens 口径；未超阈值不报，且结束后清理 longJobTimer', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const longRuns: Array<{ info: DelegateLongRunInfo; agent: string }> = [];

    // 1) 未超阈值正常结束：不报，且结束后推进时间不再触发 long_job
    const quickBackend = makeBackend(async (o) => {
      o.onUsage?.({ id: 'q1', turn: 0, input: 10_000, read: 40_000, create: 0, rate: 80, output: 500 }, 200_000);
      return { stopReason: 'end_turn', response: 'ok', sessionId: 'bs-q', toolCalls: 0 };
    });
    const jobs = mkJobs({
      longContextTokens: 300_000,
      longJobMs: 600_000,
      onLongRun: (info, agent) => longRuns.push({ info, agent }),
    });
    await jobs.callTool(
      'delegate',
      { agent: 'research', description: 'quick', prompt: 'fast lookup', run_in_background: false },
      makeCtx(quickBackend),
      'tu-quick',
      new AbortController().signal,
    );
    now += 1_200_000;
    await vi.advanceTimersByTimeAsync(1_200_000);
    expect(longRuns).toHaveLength(0);

    // 2) kirocli 风格：token 全 0 但带 contextTokens → 正常触发并记峰值
    const kiroBackend = makeBackend(async (o) => {
      o.onUsage?.({ id: 'k1', turn: 0, input: 0, read: 0, create: 0, rate: 0, output: 0, credits: 0.05, contextTokens: 350_000 }, 1_000_000);
      return { stopReason: 'end_turn', response: 'ok', sessionId: 'bs-k', toolCalls: 0 };
    });
    await jobs.callTool(
      'delegate',
      { agent: 'research', description: 'kiro', prompt: 'kiro task', run_in_background: false },
      makeCtx(kiroBackend),
      'tu-kiro',
      new AbortController().signal,
    );
    expect(longRuns).toHaveLength(1);
    expect(longRuns[0]!.info).toMatchObject({ kind: 'long_context', jobId: 'tu-kiro', contextTokens: 350_000 });

    // 3) 运行中被停止：清理 longJobTimer，之后推进时间不再触发
    let started!: () => void;
    const ready = new Promise<void>((r) => (started = r));
    const slowBackend = makeBackend(async (o) => {
      started();
      await new Promise<void>((_, rej) => o.signal.addEventListener('abort', () => rej(new Error('已取消')), { once: true }));
      return { stopReason: 'end_turn', response: '', sessionId: 'bs-s', toolCalls: 0 };
    });
    await jobs.callTool(
      'delegate',
      { agent: 'research', description: 'stopped', prompt: 'stop early', run_in_background: true },
      makeCtx(slowBackend),
      'tu-stop-timer',
      new AbortController().signal,
    );
    await ready;
    expect(jobs.stopByToolUse('tu-stop-timer')).toBe(true);
    now += 1_200_000;
    await vi.advanceTimersByTimeAsync(1_200_000);
    expect(longRuns).toHaveLength(1);

    const jobRecs = readJsonl(monDir, 'sess-1').filter((e): e is JobRecord => e.kind === 'job');
    expect(jobRecs.find((j) => j.jobId === 'tu-quick')?.peakContextTokens).toBe(50_000);
    expect(jobRecs.find((j) => j.jobId === 'tu-kiro')?.peakContextTokens).toBe(350_000);
    expect(jobRecs.find((j) => j.jobId === 'tu-stop-timer')?.peakContextTokens).toBeUndefined();
  });
});

describe('AcpPool.processFor', () => {
  it('返回会话所在常驻进程的 pid、activeSessions 与 exclusive', async () => {
    class FakeChild extends EventEmitter {
      pid = 4321;
      stdin = new PassThrough();
      stdout = new PassThrough();
      stderr = new PassThrough();
      constructor(private readonly onMsg: (m: any, c: FakeChild) => void) {
        super();
        let buf = '';
        this.stdin.on('data', (d) => {
          buf += d.toString();
          for (;;) {
            const idx = buf.indexOf('\n');
            if (idx < 0) break;
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (line) this.onMsg(JSON.parse(line), this);
          }
        });
      }
      send(m: any) {
        this.stdout.write(JSON.stringify(m) + '\n');
      }
    }

    const promptResolvers = new Map<string, () => void>();
    let seq = 0;
    const flavor: AcpFlavor = {
      id: 'test-acp',
      label: 'TestACP',
      spawnArgs: () => ['acp'],
      notLoggedInMessage: () => 'not logged in',
      parseModels: () => null,
    };

    const pool = new AcpPool({
      flavor,
      kill: () => {},
      spawn: (() =>
        new FakeChild((m, c) => {
          if (m.method === 'initialize') c.send({ jsonrpc: '2.0', id: m.id, result: {} });
          else if (m.method === 'session/new') c.send({ jsonrpc: '2.0', id: m.id, result: { sessionId: `sid-${++seq}` } });
          else if (m.method === 'session/prompt') {
            promptResolvers.set(m.params.sessionId, () => c.send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }));
          }
        })) as any,
    });

    try {
      const s1Ready = new Promise<string>((r) => {
        void pool.run({
          binPath: '/fake/acp',
          cwd: '/work',
          prompt: 'p1',
          signal: new AbortController().signal,
          onSession: (sid) => r(sid),
        });
      });
      const sid1 = await s1Ready;
      await new Promise((r) => setTimeout(r, 10));
      // 独占一个会话
      expect(pool.processFor(sid1, 'default')).toMatchObject({ pid: 4321, activeSessions: 1, exclusive: true });

      // 同一进程再跑第二个会话 → 不再独占
      const s2Ready = new Promise<string>((r) => {
        void pool.run({
          binPath: '/fake/acp',
          cwd: '/work',
          prompt: 'p2',
          signal: new AbortController().signal,
          onSession: (sid) => r(sid),
        });
      });
      const sid2 = await s2Ready;
      await new Promise((r) => setTimeout(r, 10));
      expect(pool.processFor(sid1, 'default')).toMatchObject({ pid: 4321, activeSessions: 2, exclusive: false });
      expect(pool.processFor(sid2, 'default')).toMatchObject({ pid: 4321, activeSessions: 2, exclusive: false });

      // 结束 sid2 → sid1 恢复独占
      promptResolvers.get(sid2)?.();
      await new Promise((r) => setTimeout(r, 20));
      expect(pool.processFor(sid1, 'default')).toMatchObject({ pid: 4321, activeSessions: 1, exclusive: true });

      // 结束 sid1 → 两个都不再 busy，但会话仍在池里，exclusive 仍为 true（activeSessions = 0）
      promptResolvers.get(sid1)?.();
      await new Promise((r) => setTimeout(r, 20));
      expect(pool.processFor(sid1, 'default')).toMatchObject({ pid: 4321, activeSessions: 0, exclusive: true });
    } finally {
      pool.dispose();
    }
  });
});
