import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DelegateNotification } from '@cosyee/shared';
import type { DelegateBackend, BackendRunOptions, BackendResult } from './backend.js';
import { MAX_ID_CACHE, MAX_JOBS, PERSIST_RESULT_MAX, PERSIST_TRUNC_MARK } from './format.js';
import { DelegateJobs } from './jobs.js';
import type { DelegateCtx } from './jobTypes.js';
import { WorkspaceLimiter } from './limiter.js';
import { DelegatePersistence, type PersistableJob, type PersistenceStorage } from './persistence.js';
import { type DelegateIdRecord, type DelegateIndexEntry, type PersistedJobs } from './record.js';
import { DelegateRecorder } from './recordFixture.js';
import type { DelegateCommit } from './store.js';

function fakeJob(overrides: Partial<PersistableJob> = {}): PersistableJob {
  return {
    conversationId: overrides.conversationId ?? `dlg_${'a'.repeat(24)}`,
    toolUseId: overrides.toolUseId ?? 'toolu_1',
    description: overrides.description ?? 'task',
    agent: overrides.agent ?? { name: 'general-purpose' },
    background: overrides.background ?? true,
    state: overrides.state ?? 'done',
    startedAt: overrides.startedAt ?? 1000,
    endedAt: overrides.endedAt,
    error: overrides.error,
    originalPrompt: overrides.originalPrompt ?? 'do work',
    cwd: overrides.cwd ?? '/work',
    persistedRoute: overrides.persistedRoute ?? null,
    runRoute: overrides.runRoute,
    gen: overrides.gen ?? {},
    skillNames: overrides.skillNames ?? [],
    toolCalls: overrides.toolCalls ?? 0,
    taskId: overrides.taskId ?? `task_${'a'.repeat(32)}`,
    compactNote: overrides.compactNote,
    queue: overrides.queue ?? [],
  };
}

function fakeBackend(runImpl: (opts: BackendRunOptions) => Promise<BackendResult>): DelegateBackend {
  return {
    id: 'claude',
    label: 'Fake',
    available: () => true,
    models: async () => ({ models: [], current: null, at: 0 }),
    run: runImpl,
  };
}

function makeCtx(cwd: string, backend: DelegateBackend): DelegateCtx {
  return {
    cwd,
    backend,
    backendFor: (id) => (id === backend.id ? backend : null),
    agents: { cwd, configDir: cwd, disabled: [] },
  };
}

function waitUntil(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (cond()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error('waitUntil timeout'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

describe('DelegatePersistence', () => {
  function atomicFixture() {
    const job = fakeJob({ state: 'running', queue: [{ text: '追加', steer: true }] });
    const id = job.conversationId;
    const reset: DelegateIdRecord = { backend: 'claude', agent: job.agent.name, cwd: job.cwd, accountId: 'newacct', createdAt: 1 };
    const rebuilt = { ...reset, sessionId: 'new-session' };
    const save = vi.fn<NonNullable<PersistenceStorage['persist']>['save']>(async () => {});
    const saveId = vi.fn(async () => {});
    const p = new DelegatePersistence({
      storage: { persist: { atomicBindings: true, save, load: () => null }, ids: { saveId, readId: async () => null } },
      persistDebounceMs: 100, getJobs: () => [job], getPending: () => [], getUnread: () => [],
      getProtectedConvIds: () => new Set([id]), warn: vi.fn(),
    });
    return { p, job, id, reset, rebuilt, save, saveId };
  }

  it('同编号连续换绑：前次成功不能清掉后次失败的版本，严格刷新只补交最新绑定和出队快照', async () => {
    const { p, job, id, reset, rebuilt, save, saveId } = atomicFixture();
    save.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('写失败'));
    p.saveIdRecord(id, reset, true);
    job.queue = [];
    p.saveIdRecord(id, rebuilt);
    await expect(p.flushPersist(true)).rejects.toThrow('委派快照尚未落盘');
    await p.flushPersist(true);
    expect(saveId).not.toHaveBeenCalled();
    expect(save.mock.calls.map(([data, commit]) => [commit.bindings, data.jobs[0]!.followUps])).toEqual([
      [[{ id, record: reset }], [{ text: '追加', steer: true }]],
      [[{ id, record: rebuilt }], undefined],
      [[{ id, record: rebuilt }], undefined],
    ]);
    p.schedulePersist(true);
    await p.flushPersist(true);
    expect(save.mock.calls[3]![1].bindings).toBeUndefined();
  });

  it('异步存储中旧写入较慢，严格刷新后不能回退到无会话且追加待发的旧快照', async () => {
    const { p, job, id, reset, rebuilt, save, saveId } = atomicFixture();
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let disk: { bindings: DelegateCommit['bindings']; jobs: PersistedJobs['jobs'] } | undefined;
    save.mockImplementation(async (data, commit) => {
      if (!commit.bindings?.[0]?.record.sessionId) await blocked;
      disk = { bindings: commit.bindings, jobs: data.jobs };
    });
    p.saveIdRecord(id, reset, true);
    job.queue = [];
    p.saveIdRecord(id, rebuilt, true);
    const flushed = p.flushPersist(true);
    release();
    await flushed;
    expect(saveId).not.toHaveBeenCalled();
    expect(disk).toEqual({ bindings: [{ id, record: rebuilt }], jobs: p.snapshotPersisted().jobs });
  });

  it.each([true, false])('交接写入中同编号重建会话，关闸前接收的变更必须补写（首次交接成功=%s）', async success => {
    const { p, job, id, reset, rebuilt, save, saveId } = atomicFixture();
    let release!: () => void;
    save.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
      release = () => success ? resolve() : reject(new Error('交接失败'));
    }));
    const handoff = { target: 'target', notices: [] };
    p.setHandoff(handoff.target, handoff.notices);
    p.saveIdRecord(id, reset, true);
    job.queue = [];
    p.saveIdRecord(id, rebuilt);
    p.beginClosing();
    const flushed = p.flushPersist();
    expect(save).toHaveBeenCalledOnce();
    expect(p.hasPendingHandoff()).toBe(true);
    release();
    await flushed;
    expect(saveId).not.toHaveBeenCalled();
    expect(save.mock.calls.map(([data, commit]) => [commit.handoff, commit.bindings, data.jobs[0]!.followUps])).toEqual([
      [handoff, [{ id, record: reset }], [{ text: '追加', steer: true }]],
      [success ? undefined : handoff, [{ id, record: rebuilt }], undefined],
    ]);
    expect(p.hasPendingHandoff()).toBe(false);
    await p.flushPersist(true);
  });

  it('合并延迟写、支持立即写并取消挂起定时器，flushPersist 等待落盘', async () => {
    vi.useFakeTimers();
    try {
      const saves: Array<{ data: PersistedJobs; commit: DelegateCommit }> = [];
      let blockNextSave = false;
      let releaseSave: (() => void) | null = null;
      const storage: PersistenceStorage = {
        persist: {
          save: async (data, commit) => {
            saves.push({ data, commit });
            if (blockNextSave) {
              blockNextSave = false;
              await new Promise<void>((r) => {
                releaseSave = r;
              });
            }
          },
          load: () => null,
        },
      };
      const jobs: PersistableJob[] = [fakeJob()];
      const p = new DelegatePersistence({
        storage,
        persistDebounceMs: 100,
        getJobs: () => jobs,
        getPending: () => [],
        getUnread: () => [],
        getProtectedConvIds: () => new Set(),
      });

      // 连续多次非立即调度应合并成一次写盘
      p.schedulePersist(false);
      p.schedulePersist(false);
      p.schedulePersist(false);
      expect(saves).toHaveLength(0);

      vi.advanceTimersByTime(99);
      expect(saves).toHaveLength(0);

      vi.advanceTimersByTime(1);
      await p.flushPersist();
      expect(saves).toHaveLength(1);

      // 非立即调度后立即写：应取消定时器只写一次
      p.schedulePersist(false);
      p.schedulePersist(true);
      await p.flushPersist();
      expect(saves).toHaveLength(2);
      vi.advanceTimersByTime(200);
      expect(saves).toHaveLength(2);

      // 非立即调度后直接 flushPersist：应立刻刷出、真正等待在途写入完成后才 resolve，且不再延迟触发
      blockNextSave = true;
      p.schedulePersist(false);
      expect(saves).toHaveLength(2);
      let flushed = false;
      const flushP = p.flushPersist().then(() => {
        flushed = true;
      });
      expect(saves).toHaveLength(3);
      expect(releaseSave).not.toBeNull();
      await Promise.resolve();
      await Promise.resolve();
      expect(flushed).toBe(false);

      releaseSave!();
      await flushP;
      expect(flushed).toBe(true);
      vi.advanceTimersByTime(200);
      expect(saves).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('beginClosing 刷出待防抖的最后一次写，此后不再写盘；dispose 禁止任何写盘与保存 id', async () => {
    vi.useFakeTimers();
    try {
      const saves: PersistedJobs[] = [];
      const savedIds: string[] = [];
      const storage: PersistenceStorage = {
        ids: {
          saveId: async (id) => { savedIds.push(id); },
          readId: async () => null,
        },
        persist: {
          save: async (data) => { saves.push(data); },
          load: () => null,
        },
      };
      const p = new DelegatePersistence({
        storage,
        persistDebounceMs: 100,
        getJobs: () => [fakeJob({ state: 'running' })],
        getPending: () => [],
        getUnread: () => [],
        getProtectedConvIds: () => new Set(),
      });

      // 调度一次延迟写后关闭：应立即落盘这一次，后续调度全部忽略
      p.schedulePersist(false);
      expect(saves).toHaveLength(0);
      p.beginClosing();
      await p.flushPersist();
      expect(saves).toHaveLength(1);

      p.schedulePersist(true);
      p.schedulePersist(false);
      vi.advanceTimersByTime(500);
      await p.flushPersist();
      expect(saves).toHaveLength(1);

      // dispose 后连 saveId 也忽略
      p.dispose();
      p.saveIdRecord(`dlg_${'b'.repeat(24)}`, { backend: 'fake', agent: 'general-purpose', cwd: '/w', createdAt: 1 });
      expect(savedIds).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('保存失败重试保留超过 MAX_JOBS 的 51 项待投结果全文', async () => {
    const pending: Array<{ n: DelegateNotification }> = [];
    const attempts: DelegateCommit[] = [];
    const p = new DelegatePersistence({
      storage: { persist: {
        load: () => null,
        save: async (_, commit) => {
          attempts.push(commit);
          if (attempts.length === 1) throw new Error('disk full');
        },
      } },
      persistDebounceMs: 50, getJobs: () => [], getPending: () => pending,
      getUnread: () => [], getProtectedConvIds: () => new Set(), warn: vi.fn(),
    });
    const expected = Array.from({ length: MAX_JOBS + 1 }, (_, i) => {
      const conversationId = `dlg_${i.toString(16).padStart(24, '0')}`;
      const text = 'x'.repeat(PERSIST_RESULT_MAX) + i;
      const id = p.storeResult(text, conversationId);
      pending.push({ n: { conversationId, taskId: `task_${i.toString(16).padStart(32, '0')}`,
        toolUseId: `toolu_${i}`, status: 'done', description: 'pending', resultId: id, result: text } });
      return { id, conversationId, text };
    });
    p.schedulePersist(true);
    await p.flushPersist();
    await p.flushPersist(true);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]!.results).toHaveLength(51);
    expect(attempts[1]!.results).toEqual(expected);
  });

  it('保存失败时回滚 commit 与 savedResults、只告警一次，并在下次成功时重试提交', async () => {
    let failCount = 2;
    const savedCalls: Array<{ data: PersistedJobs; commit: DelegateCommit }> = [];
    const warns: string[] = [];
    const storage: PersistenceStorage = {
      persist: {
        save: async (data, commit) => {
          savedCalls.push({ data, commit });
          if (failCount > 0) {
            failCount--;
            throw new Error('disk full');
          }
        },
        load: () => null,
      },
    };
    const longText = 'X'.repeat(PERSIST_RESULT_MAX + 500);
    const pending: Array<{ n: DelegateNotification }> = [];
    const p = new DelegatePersistence({
      storage,
      persistDebounceMs: 50,
      getJobs: () => [fakeJob()],
      getPending: () => pending,
      getUnread: () => [],
      getProtectedConvIds: () => new Set(),
      warn: (msg) => warns.push(msg),
    });

    const convId = `dlg_${'a'.repeat(24)}`;
    const resId = p.storeResult(longText, convId);
    const notice: DelegateNotification = {
      conversationId: convId, taskId: `task_${'a'.repeat(32)}`,
      toolUseId: 'toolu_1',
      status: 'done',
      description: 'long',
      resultId: resId,
      result: longText,
    };
    pending.push({ n: notice });
    p.setHandoff('target-session', [notice]);

    // 第 1 次失败：告警 1 次，savedResults 回滚，commit 保留
    p.schedulePersist(true);
    await p.flushPersist();
    expect(warns).toHaveLength(1);
    // 第一次保存时 savedResults 已被乐观标记，因此快照正文被截断
    expect(savedCalls[0]!.data.pendingNotifications[0]!.result).toBe(longText.slice(0, PERSIST_RESULT_MAX) + PERSIST_TRUNC_MARK);
    // 失败后 savedResults 已回滚：此时再拍快照应保留全文
    expect(p.snapshotPersisted().pendingNotifications[0]!.result).toBe(longText);

    // 第 2 次继续失败：不再重复告警，仍带上回滚的 results 与 handoff
    p.schedulePersist(true);
    await p.flushPersist();
    expect(warns).toHaveLength(1);
    expect(savedCalls[1]!.commit.results).toHaveLength(1);
    expect(savedCalls[1]!.commit.handoff?.target).toBe('target-session');

    // 第 3 次成功：清掉失败标记并提交回滚内容
    p.schedulePersist(true);
    await p.flushPersist();
    expect(savedCalls[2]!.commit.results).toHaveLength(1);
    expect(savedCalls[2]!.commit.results![0]!.id).toBe(resId);
    expect(savedCalls[2]!.commit.handoff?.target).toBe('target-session');

    // 之后再次成功保存：commit 已清空，且快照里长结果被截断到 4000 字
    p.schedulePersist(true);
    await p.flushPersist();
    expect(savedCalls[3]!.commit.results).toHaveLength(0);
    expect(savedCalls[3]!.commit.handoff).toBeUndefined();
    expect(savedCalls[3]!.data.pendingNotifications[0]!.result).toBe(longText.slice(0, PERSIST_RESULT_MAX) + PERSIST_TRUNC_MARK);
  });

  it('结果 4000 字截断：仅当全文已记入 savedResults 时在快照中截断', async () => {
    const storage: PersistenceStorage = {
      persist: { save: async () => {}, load: () => null },
    };
    const longText = 'A'.repeat(PERSIST_RESULT_MAX + 123);
    const shortText = 'B'.repeat(PERSIST_RESULT_MAX);
    const pending: Array<{ n: DelegateNotification }> = [];
    const p = new DelegatePersistence({
      storage,
      persistDebounceMs: 50,
      getJobs: () => [fakeJob()],
      getPending: () => pending,
      getUnread: () => [],
      getProtectedConvIds: () => new Set(),
    });

    const convId = `dlg_${'c'.repeat(24)}`;
    const savedId = p.storeResult(longText, convId);
    const unsavedId = `res_${'f'.repeat(32)}`;
    const shortId = p.storeResult(shortText, convId);
    pending.push(
      { n: { conversationId: convId, taskId: `task_${'1'.repeat(32)}`, toolUseId: 't1', status: 'done', description: 'd1', resultId: savedId, result: longText } },
      { n: { conversationId: convId, taskId: `task_${'2'.repeat(32)}`, toolUseId: 't2', status: 'done', description: 'd2', resultId: unsavedId, result: longText } },
      { n: { conversationId: convId, taskId: `task_${'3'.repeat(32)}`, toolUseId: 't3', status: 'done', description: 'd3', resultId: shortId, result: shortText } },
    );

    // 未落盘前都不截断
    expect(p.snapshotPersisted().pendingNotifications[0]!.result).toBe(longText);

    // 落盘后：savedId 截断到 4000 字 + 标记；unsavedId 保留全文；恰好 4000 字的不截断
    p.schedulePersist(true);
    await p.flushPersist();
    const snap = p.snapshotPersisted();
    expect(snap.pendingNotifications[0]!.result).toBe(longText.slice(0, PERSIST_RESULT_MAX) + PERSIST_TRUNC_MARK);
    expect(snap.pendingNotifications[1]!.result).toBe(longText);
    expect(snap.pendingNotifications[2]!.result).toBe(shortText);
  });

  it('编号表超过 500 条时淘汰最早的，但保护活跃/暂停任务并可从存储重读', async () => {
    const disk = new Map<string, DelegateIdRecord>();
    const storage: PersistenceStorage = {
      ids: {
        saveId: async (id, rec) => { disk.set(id, rec); },
        readId: async (id) => disk.get(id) ?? null,
      },
    };
    const protectedId = `dlg_${'0'.repeat(24)}`;
    const p = new DelegatePersistence({
      storage,
      persistDebounceMs: 50,
      getJobs: () => [],
      getPending: () => [],
      getUnread: () => [],
      getProtectedConvIds: () => new Set([protectedId]),
    });

    const makeId = (i: number) => `dlg_${i.toString(16).padStart(24, '0')}`;
    for (let i = 0; i < MAX_ID_CACHE + 5; i++) {
      p.saveIdRecord(makeId(i), { backend: 'fake', sessionId: `s_${i}`, agent: 'general-purpose', cwd: '/w', createdAt: i });
    }

    // 第 0 条受保护，不应被淘汰
    expect(p.getId(protectedId)?.sessionId).toBe('s_0');
    // 第 1..5 条是最早的非保护记录，应从内存缓存淘汰
    for (let i = 1; i <= 5; i++) {
      expect(p.getId(makeId(i))).toBeUndefined();
    }
    // 第 6 条及最新记录仍在缓存
    expect(p.getId(makeId(6))?.sessionId).toBe('s_6');
    expect(p.getId(makeId(MAX_ID_CACHE + 4))?.sessionId).toBe(`s_${MAX_ID_CACHE + 4}`);

    // 被淘汰的记录仍可通过 resolveIdRecord 从磁盘重读
    const reloaded = await p.resolveIdRecord(makeId(1));
    expect(reloaded?.sessionId).toBe('s_1');
  });
});

describe('DelegateJobs 持久化集成', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-persist-test-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await DelegateRecorder.closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  });

  it('关闭后迟到后端事件不改写磁盘上的 running 状态', async () => {
    let finishRun!: (r: BackendResult) => void;
    let started!: () => void;
    const startedP = new Promise<void>((r) => { started = r; });
    const backend = fakeBackend((opts) => {
      opts.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } });
      started();
      return new Promise<BackendResult>((r) => { finishRun = r; });
    });

    let saveCount = 0;
    const savedState: { last: PersistedJobs | null } = { last: null };
    const jobs = new DelegateJobs({
      limiter: new WorkspaceLimiter(),
      git: async () => '',
      persistDebounceMs: 20,
      onFinish: () => {},
      persist: {
        save: async (data) => {
          saveCount++;
          savedState.last = data;
        },
        load: () => savedState.last,
      },
    });

    const launchRes = await jobs.callTool(
      'AgentStart',
      { type: 'general-purpose', description: 'bg-close', prompt: 'run' },
      makeCtx(tmpDir, backend),
      'toolu_close',
      new AbortController().signal,
    );
    expect(launchRes.isError).toBeUndefined();
    await startedP;
    await jobs.flushPersist();
    expect(savedState.last?.jobs[0]?.state).toBe('running');

    // 服务关闭：abortAll 内部调用 beginClosing()，然后通知后端
    jobs.abortAll();
    await jobs.flushPersist();
    const countAfterClose = saveCount;

    // 模拟后端迟到返回/报错
    finishRun({ sessionId: 's_late', response: 'late result', stopReason: 'end_turn', toolCalls: 0 });
    await new Promise((r) => setTimeout(r, 50));
    await jobs.flushPersist();

    expect(saveCount).toBe(countAfterClose);
    expect(savedState.last?.jobs[0]?.state).toBe('running');
  });

  it('计数假存储：标准操作序列的写入次数符合预期（防抖合并生效）', async () => {
    let saveCalls = 0;
    let upsertIndexCalls = 0;
    let saveIdCalls = 0;
    const finished: DelegateNotification[] = [];

    const backend = fakeBackend(async (opts) => {
      // 连续上报 6 次工具调用（触发 schedulePersist(false) 防抖合并）
      for (let i = 1; i <= 6; i++) {
        opts.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: `tc_${i}`, title: `Read f${i}.ts`, kind: 'read' });
        opts.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: `tc_${i}`, status: 'completed' });
      }
      return { sessionId: 'sess_1', response: 'all done', stopReason: 'end_turn', toolCalls: 6 };
    });

    const jobs = new DelegateJobs({
      limiter: new WorkspaceLimiter(),
      git: async () => '',
      persistDebounceMs: 200,
      onFinish: (n) => finished.push(n),
      ids: {
        saveId: async () => { saveIdCalls++; },
        readId: async () => null,
      },
      persist: {
        save: async () => { saveCalls++; },
        load: () => null,
        upsertIndex: async () => { upsertIndexCalls++; },
      },
    });

    const launchRes = await jobs.callTool(
      'AgentStart',
      { type: 'general-purpose', description: 'count-test', prompt: 'go' },
      makeCtx(tmpDir, backend),
      'toolu_cnt',
      new AbortController().signal,
    );
    expect(launchRes.isError).toBeUndefined();
    await waitUntil(() => finished.length === 1);
    await jobs.flushPersist();

    // ackNotification -> 立即落盘 1 次
    jobs.ackNotification(finished[0]!);
    await jobs.flushPersist();

    // AgentResult 读完 -> 清除 unread，立即落盘 1 次
    const res = await jobs.callTool(
      'AgentResult',
      { result_id: finished[0]!.resultId },
      makeCtx(tmpDir, backend),
      'toolu_res',
      new AbortController().signal,
    );
    expect(res.isError).toBeUndefined();
    await jobs.flushPersist();

    // 预期：start(1) + notify 含终态(1) + ackNotification(1) + toolResult(1) = 4 次
    // 6 次工具调用被防抖定时器合并且被紧随的立即写吸收，不会多出 6 次写盘
    expect(saveCalls).toBe(4);
    // indexSnapshot 仅在 state 变化时变更（running -> done），共 2 次 upsertIndex
    expect(upsertIndexCalls).toBe(2);
    expect(saveIdCalls).toBe(2);
  });

  it('超过 MAX_JOBS(50) 时按最早结束次序淘汰非活跃任务，保护运行中任务并写回索引', async () => {
    let clock = 1000;
    const evictedIndex: DelegateIndexEntry[] = [];
    let releaseRunning!: (r: BackendResult) => void;
    let runningStarted!: () => void;
    const runningStartedP = new Promise<void>((r) => { runningStarted = r; });

    const backend = fakeBackend((opts) => {
      if (opts.prompt.includes('keep-running')) {
        runningStarted();
        return new Promise<BackendResult>((r) => { releaseRunning = r; });
      }
      return Promise.resolve({ sessionId: `s_${clock}`, response: 'ok', stopReason: 'end_turn', toolCalls: 0 });
    });

    const jobs = new DelegateJobs({
      limiter: new WorkspaceLimiter(),
      git: async () => '',
      now: () => (clock += 10),
      persist: {
        save: async () => {},
        load: () => null,
        upsertIndex: async (entries) => {
          if (entries.length === 1) evictedIndex.push(entries[0]!);
        },
      },
    });
    const ctx = makeCtx(tmpDir, backend);
    const sig = new AbortController().signal;

    // 第 1 个：保持运行中（应受保护不被淘汰）
    const activeRes = await jobs.callTool(
      'AgentStart',
      { type: 'general-purpose', description: 'active-0', prompt: 'keep-running' },
      ctx,
      'toolu_active',
      sig,
    );
    expect(activeRes.isError).toBeUndefined();
    await runningStartedP;

    // 接下来 50 个前台任务依次完成（总数达到 51，应淘汰最早结束的 done-1）
    for (let i = 1; i <= MAX_JOBS; i++) {
      const r = await jobs.callTool(
        'AgentStart',
        { type: 'general-purpose', description: `done-${i}`, prompt: `work-${i}` },
        ctx,
        `toolu_done_${i}`,
        sig,
      );
      expect(r.isError).toBeUndefined();
      await jobs['table'].find(JSON.parse(r.content[0].text).session_id)!.gen.done;
    }

    const list = jobs.list();
    expect(list).toHaveLength(MAX_JOBS);
    expect(list.some((j) => j.toolUseId === 'toolu_active')).toBe(true);
    expect(list.some((j) => j.toolUseId === 'toolu_done_1')).toBe(false);
    expect(list.some((j) => j.toolUseId === 'toolu_done_2')).toBe(true);
    expect(evictedIndex.some((e) => e.toolUseId === 'toolu_done_1')).toBe(true);

    releaseRunning({ sessionId: 's_active', response: 'done', stopReason: 'end_turn', toolCalls: 0 });
    await waitUntil(() => jobs.list().find((j) => j.toolUseId === 'toolu_active')?.state === 'done');
  });

  it('同一份 DelegateStore SQLite 数据库读写任务、结果、未读的一致性', async () => {
    const storeDir = path.join(tmpDir, 'store');
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const rec = new DelegateRecorder(storeDir);
    const ports = rec.ports(sessionId);

    const longBody = 'LINE '.repeat(1200); // > 4000 chars
    const backend = fakeBackend(async () => ({ sessionId: 'bk_1', response: longBody, stopReason: 'end_turn', toolCalls: 0 }));
    const notices: DelegateNotification[] = [];

    const jobs1 = new DelegateJobs({
      sessionId,
      limiter: new WorkspaceLimiter(),
      git: async () => '',
      onFinish: (n) => notices.push(n),
      ...ports,
    });
    const ctx = makeCtx(tmpDir, backend);
    const sig = new AbortController().signal;

    // 任务 1：完成并保留在 pending
    const p1Res = await jobs1.callTool(
      'AgentStart',
      { type: 'general-purpose', description: 'pending-job', prompt: 'p1' },
      ctx,
      'toolu_p1',
      sig,
    );
    expect(p1Res.isError).toBeUndefined();
    await waitUntil(() => notices.length === 1);
    // 任务 2：完成后 ack 进入 unread
    const p2Res = await jobs1.callTool(
      'AgentStart',
      { type: 'general-purpose', description: 'unread-job', prompt: 'p2' },
      ctx,
      'toolu_p2',
      sig,
    );
    expect(p2Res.isError).toBeUndefined();
    await waitUntil(() => notices.length === 2);
    jobs1.ackNotification(notices[1]!);
    await jobs1.flushPersist();

    // 用同一份 SQLite 数据库重新构造 DelegateJobs 模拟重启恢复
    const jobs2 = new DelegateJobs({
      sessionId,
      limiter: new WorkspaceLimiter(),
      git: async () => '',
      onFinish: () => {},
      ...rec.ports(sessionId),
    });

    expect(jobs2.list().map((j) => j.toolUseId)).toEqual(['toolu_p1', 'toolu_p2']);
    expect(jobs2.pendingNotifications()).toHaveLength(1);
    expect(jobs2.pendingNotifications()[0]!.n.resultId).toBe(notices[0]!.resultId);
    // pending 长结果在快照中截断，但 AgentResult 能从 SQLite 读回完整正文
    expect(jobs2.pendingNotifications()[0]!.n.result.length).toBeLessThan(longBody.length);
    expect(jobs2.unreadResultIds(sessionId)).toEqual([notices[1]!.resultId]);

    const fullRes = await jobs2.callTool('AgentResult', { result_id: notices[1]!.resultId }, ctx, 'toolu_r2', sig);
    const text = (fullRes.content as Array<{ text: string }>)[0]!.text;
    expect(text).toContain(longBody);
    await jobs2.flushPersist();
    expect(jobs2.unreadResultIds(sessionId)).toEqual([]);
  });

  it('缓存命中 AgentResult 同步清除未读，与同一轮 flushPersist/drain/beginClosing 并发时已读状态必落盘', async () => {
    const sessionId = '33333333-3333-4333-8333-333333333333';
    const unreadCounts: number[] = [];
    const finished: DelegateNotification[] = [];
    const backend = fakeBackend(async () => ({
      sessionId: 'sess_sync',
      response: 'cached body',
      stopReason: 'end_turn',
      toolCalls: 0,
    }));
    const jobs = new DelegateJobs({
      sessionId,
      limiter: new WorkspaceLimiter(),
      git: async () => '',
      persistDebounceMs: 200,
      onFinish: (n) => finished.push(n),
      persist: {
        save: async (data) => {
          unreadCounts.push(data.unreadNotifications?.length ?? 0);
        },
        load: () => null,
      },
    });
    const ctx = makeCtx(tmpDir, backend);
    const sig = new AbortController().signal;

    // 1. 后台任务完成并缓存结果
    const launchRes = await jobs.callTool(
      'AgentStart',
      { type: 'general-purpose', description: 'sync-hit', prompt: 'run' },
      ctx,
      'toolu_sync_1',
      sig,
    );
    expect(launchRes.isError).toBeUndefined();
    await waitUntil(() => finished.length === 1);
    await jobs.flushPersist();

    // 2. ackNotification 标记未读
    jobs.ackNotification(finished[0]!);
    expect(jobs.unreadResultIds(sessionId)).toEqual([finished[0]!.resultId]);

    // 3. 调用 AgentResult 不等返回，同一轮同步调 flushPersist / drain / beginClosing
    const readP = jobs.callTool('AgentResult', { result_id: finished[0]!.resultId }, ctx, 'toolu_sync_2', sig);
    // 命中内存缓存时不挂起：同步即已清掉未读
    expect(jobs.unreadResultIds(sessionId)).toEqual([]);
    const flushP = jobs.flushPersist();
    const drainP = jobs.drain({ timeoutMs: 500 });
    jobs.beginClosing();

    const [readRes] = await Promise.all([readP, flushP, drainP]);
    expect(readRes.isError).toBeUndefined();
    expect(jobs.unreadResultIds(sessionId)).toEqual([]);
    // 4 次落盘：start(0) -> notify 含终态(0) -> ackNotification(1) -> toolResult(0)
    expect(unreadCounts).toEqual([0, 0, 1, 0]);
  });
});
