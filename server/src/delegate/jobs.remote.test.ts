import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DELEGATE_ROUTE_SUBTYPE, type DelegateNotification } from '@cosyee/shared';
import type { RunnerInit } from '../claude/runnerTypes.js';
import { appDelegateContext } from '../engine/host/appToolsDelegate.js';
import type { Json } from '../engine/shared/jsonLines.js';
import { type DelegateAgent, setRemoteAgentsProvider } from './agents.js';
import { BackendError, type BackendResult, type BackendRunOptions, type DelegateBackend } from './backend.js';
import type { GitRunner } from './context.js';
import { DelegateJobs } from './jobsFixture.js';
import type { DelegateCtx } from './jobTypes.js';
import { remoteLimiterKey, WorkspaceLimiter } from './limiter.js';
import { QuotaMemory } from './quota.js';
import type { DelegateIdRecord, PersistedJobs } from './record.js';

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

function makeRemoteAgent(name: string, machine = name): DelegateAgent {
  return {
    name,
    description: `在 ${machine}（macOS）上执行`,
    prompt: '',
    source: 'userSettings',
    omitClaudeMd: true,
    omitGitStatus: true,
    remote: { machine },
  };
}

function makeBackend(
  id: string,
  run: (o: BackendRunOptions) => Promise<BackendResult>,
  available = true,
): DelegateBackend {
  return {
    id,
    label: id === 'remote' ? '远端' : id,
    available: () => available,
    models: async () => ({ models: [], current: null, at: 0 }),
    run,
  };
}

function extractConvId(res: Json): string {
  const text: string = res?.content?.[0]?.text ?? '';
  const m = /conversation_id:\s*(dlg_[0-9a-f]+)/.exec(text);
  if (!m) throw new Error(`未找到 conversation_id: ${text}`);
  return m[1]!;
}

describe('DelegateJobs remote routing', () => {
  afterEach(() => {
    setRemoteAgentsProvider(null);
  });

  it('本地会话拒绝远端代理，不创建任务或改写记录', async () => {
    setRemoteAgentsProvider(() => [makeRemoteAgent('peer')]);
    const saveId = vi.fn(async () => {}), run = vi.fn();
    const jobs = new DelegateJobs({ limiter: new WorkspaceLimiter(), ids: { saveId, readId: async () => ({
      backend: 'claude', accountId: 'aaaa', sessionId: 'S', agent: 'general-purpose', cwd: '/work', createdAt: 1,
    }) } });
    const result = await jobs.callTool('delegate', { conversation_id: 'dlg_' + 'a'.repeat(24), agent: 'peer', prompt: '继续' }, {
      cwd: '/work', agents: { configDir: '', cwd: '', disabled: [] }, backend: makeBackend('claude', run),
    }, 'tool', new AbortController().signal);
    expect(result.content[0].text).toMatch(/本机.*远端.*新建委派/);
    expect(jobs.list()).toHaveLength(0);
    expect(saveId).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it.each([false, true])('交接不触发跨机 task.cancel，也不追加新一轮，提前取消=%s', async cancelled => {
    setRemoteAgentsProvider(() => [makeRemoteAgent('mac-mini')]);
    const calls: BackendRunOptions[] = [];
    let finish!: () => void;
    const remote = makeBackend('remote', async o => {
      calls.push(o);
      o.onSession?.('remote-sess', 'mac-mini');
      if (calls.length === 1) await new Promise<void>(resolve => { finish = resolve; });
      return { stopReason: 'end_turn', response: '已回复', sessionId: 'remote-sess', accountId: 'mac-mini', toolCalls: 0 };
    });
    const jobs = new DelegateJobs({ git: noGit, limiter: new WorkspaceLimiter() });
    const ctx: DelegateCtx = {
      cwd: '/work/a', agents: { configDir: '', cwd: '', disabled: [] },
      backend: remote, backendFor: id => id === 'remote' ? remote : null,
      route: () => ({ backend: remote, accountId: 'mac-mini', defaults: { model: null, effort: null } }),
    };
    await jobs.callTool('delegate', { description: '远端', prompt: '开始', agent: 'mac-mini' }, ctx, 'remote', new AbortController().signal);
    await waitUntil(() => calls.length === 1);
    jobs.beginWrapUp();
    await tick();
    expect(calls[0]!.signal.aborted).toBe(false);
    if (cancelled) jobs.endWrapUp();
    finish();
    await waitUntil(() => jobs.list()[0]?.state === 'done');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.prompt).not.toContain('尽快收尾');
    jobs.endWrapUp();
  });

  it.each([['vm', 'host'], ['host', 'vm']])('父会话 %s → %s：显式目录交给目标后端和账号换算', async (parent, target) => {
    const done: DelegateNotification[] = [];
    const jobs = new DelegateJobs({ sessionId: parent, git: noGit, limiter: new WorkspaceLimiter(),
      onEvents: () => {}, onFinish: n => done.push(n) });
    const source = makeBackend('agy', async () => { throw new Error('不应启动父后端'); });
    source.hostDirectory = vi.fn(() => { throw new Error('不应由父后端解析'); });
    const child = makeBackend('claude', async o => {
      expect(o.cwd).toBe(process.cwd());
      return { stopReason: 'end_turn', response: '完成', sessionId: 'child', accountId: target, toolCalls: 0 };
    });
    child.hostDirectory = vi.fn(() => process.cwd());
    const cwd = parent === 'vm' ? '/mnt/f/project' : 'F:/project';
    const result = await jobs.callTool('delegate', { agent: 'general-purpose', description: '读目录', prompt: '检查', cwd }, {
      cwd: process.cwd(), backend: source, backendFor: () => child, agents: { configDir: '', cwd: '', disabled: [] },
      route: () => ({ backend: child, accountId: target, defaults: { model: null, effort: null } }),
    }, 'tu_cwd', new AbortController().signal);
    expect(child.hostDirectory).toHaveBeenCalledWith(cwd, target);
    expect(source.hostDirectory).not.toHaveBeenCalled();
    extractConvId(result);
    await waitUntil(() => done.length === 1);
  });

  it('passes origin, emits DELEGATE_ROUTE_SUBTYPE with backend remote, and does not infer group as claude', async () => {
    setRemoteAgentsProvider(() => [makeRemoteAgent('mac-mini')]);

    const seenOpts: BackendRunOptions[] = [];
    const remoteBackend = makeBackend('remote', async (o) => {
      seenOpts.push(o);
      o.onSession?.('remote-sess-1', 'mac-mini');
      o.onModel?.({ model: 'claude-sonnet-4-5' });
      return { stopReason: 'end_turn', response: '来自远端的结果', sessionId: 'remote-sess-1', accountId: 'mac-mini', toolCalls: 0 };
    });
    const localBackend = makeBackend('claude', async () => {
      throw new Error('should not call local backend');
    });

    const savedIds = new Map<string, DelegateIdRecord>();
    const events: Json[] = [];
    const finished: DelegateNotification[] = [];

    const jobs = new DelegateJobs({
      sessionId: 'parent-sess-42',
      titleOf: (sid) => (sid === 'parent-sess-42' ? '修复登录问题' : ''),
      git: noGit,
      limiter: new WorkspaceLimiter(),
      onEvents: (evs) => events.push(...evs),
      onFinish: (n) => finished.push(n),
      ids: {
        saveId: async (id, rec) => {
          savedIds.set(id, rec);
        },
        readId: async (id) => savedIds.get(id) ?? null,
      },
    });

    const ctx: DelegateCtx = {
      cwd: '/work/a',
      backend: localBackend,
      backendFor: (id) => (id === 'remote' ? remoteBackend : id === 'claude' ? localBackend : null),
      agents: { configDir: '', cwd: '', disabled: [] },
      route: (agentName) =>
        agentName === 'mac-mini'
          ? { backend: remoteBackend, accountId: 'mac-mini', defaults: { model: null, effort: null } }
          : null,
    };

    const callRes = await jobs.callTool(
      'delegate',
      { description: '查日志', prompt: '看看 mac 上的日志', agent: 'mac-mini' },
      ctx,
      'tu_remote_1',
      new AbortController().signal,
    );
    const convId = extractConvId(callRes);
    await waitUntil(() => finished.length === 1);

    expect(seenOpts).toHaveLength(1);
    expect(seenOpts[0]!.routeAccountId).toBe('mac-mini');
    expect(seenOpts[0]!.origin).toEqual({ sessionId: 'parent-sess-42', title: '修复登录问题' });
    // 没给 cwd：不带 cwdExplicit，交给对端用协作工作空间
    expect(seenOpts[0]!.cwdExplicit).toBeUndefined();

    const rec = savedIds.get(convId);
    expect(rec?.backend).toBe('remote');
    expect(rec?.accountId).toBe('mac-mini');
    expect(rec?.group).toBeUndefined();

    const routeEvs = events.filter((e) => e?.subtype === DELEGATE_ROUTE_SUBTYPE);
    expect(routeEvs.length).toBeGreaterThanOrEqual(1);
    expect(routeEvs[0]).toMatchObject({
      type: 'system',
      subtype: DELEGATE_ROUTE_SUBTYPE,
      tool_use_id: 'tu_remote_1',
      backend: 'remote',
      account_id: 'mac-mini',
    });

    await jobs.callTool('delegate', {
      description: '检查目录', prompt: '检查', agent: 'mac-mini', cwd: ' ./tmp/../remote-only/ ',
    }, ctx, 'tu_remote_2', new AbortController().signal);
    await waitUntil(() => finished.length === 2);
    expect(seenOpts[1]).toMatchObject({ cwdExplicit: true, cwd: path.resolve('remote-only') });
  });

  it('remote steer 在本地也发 user 事件（原文，沿用原 toolUseId）', async () => {
    setRemoteAgentsProvider(() => [makeRemoteAgent('mac-mini')]);
    const prompts: string[] = [];
    const remoteBackend = makeBackend('remote', (o) => {
      prompts.push(o.prompt);
      o.onSession?.('remote-sess-1', 'mac-mini');
      if (prompts.length === 1) {
        return new Promise<BackendResult>((_, reject) => o.signal.addEventListener('abort', () => reject(new Error('已取消'))));
      }
      return Promise.resolve({ stopReason: 'end_turn', response: '好了', sessionId: 'remote-sess-1', accountId: 'mac-mini', toolCalls: 0 });
    });
    const localBackend = makeBackend('claude', async () => {
      throw new Error('should not call local backend');
    });
    const events: Json[] = [];
    const finished: DelegateNotification[] = [];
    const savedIds = new Map<string, DelegateIdRecord>();
    const jobs = new DelegateJobs({
      git: noGit,
      limiter: new WorkspaceLimiter(),
      onEvents: (evs) => events.push(...evs),
      onFinish: (n) => finished.push(n),
      ids: { saveId: async (id, rec) => void savedIds.set(id, rec), readId: async (id) => savedIds.get(id) ?? null },
    });
    const ctx: DelegateCtx = {
      cwd: '/work/a',
      backend: localBackend,
      backendFor: (id) => (id === 'remote' ? remoteBackend : id === 'claude' ? localBackend : null),
      agents: { configDir: '', cwd: '', disabled: [] },
      route: (agentName) =>
        agentName === 'mac-mini' ? { backend: remoteBackend, accountId: 'mac-mini', defaults: { model: null, effort: null } } : null,
    };
    const res = await jobs.callTool('delegate', { description: 'x', prompt: '开始', agent: 'mac-mini' }, ctx, 'tu_r', new AbortController().signal);
    const convId = extractConvId(res);
    await waitUntil(() => prompts.length === 1);
    expect(events.filter((e) => e.type === 'user')).toHaveLength(0);
    await jobs.callTool('delegate_send', { conversation_id: convId, message: '改成这样' }, ctx, 'tu_s', new AbortController().signal);
    await waitUntil(() => finished.length === 1);
    const users = events.filter((e) => e.type === 'user');
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({
      parent_tool_use_id: 'tu_r',
      steer: true,
      message: { role: 'user', content: [{ type: 'text', text: '改成这样' }] },
    });
  });

  it('skips quota recording, account switching, pre-resume account check, and fallbackRoute for remote', async () => {
    setRemoteAgentsProvider(() => [makeRemoteAgent('mac-mini')]);

    let callCount = 0;
    const remoteBackend = makeBackend('remote', async (o) => {
      callCount++;
      if (callCount === 1) {
        o.onSession?.('remote-sess-2', 'mac-mini');
        return { stopReason: 'end_turn', response: '第一轮完成', sessionId: 'remote-sess-2', accountId: 'mac-mini', toolCalls: 0 };
      }
      throw new BackendError('rate limit / quota exceeded on remote', 'remote-sess-2', 'mac-mini', { replyIsError: true });
    });
    const localBackend = makeBackend('claude', async () => {
      throw new Error('local fallback must not be called');
    });

    const quota = new QuotaMemory();
    const noteFailureSpy = vi.spyOn(quota, 'noteFailure');
    const noteSuccessSpy = vi.spyOn(quota, 'noteSuccess');
    const recordSpy = vi.spyOn(quota, 'record');
    const migrateSpy = vi.fn(async () => ({ ok: false as const, reason: 'should not migrate' }));
    const fallbackSpy = vi.fn(() => ({
      backend: localBackend,
      accountId: 'default',
      defaults: { model: null, effort: null },
    }));

    const finished: DelegateNotification[] = [];
    const jobs = new DelegateJobs({
      sessionId: 'parent-sess-2',
      git: noGit,
      limiter: new WorkspaceLimiter(),
      quota,
      migrate: migrateSpy,
      retryDelaysMs: [1, 1, 1],
      onFinish: (n) => finished.push(n),
    });

    const ctx: DelegateCtx = {
      cwd: '/work/a',
      backend: localBackend,
      backendFor: (id) => (id === 'remote' ? remoteBackend : id === 'claude' ? localBackend : null),
      agents: { configDir: '', cwd: '', disabled: [] },
      routeDeps: {
        backendFor: (id) => (id === 'remote' ? remoteBackend : id === 'claude' ? localBackend : null),
        accountsForGroup: () => ['other-acc'],
      },
      route: (agentName) =>
        agentName === 'mac-mini'
          ? { backend: remoteBackend, accountId: 'mac-mini', defaults: { model: null, effort: null } }
          : null,
      fallbackRoute: fallbackSpy,
    };

    const res1 = await jobs.callTool(
      'delegate',
      { description: '第一轮', prompt: 'hello', agent: 'mac-mini' },
      ctx,
      'tu_r1',
      new AbortController().signal,
    );
    const convId = extractConvId(res1);
    await waitUntil(() => finished.length === 1);
    expect(finished[0]!.status).toBe('done');
    expect(noteSuccessSpy).not.toHaveBeenCalled();

    // 续接：故意在 quota 中标 block 且 accountsForGroup 不含 mac-mini，验证不触发续接前换号与出错后换号/回退
    quota.record({ backend: 'remote', accountId: 'mac-mini', pool: 'default', resetsAt: Date.now() + 60_000, source: 'error' });
    recordSpy.mockClear();

    await jobs.callTool(
      'delegate_send',
      { conversation_id: convId, message: '第二轮触发报错' },
      ctx,
      'tu_r2',
      new AbortController().signal,
    );
    await waitUntil(() => finished.length === 2);

    expect(finished[1]!.status).toBe('error');
    expect(finished[1]!.error).toContain('rate limit / quota exceeded on remote');
    expect(callCount).toBe(2);
    expect(noteFailureSpy).not.toHaveBeenCalled();
    expect(recordSpy).not.toHaveBeenCalled();
    expect(migrateSpy).not.toHaveBeenCalled();
    expect(fallbackSpy).not.toHaveBeenCalled();
  });

  it('uses remote:<machine> concurrency key instead of local cwd', async () => {
    setRemoteAgentsProvider(() => [makeRemoteAgent('mac-mini')]);

    let releaseLocal!: () => void;
    let releaseRemote1!: () => void;
    let remote2Started = false;

    const localBackend = makeBackend('claude', async (o) => {
      o.onSession?.('local-1', 'default');
      await new Promise<void>((r) => {
        releaseLocal = r;
      });
      return { stopReason: 'end_turn', response: 'local done', sessionId: 'local-1', accountId: 'default', toolCalls: 0 };
    });

    let remoteRuns = 0;
    const remoteBackend = makeBackend('remote', async (o) => {
      const idx = ++remoteRuns;
      o.onSession?.(`remote-${idx}`, 'mac-mini');
      if (idx === 1) {
        await new Promise<void>((r) => {
          releaseRemote1 = r;
        });
      } else {
        remote2Started = true;
      }
      return { stopReason: 'end_turn', response: `remote-${idx} done`, sessionId: `remote-${idx}`, accountId: 'mac-mini', toolCalls: 0 };
    });

    const limiter = new WorkspaceLimiter(1);
    const finished: DelegateNotification[] = [];
    const jobs = new DelegateJobs({
      git: noGit,
      limiter,
      onFinish: (n) => finished.push(n),
    });

    const ctx: DelegateCtx = {
      cwd: '/work/shared',
      backend: localBackend,
      backendFor: (id) => (id === 'remote' ? remoteBackend : id === 'claude' ? localBackend : null),
      agents: { configDir: '', cwd: '', disabled: [] },
      route: (agentName) =>
        agentName === 'mac-mini'
          ? { backend: remoteBackend, accountId: 'mac-mini', defaults: { model: null, effort: null } }
          : { backend: localBackend, accountId: 'default', defaults: { model: null, effort: null } },
    };

    // 占满本地 cwd 的 1 个并发位
    await jobs.callTool('delegate', { description: '本地', prompt: 'local', agent: 'Explore' }, ctx, 'tu_loc', new AbortController().signal);
    await waitUntil(() => typeof releaseLocal === 'function');

    // 同 cwd 发起远端任务：使用 remote:mac-mini，不被本地 cwd 阻塞
    await jobs.callTool('delegate', { description: '远端1', prompt: 'r1', agent: 'mac-mini' }, ctx, 'tu_rm1', new AbortController().signal);
    await waitUntil(() => typeof releaseRemote1 === 'function');
    expect(limiter.activeCount(remoteLimiterKey('mac-mini'))).toBe(1);

    // 同机器第二个远端任务：在 remote:mac-mini 上排队
    await jobs.callTool('delegate', { description: '远端2', prompt: 'r2', agent: 'mac-mini' }, ctx, 'tu_rm2', new AbortController().signal);
    await tick(20);
    expect(remote2Started).toBe(false);
    expect(limiter.waitingCount(remoteLimiterKey('mac-mini'))).toBe(1);

    releaseRemote1();
    await waitUntil(() => remote2Started);
    releaseLocal();
    await waitUntil(() => finished.length === 3);
  });

  it('marks legacy remote job without mailbox record as interrupted on restart', async () => {
    const resolveResumeCtx = vi.fn(async () => {
      throw new Error('should not be called for legacy remote job');
    });
    const saved: PersistedJobs = {
      jobs: [
        {
          conversationId: 'dlg_aaaa1111bbbb2222cccc3333',
          toolUseId: 'tu_restart_remote',
          description: '远端长任务',
          agent: 'mac-mini',
          background: true,
          state: 'running',
          startedAt: 1000,
          prompt: 'run remote check',
          cwd: '/work/a',
        },
      ],
      pendingNotifications: [],
    };

    const jobs = new DelegateJobs({
      git: noGit,
      limiter: new WorkspaceLimiter(),
      resolveResumeCtx,
      getPendingRemoteTask: () => null,
      persist: {
        load: () => saved,
        save: async () => {},
      },
      ids: {
        saveId: async () => {},
        readId: async () => ({
          backend: 'remote',
          accountId: 'mac-mini',
          sessionId: 'b-sess-99',
          agent: 'mac-mini',
          cwd: '/work/a',
          createdAt: 1000,
        }),
      },
    });

    await waitUntil(() => jobs.list()[0]?.state === 'error');
    expect(resolveResumeCtx).not.toHaveBeenCalled();
    expect(jobs.list()[0]?.error).toContain('restarted');
  });

  it.each(['fail', 'sid', 'missing', 'existing', 'sidOnly', 'conflict', 'empty', 'unavailable', 'recordOnly'])('接回 %s：从名额到失败路线都使用信箱机器', async mode => {
    const limiter = new WorkspaceLimiter();
    const events: Json[] = [], calls: BackendRunOptions[] = [];
    const conversationId = 'dlg_' + 'a'.repeat(24);
    let active = 0;
    let beforeSession: string | undefined;
    const remote = makeBackend('remote', async o => {
      beforeSession = jobs['persistence'].getId(conversationId)?.accountId;
      active = limiter.activeCount(remoteLimiterKey('peer'));
      calls.push(o);
      if (mode === 'missing') throw new BackendError('未找到跨机任务记录', o.sessionId, o.accountId ?? o.routeAccountId);
      if (mode === 'conflict') o.onSession?.('S', 'old');
      if (mode === 'sid') o.onSession?.('S', 'peer');
      if (mode === 'sidOnly') o.onSession?.('S');
      throw new Error('remote failed');
    });
    const existing = mode === 'existing' || mode === 'conflict';
    const useAccount = vi.fn(() => null);
    const jobs = new DelegateJobs({
      limiter, useAccount, git: noGit, onEvents: es => events.push(...es),
      getPendingRemoteTask: () => ({ peer: mode === 'empty' || mode === 'recordOnly' ? '' : 'peer', sessionId: existing ? 'S' : null }),
      resolveResumeCtx: async () => ({ cwd: '/work', agents: { configDir: '', cwd: '', disabled: [] },
        backend: makeBackend('claude', vi.fn()), backendFor: () => mode === 'unavailable' ? { ...remote, available: () => false } : remote }),
      persist: { load: () => ({ jobs: [{ conversationId, toolUseId: 'tool', description: 'remote', agent: 'peer',
        background: true, state: 'running', startedAt: 1, prompt: 'run' }], pendingNotifications: [] }), save: async () => {} },
      ids: { saveId: async () => {}, readId: async () => ({ backend: 'remote', agent: 'peer', cwd: '/work', createdAt: 1,
        accountId: mode === 'empty' ? '' : mode === 'conflict' ? 'old' : 'peer', sessionId: existing ? 'S' : undefined }) },
    });
    await waitUntil(() => jobs.list()[0]?.state === 'error');
    const job = jobs['table'].all[0]!;
    await job.loopP;
    expect(limiter['slots'].size).toBe(0);
    expect(useAccount).not.toHaveBeenCalled();
    if (mode === 'empty' || mode === 'unavailable') {
      expect(job.error).toContain(mode === 'empty' ? '机器' : '不可用');
      expect(calls).toHaveLength(0);
      return;
    }
    expect(active).toBe(1);
    expect(beforeSession).toBe('peer');
    expect(calls).toHaveLength(1);
    expect.soft(calls[0]?.accountId ?? calls[0]?.routeAccountId).toBe('peer');
    expect.soft(events.filter(e => e.subtype === DELEGATE_ROUTE_SUBTYPE).map(e => e.account_id)).toEqual(['peer']);
    expect.soft(job.gen.binding?.accountId).toBe('peer');
    expect.soft(job.gen.activeAccountId).toBe('peer');
    expect.soft(job.runRoute?.accountId).toBe('peer');
    expect(jobs['persistence'].getId(conversationId)?.accountId).toBe('peer');
  });

  it('restores remote mailbox job on restart in attach mode and notifies main session when result arrives', async () => {
    const seenOpts: BackendRunOptions[] = [];
    let resolveAttach!: (r: BackendResult) => void;
    const remoteBackend = makeBackend('remote', (o) => {
      seenOpts.push(o);
      return new Promise<BackendResult>((r) => {
        resolveAttach = r;
      });
    });
    const localBackend = makeBackend('claude', async () => ({
      stopReason: 'end_turn',
      response: 'local',
      sessionId: 'local-1',
      toolCalls: 0,
    }));

    const saved: PersistedJobs = {
      jobs: [
        {
          conversationId: 'dlg_mailbox_resume_1',
          toolUseId: 'tu_mailbox_resume',
          description: '跨机长任务',
          agent: 'mac-mini',
          background: true,
          state: 'running',
          startedAt: 1000,
          prompt: 'run remote build',
          cwd: '/work/a',
        },
      ],
      pendingNotifications: [],
    };

    const finished: DelegateNotification[] = [];
    const jobs = new DelegateJobs({
      git: noGit,
      limiter: new WorkspaceLimiter(),
      onFinish: (n) => finished.push(n),
      getPendingRemoteTask: (convId) =>
        convId === 'dlg_mailbox_resume_1' ? { peer: 'mac-mini', sessionId: 'b-sess-42' } : null,
      resolveResumeCtx: async () => ({
        cwd: '/work/a',
        backend: localBackend,
        backendFor: (id) => (id === 'remote' ? remoteBackend : id === 'claude' ? localBackend : null),
        agents: { configDir: '', cwd: '', disabled: [] },
      }),
      persist: {
        load: () => saved,
        save: async () => {},
      },
      ids: {
        saveId: async () => {},
        readId: async () => ({
          backend: 'remote',
          accountId: 'mac-mini',
          sessionId: 'b-sess-42',
          agent: 'mac-mini',
          cwd: '/work/a',
          createdAt: 1000,
        }),
      },
    });

    await waitUntil(() => seenOpts.length === 1);
    expect(jobs.list()[0]?.state).toBe('running');
    expect(seenOpts[0]?.taskId).toBe('dlg_mailbox_resume_1');
    expect(seenOpts[0]?.attach).toBe(true);

    resolveAttach({
      stopReason: 'end_turn',
      response: '远端构建成功',
      sessionId: 'b-sess-42',
      accountId: 'mac-mini',
      toolCalls: 0,
    });

    await waitUntil(() => finished.length === 1);
    expect(finished[0]?.status).toBe('done');
    expect(finished[0]?.conversationId).toBe('dlg_mailbox_resume_1');
    expect(finished[0]?.result).toContain('远端构建成功');
  });
});

describe('主会话的远程委派路由', () => {
  afterEach(() => setRemoteAgentsProvider(null));

  it('远程机器走远程后端，不把远程当成本地默认后端', () => {
    setRemoteAgentsProvider(() => [makeRemoteAgent('mac-mini')]);
    const run = async () => ({ stopReason: 'end_turn', response: 'ok', sessionId: 's1', toolCalls: 0 });
    const remote = makeBackend('remote', run);
    const context = (local: boolean) => appDelegateContext({
      cwd: process.cwd(), delegateBackends: { claude: makeBackend('claude', run, local), remote },
    } as unknown as RunnerInit, { model: 'sonnet', effort: 'medium' });

    const none = context(false);
    expect(none.backend).not.toBe(remote);
    expect(none.backend!.available()).toBe(false);
    expect(none.defaults).toBeNull();
    expect(none.backendFor!('remote')).toBe(remote);
    expect(context(true).route!('mac-mini')).toEqual({
      backend: remote, accountId: 'mac-mini', defaults: { model: null, effort: null },
    });
  });
});
