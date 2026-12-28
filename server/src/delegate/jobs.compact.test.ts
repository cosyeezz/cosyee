import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DELEGATE_COMPACT_SUBTYPE,
  isDelegateCompactEvent,
  type CachePoint,
  type DelegateCompactEvent,
  type DelegateNotification,
} from '@cosyee/shared';
import {
  type BackendCompactOptions,
  type BackendCompactResult,
  BackendError,
  type BackendResult,
  type BackendRunOptions,
  type DelegateBackend,
} from './backend.js';
import { COMPACT_HANDOFF_PROMPT, DELEGATE_COMPACT_TOKENS_ENV } from '../engine/shared/compact.js';
import type { GitRunner } from './context.js';
import { DelegateJobs } from './jobsFixture.js';
import type { DelegateCtx } from './jobTypes.js';
import { WorkspaceLimiter } from './limiter.js';
import type { PersistedJobs } from './record.js';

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

function extractConvId(res: Json): string {
  const text: string = res?.content?.[0]?.text ?? '';
  const m = /conversation_id:\s*(dlg_[0-9a-f]+)/.exec(text);
  if (!m) throw new Error(`未找到 conversation_id: ${text}`);
  return m[1]!;
}

let usageSeq = 0;
function usagePoint(input: number): CachePoint {
  return {
    id: `u_${++usageSeq}`,
    turn: 0,
    input,
    create: 0,
    read: 0,
    rate: 0,
    output: 100,
    model: 'test-model',
    at: Date.now(),
  };
}

function makeBackend(opts: {
  run: (o: BackendRunOptions) => Promise<BackendResult>;
  compact?: (o: BackendCompactOptions) => Promise<BackendCompactResult>;
  id?: string;
}): DelegateBackend {
  return {
    id: opts.id ?? 'codex',
    label: 'Fake',
    available: () => true,
    models: async () => ({ models: [], current: null, at: 0 }),
    run: opts.run,
    ...(opts.compact ? { compact: opts.compact } : {}),
  };
}

function makeCtx(backend: DelegateBackend, cwd = '/work'): DelegateCtx {
  return {
    cwd,
    backend,
    agents: { configDir: '', cwd: '', disabled: [] },
  };
}

describe('DelegateJobs 宿主自动压缩编排', () => {
  const savedEnv = process.env[DELEGATE_COMPACT_TOKENS_ENV];

  afterEach(() => {
    if (savedEnv === undefined) delete process.env[DELEGATE_COMPACT_TOKENS_ENV];
    else process.env[DELEGATE_COMPACT_TOKENS_ENV] = savedEnv;
  });

  it('阈值触发 → 等工具结束 → 中断 → 交接轮 → compact → 续接，最终结果不含交接笔记且交接笔记落盘', async () => {
    const prompts: string[] = [];
    const compactCalls: BackendCompactOptions[] = [];
    const events: Json[] = [];
    const saves: PersistedJobs[] = [];
    const finished: DelegateNotification[] = [];

    let turn1Opts: BackendRunOptions | null = null;
    let releaseTurn1!: (r: BackendResult) => void;
    let compactStateDuringRun = '';

    const backend = makeBackend({
      run: async (o) => {
        prompts.push(o.prompt);
        o.onSession?.('sess-1', 'acc-1');
        if (prompts.length === 1) {
          turn1Opts = o;
          // 先开启一个进行中的工具
          o.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Bash', kind: 'execute', status: 'in_progress' });
          o.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已完成前半段' } });
          // 上下文超过默认阈值 190000
          o.onUsage?.(usagePoint(195_000), 200_000);
          return new Promise<BackendResult>((r) => {
            releaseTurn1 = r;
          });
        }
        if (prompts.length === 2) {
          // 交接轮
          expect(o.sessionId).toBe('sess-1');
          expect(o.accountId).toBe('acc-1');
          expect(o.prompt).toBe(COMPACT_HANDOFF_PROMPT);
          return { stopReason: 'end_turn', response: 'HANDOFF_SECRET_NOTE_123', sessionId: 'sess-1', accountId: 'acc-1', toolCalls: 0 };
        }
        // 续接轮
        expect(o.sessionId).toBe('sess-1');
        expect(o.accountId).toBe('acc-1');
        expect(o.prompt).toContain('Context was compacted');
        expect(o.prompt).toContain('HANDOFF_SECRET_NOTE_123');
        o.onUsage?.(usagePoint(25_000), 200_000);
        return { stopReason: 'end_turn', response: '后半段全部完成', sessionId: 'sess-1', accountId: 'acc-1', toolCalls: 0 };
      },
      compact: async (o) => {
        compactCalls.push(o);
        compactStateDuringRun = jobs.list()[0]?.state ?? '';
        o.onUpdate?.({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'summarizing' } });
        o.onUsage?.(usagePoint(5_000), 200_000);
        o.onWarn?.('minor compact note');
        return { ok: true, before: 195_000, after: 25_000 };
      },
    });

    const jobs = new DelegateJobs({
      git: noGit,
      limiter: new WorkspaceLimiter(),
      onEvents: (evs) => events.push(...evs),
      onFinish: (n) => finished.push(n),
      persistDebounceMs: 1,
      persist: {
        save: async (d) => {
          saves.push(structuredClone(d));
        },
        load: () => null,
      },
    });

    const ac = new AbortController();
    const res = await jobs.callTool('delegate', { agent: 'general-purpose', prompt: '完成大任务', run_in_background: true }, makeCtx(backend, '/my-proj'), 'tu-c1', ac.signal);
    const cid = extractConvId(res);
    await waitUntil(() => turn1Opts !== null);

    // 工具尚未结束，不能立即打断
    await tick(15);
    expect(turn1Opts!.signal.aborted).toBe(false);

    // 工具结束 → 立即打断本轮
    turn1Opts!.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' });
    expect(turn1Opts!.signal.aborted).toBe(true);

    releaseTurn1({ stopReason: 'cancelled', response: '已完成前半段', sessionId: 'sess-1', accountId: 'acc-1', toolCalls: 1 });
    await waitUntil(() => finished.length === 1);

    expect(finished[0]!.status).toBe('done');
    expect(prompts).toHaveLength(3);
    expect(compactCalls).toHaveLength(1);
    expect(compactCalls[0]!.cwd).toBe('/my-proj');
    expect(compactCalls[0]!.sessionId).toBe('sess-1');
    expect(compactCalls[0]!.accountId).toBe('acc-1');
    expect(compactCalls[0]!.instructions).toBeTruthy();
    expect(compactStateDuringRun).toBe('running');

    // 最终结果包含前半段（带压缩打断后缀）与后半段，不含交接笔记
    const resultRes = await jobs.callTool('delegate_result', { result_id: finished[0]!.resultId! }, makeCtx(backend), 'tu-res', ac.signal);
    const resultText: string = resultRes.content[0].text;
    expect(resultText).toContain('已完成前半段');
    expect(resultText).toContain('(interrupted for context compaction)');
    expect(resultText).toContain('后半段全部完成');
    expect(resultText).not.toContain('HANDOFF_SECRET_NOTE_123');

    // 交接笔记随任务持久化
    const lastSave = saves[saves.length - 1]!;
    expect(lastSave.jobs.find((j) => j.conversationId === cid)?.compactNote).toBe('HANDOFF_SECRET_NOTE_123');

    // 过程记录事件完整，交接笔记全文在 handoff 事件中可见
    const compactEvs = events.filter(isDelegateCompactEvent) as DelegateCompactEvent[];
    expect(compactEvs.map((e) => e.phase)).toEqual(['triggered', 'handoff', 'compacting', 'compacted', 'resumed']);
    expect(compactEvs[0]!.tokens).toBe(195_000);
    expect(compactEvs[1]!.note).toBe('HANDOFF_SECRET_NOTE_123');
    expect(compactEvs[3]!.before).toBe(195_000);
    expect(compactEvs[3]!.after).toBe(25_000);
    expect(events.some((e) => e.subtype === 'cosyee_delegate_warn' && e.message === 'minor compact note')).toBe(true);
  });

  it('无进行中工具时立即打断，且 run 抛错分支也能走完交接 → compact → 续接', async () => {
    const prompts: string[] = [];
    const compactFn = vi.fn(async () => ({ ok: true, before: 200_000, after: 30_000 }));
    const finished: DelegateNotification[] = [];

    const backend = makeBackend({
      run: async (o) => {
        prompts.push(o.prompt);
        o.onSession?.('sess-throw', 'acc-1');
        if (prompts.length === 1) {
          o.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '先输出一点' } });
          o.onUsage?.(usagePoint(200_000), 200_000);
          // 没有进行中工具，应已立即 abort
          expect(o.signal.aborted).toBe(true);
          throw new BackendError('aborted by signal', 'sess-throw', 'acc-1');
        }
        if (prompts.length === 2) {
          return { stopReason: 'end_turn', response: 'NOTE_FROM_THROW_BRANCH', sessionId: 'sess-throw', accountId: 'acc-1', toolCalls: 0 };
        }
        o.onUsage?.(usagePoint(30_000), 200_000);
        return { stopReason: 'end_turn', response: '恢复后完成', sessionId: 'sess-throw', accountId: 'acc-1', toolCalls: 0 };
      },
      compact: compactFn,
    });

    const jobs = new DelegateJobs({ git: noGit, limiter: new WorkspaceLimiter(), onFinish: (n) => finished.push(n) });
    const ac = new AbortController();
    await jobs.callTool('delegate', { agent: 'general-purpose', prompt: '测试抛错分支', run_in_background: true }, makeCtx(backend), 'tu-c2', ac.signal);
    await waitUntil(() => finished.length === 1);

    expect(finished[0]!.status).toBe('done');
    expect(compactFn).toHaveBeenCalledTimes(1);
    const resultRes = await jobs.callTool('delegate_result', { result_id: finished[0]!.resultId! }, makeCtx(backend), 'tu-res2', ac.signal);
    const text: string = resultRes.content[0].text;
    expect(text).toContain('先输出一点');
    expect(text).toContain('(interrupted for context compaction)');
    expect(text).toContain('恢复后完成');
    expect(text).not.toContain('NOTE_FROM_THROW_BRANCH');
  });

  it('去重：本轮已触发后，中断时后端回放的分步用量（先低于阈值再超过）不重复触发', async () => {
    const prompts: string[] = [];
    const events: Json[] = [];
    const compactFn = vi.fn(async () => ({ ok: true, before: 200_000, after: 30_000 }));
    const finished: DelegateNotification[] = [];

    const backend = makeBackend({
      run: async (o) => {
        prompts.push(o.prompt);
        o.onSession?.('sess-replay', 'acc-1');
        if (prompts.length === 1) {
          o.onUsage?.(usagePoint(195_000), 200_000);
          expect(o.signal.aborted).toBe(true);
          // agy 实测：中断时回放本轮各步用量
          o.onUsage?.(usagePoint(11_000), 200_000);
          o.onUsage?.(usagePoint(194_000), 200_000);
          return { stopReason: 'cancelled', response: '前半', sessionId: 'sess-replay', accountId: 'acc-1', toolCalls: 0 };
        }
        if (prompts.length === 2) {
          return { stopReason: 'end_turn', response: 'NOTE', sessionId: 'sess-replay', accountId: 'acc-1', toolCalls: 0 };
        }
        o.onUsage?.(usagePoint(30_000), 200_000);
        return { stopReason: 'end_turn', response: '完成', sessionId: 'sess-replay', accountId: 'acc-1', toolCalls: 0 };
      },
      compact: compactFn,
    });

    const jobs = new DelegateJobs({ git: noGit, limiter: new WorkspaceLimiter(), onEvents: (evs) => events.push(...evs), onFinish: (n) => finished.push(n) });
    const ac = new AbortController();
    await jobs.callTool('delegate', { agent: 'general-purpose', prompt: '测试回放', run_in_background: true }, makeCtx(backend), 'tu-replay', ac.signal);
    await waitUntil(() => finished.length === 1);

    expect(finished[0]!.status).toBe('done');
    expect(compactFn).toHaveBeenCalledTimes(1);
    expect(prompts).toHaveLength(3);
    const phases = (events.filter(isDelegateCompactEvent) as DelegateCompactEvent[]).map((e) => e.phase);
    expect(phases).toEqual(['triggered', 'handoff', 'compacting', 'compacted', 'resumed']);
  });

  it('去重：压缩后用量仍高不再触发；回落后再次超过阈值可再触发', async () => {
    // 场景 A：压缩后用量仍高（200k）→ 不再触发
    {
      let turns = 0;
      const compactFn = vi.fn(async () => ({ ok: true }));
      const finished: DelegateNotification[] = [];
      const backend = makeBackend({
        run: async (o) => {
          turns++;
          o.onSession?.('sess-dedup-a', 'acc-1');
          if (turns === 1) {
            o.onUsage?.(usagePoint(200_000), 200_000);
            return { stopReason: 'cancelled', response: '', sessionId: 'sess-dedup-a', toolCalls: 0 };
          }
          if (turns === 2) {
            return { stopReason: 'end_turn', response: 'handoff-1', sessionId: 'sess-dedup-a', toolCalls: 0 };
          }
          // 续接轮用量依然 ≥ 190k（未回落），不应再次触发
          o.onUsage?.(usagePoint(205_000), 200_000);
          expect(o.signal.aborted).toBe(false);
          return { stopReason: 'end_turn', response: 'done-a', sessionId: 'sess-dedup-a', toolCalls: 0 };
        },
        compact: compactFn,
      });
      const jobs = new DelegateJobs({ git: noGit, limiter: new WorkspaceLimiter(), onFinish: (n) => finished.push(n) });
      await jobs.callTool('delegate', { agent: 'general-purpose', prompt: 'p', run_in_background: true }, makeCtx(backend), 'tu-da', new AbortController().signal);
      await waitUntil(() => finished.length === 1);
      expect(compactFn).toHaveBeenCalledTimes(1);
      expect(turns).toBe(3);
    }

    // 场景 B：压缩后用量回落到 40k（重新武装），随后再次超过 190k → 再次触发
    {
      let turns = 0;
      const compactFn = vi.fn(async () => ({ ok: true }));
      const finished: DelegateNotification[] = [];
      const backend = makeBackend({
        run: async (o) => {
          turns++;
          o.onSession?.('sess-dedup-b', 'acc-1');
          if (turns === 1) {
            o.onUsage?.(usagePoint(195_000), 200_000);
            return { stopReason: 'cancelled', response: '', sessionId: 'sess-dedup-b', toolCalls: 0 };
          }
          if (turns === 2) {
            return { stopReason: 'end_turn', response: 'handoff-1', sessionId: 'sess-dedup-b', toolCalls: 0 };
          }
          if (turns === 3) {
            // 先回落到阈值以下（重新武装）
            o.onUsage?.(usagePoint(40_000), 200_000);
            expect(o.signal.aborted).toBe(false);
            // 再涨超阈值 → 应触发第二次压缩
            o.onUsage?.(usagePoint(196_000), 200_000);
            expect(o.signal.aborted).toBe(true);
            return { stopReason: 'cancelled', response: 'mid-progress', sessionId: 'sess-dedup-b', toolCalls: 0 };
          }
          if (turns === 4) {
            expect(o.prompt).toBe(COMPACT_HANDOFF_PROMPT);
            return { stopReason: 'end_turn', response: 'handoff-2', sessionId: 'sess-dedup-b', toolCalls: 0 };
          }
          o.onUsage?.(usagePoint(30_000), 200_000);
          return { stopReason: 'end_turn', response: 'done-b', sessionId: 'sess-dedup-b', toolCalls: 0 };
        },
        compact: compactFn,
      });
      const jobs = new DelegateJobs({ git: noGit, limiter: new WorkspaceLimiter(), onFinish: (n) => finished.push(n) });
      await jobs.callTool('delegate', { agent: 'general-purpose', prompt: 'p', run_in_background: true }, makeCtx(backend), 'tu-db', new AbortController().signal);
      await waitUntil(() => finished.length === 1);
      expect(compactFn).toHaveBeenCalledTimes(2);
      expect(turns).toBe(5);
    }
  });

  it('compact 返回 ok:false 或抛非取消错误：禁用后续宿主压缩并带 compacted=false 续接', async () => {
    for (const mode of ['false', 'throw'] as const) {
      let turns = 0;
      const prompts: string[] = [];
      const events: Json[] = [];
      const finished: DelegateNotification[] = [];
      const compactFn = vi.fn(async (): Promise<BackendCompactResult> => {
        if (mode === 'throw') throw new Error('rpc crashed');
        return { ok: false, detail: 'compact unsupported' };
      });
      const backend = makeBackend({
        run: async (o) => {
          turns++;
          prompts.push(o.prompt);
          o.onSession?.(`sess-fail-${mode}`, 'acc-1');
          if (turns === 1) {
            o.onUsage?.(usagePoint(200_000), 200_000);
            return { stopReason: 'cancelled', response: '', sessionId: `sess-fail-${mode}`, toolCalls: 0 };
          }
          if (turns === 2) {
            return { stopReason: 'end_turn', response: 'saved-handoff-note', sessionId: `sess-fail-${mode}`, toolCalls: 0 };
          }
          // 即使之后回落再超过阈值，也因为 compactDisabled 不再触发
          o.onUsage?.(usagePoint(30_000), 200_000);
          o.onUsage?.(usagePoint(210_000), 200_000);
          expect(o.signal.aborted).toBe(false);
          return { stopReason: 'end_turn', response: 'continued-ok', sessionId: `sess-fail-${mode}`, toolCalls: 0 };
        },
        compact: compactFn,
      });

      const jobs = new DelegateJobs({
        git: noGit,
        limiter: new WorkspaceLimiter(),
        onEvents: (evs) => events.push(...evs),
        onFinish: (n) => finished.push(n),
      });
      await jobs.callTool('delegate', { agent: 'general-purpose', prompt: 'p', run_in_background: true }, makeCtx(backend), `tu-f-${mode}`, new AbortController().signal);
      await waitUntil(() => finished.length === 1);

      expect(finished[0]!.status).toBe('done');
      expect(compactFn).toHaveBeenCalledTimes(1);
      expect(prompts[2]).toContain('Context compaction did not complete');
      expect(prompts[2]).toContain('saved-handoff-note');
      const compactEvs = events.filter(isDelegateCompactEvent);
      expect(compactEvs.map((e) => e.phase)).toEqual(['triggered', 'handoff', 'compacting', 'failed', 'resumed']);
      expect(compactEvs[3]!.detail).toContain(mode === 'throw' ? 'rpc crashed' : 'compact unsupported');
    }
  });

  it('交接轮本身出错：禁用宿主压缩，不调用 compact、不发续接，按原有错误处理走', async () => {
    let turns = 0;
    const events: Json[] = [];
    const finished: DelegateNotification[] = [];
    const compactFn = vi.fn(async () => ({ ok: true }));

    const backend = makeBackend({
      run: async (o) => {
        turns++;
        o.onSession?.('sess-herr', 'acc-1');
        if (turns === 1) {
          o.onUsage?.(usagePoint(200_000), 200_000);
          return { stopReason: 'cancelled', response: 'partial-work', sessionId: 'sess-herr', toolCalls: 0 };
        }
        // 交接轮抛致命错误（不可重试）
        throw new BackendError('invalid request payload', 'sess-herr', 'acc-1');
      },
      compact: compactFn,
    });

    const jobs = new DelegateJobs({
      git: noGit,
      limiter: new WorkspaceLimiter(),
      onEvents: (evs) => events.push(...evs),
      onFinish: (n) => finished.push(n),
    });
    await jobs.callTool('delegate', { agent: 'general-purpose', prompt: 'p', run_in_background: true }, makeCtx(backend), 'tu-herr', new AbortController().signal);
    await waitUntil(() => finished.length === 1);

    expect(finished[0]!.status).toBe('error');
    expect(turns).toBe(2);
    expect(compactFn).not.toHaveBeenCalled();
    const compactEvs = events.filter(isDelegateCompactEvent);
    expect(compactEvs.map((e) => e.phase)).toEqual(['triggered', 'failed']);
    expect(compactEvs[1]!.detail).toContain('交接轮失败');
  });

  it('压缩打断后文字只在返回值里：这段文字也保留在最终结果中', async () => {
    const finished: DelegateNotification[] = [];
    let n = 0;
    const backend = makeBackend({
      run: async (o) => {
        o.onSession?.('sess-ret', 'acc-1');
        if (++n === 1) {
          o.onUsage?.(usagePoint(195_000), 200_000);
          await waitUntil(() => o.signal.aborted);
          return { stopReason: 'cancelled', response: '返回值里的前半段', sessionId: 'sess-ret', accountId: 'acc-1', toolCalls: 0 };
        }
        return { stopReason: 'end_turn', response: n === 2 ? '交接笔记' : '后半段', sessionId: 'sess-ret', accountId: 'acc-1', toolCalls: 0 };
      },
      compact: async () => ({ ok: true }),
    });
    const jobs = new DelegateJobs({ git: noGit, limiter: new WorkspaceLimiter(), onFinish: (note) => finished.push(note) });
    await jobs.callTool('delegate', { agent: 'general-purpose', prompt: 'p', run_in_background: true }, makeCtx(backend), 'tu-ret', new AbortController().signal);
    await waitUntil(() => finished.length === 1);
    expect(finished[0]!.status).toBe('done');
    expect(finished[0]!.result).toMatch(/返回值里的前半段\s+\(interrupted for context compaction\)/);
    expect(finished[0]!.result).toContain('后半段');
  });

  it('无 compact 方法的后端不触发宿主压缩', async () => {
    const events: Json[] = [];
    const finished: DelegateNotification[] = [];
    let turns = 0;

    const backend = makeBackend({
      run: async (o) => {
        turns++;
        o.onSession?.('sess-nocompact', 'acc-1');
        o.onUsage?.(usagePoint(250_000), 300_000);
        expect(o.signal.aborted).toBe(false);
        return { stopReason: 'end_turn', response: 'ok', sessionId: 'sess-nocompact', toolCalls: 0 };
      },
    });

    const jobs = new DelegateJobs({
      git: noGit,
      limiter: new WorkspaceLimiter(),
      onEvents: (evs) => events.push(...evs),
      onFinish: (n) => finished.push(n),
    });
    await jobs.callTool('delegate', { agent: 'general-purpose', prompt: 'p', run_in_background: true }, makeCtx(backend), 'tu-nc', new AbortController().signal);
    await waitUntil(() => finished.length === 1);

    expect(turns).toBe(1);
    expect(finished[0]!.status).toBe('done');
    expect(events.filter((e) => e.subtype === DELEGATE_COMPACT_SUBTYPE)).toHaveLength(0);
  });

  it('用户停止在 compact 进行中取消压缩，且不进入续接轮', async () => {
    let turns = 0;
    let compactSignal: AbortSignal | null = null;
    const finished: DelegateNotification[] = [];

    const backend = makeBackend({
      run: async (o) => {
        turns++;
        o.onSession?.('sess-stop', 'acc-1');
        if (turns === 1) {
          o.onUsage?.(usagePoint(200_000), 200_000);
          return { stopReason: 'cancelled', response: 'part1', sessionId: 'sess-stop', toolCalls: 0 };
        }
        return { stopReason: 'end_turn', response: 'handoff-note', sessionId: 'sess-stop', toolCalls: 0 };
      },
      compact: (o) => {
        compactSignal = o.signal;
        return new Promise<BackendCompactResult>((_resolve, reject) => {
          o.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
        });
      },
    });

    const jobs = new DelegateJobs({ git: noGit, limiter: new WorkspaceLimiter(), onFinish: (n) => finished.push(n) });
    const ac = new AbortController();
    const res = await jobs.callTool('delegate', { agent: 'general-purpose', prompt: 'p', run_in_background: true }, makeCtx(backend), 'tu-stop', ac.signal);
    const cid = extractConvId(res);

    await waitUntil(() => compactSignal !== null);
    expect(jobs.list().find((j) => j.conversationId === cid)?.state).toBe('running');

    // 用户停止任务
    expect(jobs.stopByToolUse('tu-stop')).toBe(true);
    expect(compactSignal!.aborted).toBe(true);
    await waitUntil(() => finished.length === 1);

    expect(finished[0]!.status).toBe('stopped');
    expect(turns).toBe(2); // 不会进入第 3 轮续接
  });

  it('环境变量 COSYEE_DELEGATE_COMPACT_TOKENS 覆盖宿主阈值', async () => {
    process.env[DELEGATE_COMPACT_TOKENS_ENV] = '5000';
    let turns = 0;
    const compactFn = vi.fn(async () => ({ ok: true, before: 5_000, after: 1_000 }));
    const finished: DelegateNotification[] = [];

    const backend = makeBackend({
      run: async (o) => {
        turns++;
        o.onSession?.('sess-env', 'acc-1');
        if (turns === 1) {
          // 低于 5000 不触发
          o.onUsage?.(usagePoint(4_000), 200_000);
          expect(o.signal.aborted).toBe(false);
          // 达到 5000 立即触发
          o.onUsage?.(usagePoint(5_000), 200_000);
          expect(o.signal.aborted).toBe(true);
          return { stopReason: 'cancelled', response: '', sessionId: 'sess-env', toolCalls: 0 };
        }
        if (turns === 2) {
          return { stopReason: 'end_turn', response: 'env-handoff', sessionId: 'sess-env', toolCalls: 0 };
        }
        o.onUsage?.(usagePoint(1_000), 200_000);
        return { stopReason: 'end_turn', response: 'env-done', sessionId: 'sess-env', toolCalls: 0 };
      },
      compact: compactFn,
    });

    const jobs = new DelegateJobs({ git: noGit, limiter: new WorkspaceLimiter(), onFinish: (n) => finished.push(n) });
    await jobs.callTool('delegate', { agent: 'general-purpose', prompt: 'p', run_in_background: true }, makeCtx(backend), 'tu-env', new AbortController().signal);
    await waitUntil(() => finished.length === 1);

    expect(compactFn).toHaveBeenCalledTimes(1);
    expect(turns).toBe(3);
  });

  it('steer 与压缩同时待发时先走压缩流程，用户 steer 排在续接项之后', async () => {
    const prompts: string[] = [];
    let turn1Opts: BackendRunOptions | null = null;
    let releaseTurn1!: (r: BackendResult) => void;
    const compactFn = vi.fn(async () => ({ ok: true }));
    const finished: DelegateNotification[] = [];

    const backend = makeBackend({
      run: async (o) => {
        prompts.push(o.prompt);
        o.onSession?.('sess-prio', 'acc-1');
        if (prompts.length === 1) {
          turn1Opts = o;
          o.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'tc-p', title: 'Bash', kind: 'execute', status: 'in_progress' });
          o.onUsage?.(usagePoint(195_000), 200_000);
          return new Promise<BackendResult>((r) => {
            releaseTurn1 = r;
          });
        }
        if (prompts.length === 2) {
          return { stopReason: 'end_turn', response: 'prio-note', sessionId: 'sess-prio', toolCalls: 0 };
        }
        o.onUsage?.(usagePoint(20_000), 200_000);
        return { stopReason: 'end_turn', response: `reply-${prompts.length}`, sessionId: 'sess-prio', toolCalls: 0 };
      },
      compact: compactFn,
    });

    const jobs = new DelegateJobs({ git: noGit, limiter: new WorkspaceLimiter(), onFinish: (n) => finished.push(n) });
    const ac = new AbortController();
    const res = await jobs.callTool('delegate', { agent: 'general-purpose', prompt: '原任务', run_in_background: true }, makeCtx(backend), 'tu-prio', ac.signal);
    const cid = extractConvId(res);
    await waitUntil(() => turn1Opts !== null);

    // 工具进行中时用户发 steer 消息
    await jobs.callTool('delegate_send', { conversation_id: cid, message: '用户的插话', mode: 'steer' }, makeCtx(backend), 'tu-send', ac.signal);
    expect(turn1Opts!.signal.aborted).toBe(false);

    // 工具结束 → 压缩优先于 steer
    turn1Opts!.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-p', status: 'completed' });
    expect(turn1Opts!.signal.aborted).toBe(true);
    releaseTurn1({ stopReason: 'cancelled', response: '', sessionId: 'sess-prio', toolCalls: 1 });

    await waitUntil(() => finished.length === 1);
    expect(compactFn).toHaveBeenCalledTimes(1);
    expect(prompts).toHaveLength(4);
    expect(prompts[1]).toBe(COMPACT_HANDOFF_PROMPT);
    expect(prompts[2]).toContain('Context was compacted');
    expect(prompts[3]).toContain('用户的插话');
  });

  it('排空（drain）在 compact 进行中放弃压缩流程并置 paused，不留下悬挂的续接项', async () => {
    let turns = 0;
    let compactSignal: AbortSignal | null = null;
    const finished: DelegateNotification[] = [];

    const backend = makeBackend({
      run: async (o) => {
        turns++;
        o.onSession?.('sess-drain', 'acc-1');
        if (turns === 1) {
          o.onUsage?.(usagePoint(200_000), 200_000);
          return { stopReason: 'cancelled', response: '', sessionId: 'sess-drain', toolCalls: 0 };
        }
        return { stopReason: 'end_turn', response: 'drain-note', sessionId: 'sess-drain', toolCalls: 0 };
      },
      compact: (o) => {
        compactSignal = o.signal;
        return new Promise<BackendCompactResult>((_resolve, reject) => {
          o.signal.addEventListener('abort', () => reject(new Error('drain')), { once: true });
        });
      },
    });

    const jobs = new DelegateJobs({ git: noGit, limiter: new WorkspaceLimiter(), onFinish: (n) => finished.push(n) });
    const res = await jobs.callTool('delegate', { agent: 'general-purpose', prompt: 'p', run_in_background: true }, makeCtx(backend), 'tu-drain', new AbortController().signal);
    const cid = extractConvId(res);
    await waitUntil(() => compactSignal !== null);

    const report = await jobs.drain({ timeoutMs: 5000 });
    expect(compactSignal!.aborted).toBe(true);
    expect(report).toEqual({ paused: [cid], finished: [], forced: [] });
    expect(jobs.list().find((j) => j.conversationId === cid)?.state).toBe('paused');
    expect(turns).toBe(2);
    expect(finished).toHaveLength(0);
  });
});
