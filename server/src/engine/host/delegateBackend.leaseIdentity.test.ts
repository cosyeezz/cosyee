import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DelegateBackendId, OrphanProcess } from '@cosyee/shared';
import { REQUIRED_CAPS } from '@cosyee/shared';
import { browserCallerInfo, browserCallerOf, clearBrowserCallers, sessionCallerOf } from '../../browser/caller.js';
import type { ProcessInfo } from '../../cli/process.js';
import type { GitRunner } from '../../delegate/context.js';
import { DelegateJobs } from '../../delegate/jobs.js';
import type { DelegateCtx } from '../../delegate/jobTypes.js';
import { WorkspaceLimiter } from '../../delegate/limiter.js';
import { delegateQuota } from '../../delegate/quota.js';
import type { RouteDeps } from '../../delegate/routes.js';
import { createAgyDriver } from '../adapters/agy/driver.js';
import { createCodexDriver } from '../adapters/codex/driver.js';
import { testSessionSpec } from '../testing/specFixture.js';
import type { Json } from '../adapters/codex/common/rpc.js';
import type { DriverAccount, DriverContext, DriverEvent, DriverProcess, DriverSession, DriverStart, EngineAdapter, EngineSession } from '../contract.js';
import { fakeAdapter } from '../runtime/fake-adapter.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { bindLocalDelegates } from './bindLocalDelegates.js';
import { acpEnvironment } from './localProcess.js';
import type { DelegateProcessInfo, GenericDelegateBackend } from './delegateBackend.js';

const cleanups: (() => Promise<void> | void)[] = [];
const noGit: GitRunner = async () => { throw new Error('no git'); };
const tick = (ms = 20) => new Promise(r => setTimeout(r, ms));

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  clearBrowserCallers();
  delegateQuota.reset();
});

async function waitUntil(check: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await tick(15);
  }
  throw new Error('waitUntil timeout');
}

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

interface FakeCodexWorker {
  pid: number;
  stops: number;
  starts: { threadId: string; config: Json; params: Json }[];
  turns: { threadId: string; turnId: string; interrupted: boolean }[];
  emitToolAndHold: (threadId: string, turnId: string) => void;
  completeTurn: (threadId: string, turnId: string, text?: string) => void;
  forceExit: () => void;
}

function createFakeCodexSpawn(opts: {
  basePid: number;
  holdTurns?: boolean;
  onTurnStart?: (worker: FakeCodexWorker, threadId: string, turnId: string) => void;
}) {
  const workers: FakeCodexWorker[] = [];
  const spawn: DriverContext['spawn'] = (_command, _args, spawnOpts) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const child = Object.assign(new PassThrough(), { stdin, stdout }) as unknown as DriverProcess['child'];
    let exit!: () => void;
    const exited: DriverProcess['exited'] = new Promise(resolve => {
      exit = () => resolve({ code: 0, signal: null });
    });
    const send = (msg: Json) => stdout.write(JSON.stringify(msg) + '\n');
    const reply = (msg: Json, result: Json = {}) => send({ id: msg.id, result });
    const pid = opts.basePid + workers.length;
    let threadSeq = 0;
    let turnSeq = 0;
    const state: FakeCodexWorker = {
      pid,
      stops: 0,
      starts: [],
      turns: [],
      emitToolAndHold(threadId, turnId) {
        send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
        // 工具消息要等后续事件才交给委派；先完成一个工具，任务才有首次工具时间，残留检测才真正执行。
        const item = { id: 'cmd-' + turnId, type: 'commandExecution', command: 'echo ok' };
        send({ method: 'item/started', params: { threadId, turnId, item: { ...item, status: 'inProgress' } } });
        send({ method: 'item/completed', params: { threadId, turnId, item: { ...item, status: 'completed', exitCode: 0, aggregatedOutput: 'ok' } } });
      },
      completeTurn(threadId, turnId, text = 'ok') {
        send({
          method: 'item/completed',
          params: {
            threadId,
            turnId,
            item: { id: 'msg-' + turnId, type: 'agentMessage', text },
          },
        });
        send({
          method: 'turn/completed',
          params: { threadId, turn: { id: turnId, status: 'completed', items: [] } },
        });
      },
      forceExit: () => exit(),
    };
    workers.push(state);
    let buf = '';
    stdin.on('data', chunk => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const raw of lines) {
        if (!raw.trim()) continue;
        const msg = JSON.parse(raw) as Json;
        if (msg.id == null) continue;
        if (msg.method === 'initialize') {
          reply(msg, { userAgent: 'test/0.175.0' });
        } else if (msg.method === 'model/list') {
          reply(msg, {
            data: [{ id: 'gpt-5', model: 'gpt-5', displayName: 'GPT-5', isDefault: true, supportedReasoningEfforts: [] }],
            nextCursor: null,
          });
        } else if (msg.method === 'config/read') {
          reply(msg, { config: {} });
        } else if (msg.method === 'hooks/list') {
          reply(msg, { data: [] });
        } else if (msg.method === 'thread/start') {
          const threadId = `thr-${pid}-${++threadSeq}`;
          state.starts.push({ threadId, config: msg.params?.config ?? {}, params: msg.params ?? {} });
          reply(msg, { thread: { id: threadId }, model: msg.params?.model ?? 'gpt-5' });
        } else if (msg.method === 'thread/resume') {
          const threadId = msg.params?.threadId as string;
          state.starts.push({ threadId, config: msg.params?.config ?? {}, params: msg.params ?? {} });
          reply(msg, { thread: { id: threadId, turns: [] }, model: msg.params?.model ?? 'gpt-5' });
        } else if (msg.method === 'thread/unsubscribe') {
          reply(msg, {});
        } else if (msg.method === 'turn/start') {
          const threadId = msg.params?.threadId as string;
          const turnId = `turn-${pid}-${++turnSeq}`;
          const rec = { threadId, turnId, interrupted: false };
          state.turns.push(rec);
          reply(msg, { turn: { id: turnId } });
          if (opts.onTurnStart) {
            queueMicrotask(() => opts.onTurnStart!(state, threadId, turnId));
          } else if (opts.holdTurns) {
            queueMicrotask(() => state.emitToolAndHold(threadId, turnId));
          } else {
            queueMicrotask(() => {
              state.emitToolAndHold(threadId, turnId);
              state.completeTurn(threadId, turnId);
            });
          }
        } else if (msg.method === 'turn/interrupt') {
          const rec = state.turns.find(t => t.threadId === msg.params?.threadId && t.turnId === msg.params?.turnId);
          if (rec) rec.interrupted = true;
          reply(msg, {});
          send({
            method: 'turn/completed',
            params: { threadId: msg.params?.threadId, turn: { id: msg.params?.turnId, status: 'interrupted', items: [] } },
          });
        } else {
          reply(msg, {});
        }
      }
    });
    return {
      child,
      pid,
      signal: spawnOpts?.signal,
      exited,
      async stop() {
        state.stops++;
        exit();
        await exited;
      },
    } as DriverProcess;
  };
  return { workers, spawn };
}

function createFakeAgySpawn(opts: { basePid: number; onSpawn?: (env: Record<string, string | undefined>) => void }) {
  const envs: Record<string, string | undefined>[] = [];
  const spawn: DriverContext['spawn'] = (_command, _args, spawnOpts) => {
    const env = (spawnOpts?.env ?? {}) as Record<string, string | undefined>;
    envs.push({ ...env });
    opts.onSpawn?.(env);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new PassThrough(), { stdin, stdout, stderr }) as unknown as DriverProcess['child'];
    let exit!: () => void;
    const exited: DriverProcess['exited'] = new Promise(resolve => {
      exit = () => resolve({ code: 0, signal: null });
    });
    const send = (msg: Json) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
    const pid = opts.basePid + envs.length - 1;
    let sessionId = randomUUID();
    let buf = '';
    stdin.on('data', chunk => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const raw of lines) {
        if (!raw.trim()) continue;
        const msg = JSON.parse(raw) as Json;
        if (msg.id == null) continue;
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: {} });
        } else if (msg.method === 'session/new' || msg.method === 'session/load') {
          sessionId = msg.params?.sessionId ?? randomUUID();
          send({ id: msg.id, result: { sessionId, models: { currentModelId: 'gemini-4-hydrogen-low' } } });
        } else if (msg.method === 'session/prompt') {
          send({
            method: 'session/update',
            params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'agy-ok' } } },
          });
          send({ id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } } });
        } else {
          send({ id: msg.id, result: {} });
        }
      }
    });
    return {
      child,
      pid,
      signal: spawnOpts?.signal,
      exited,
      async stop() {
        exit();
        await exited;
      },
    } as DriverProcess;
  };
  return { envs, spawn };
}

function makeAdapter(
  type: DelegateBackendId,
  accountHome: string,
  cwd: string,
  factory: (ctx: DriverContext) => ReturnType<typeof createCodexDriver>,
): EngineAdapter {
  const account = {
    ref: { type, accountId: 'a', machine: 'local' },
    label: '测试账号',
    state: 'ready' as const,
    isDefault: true,
  };
  return {
    type,
    label: type,
    icon: '',
    history: 'runtime',
    capabilities: REQUIRED_CAPS.map(id => ({ id, version: 1 })),
    async accounts() { return [account]; },
    async defaultAccount() { return 'a'; },
    async site() { return { home: accountHome, env: {}, mounts: [] }; },
    async guestInstall() { throw new Error('unused'); },
    async migrate({ native }) { return native; },
    async createDriver(ctx) {
      return factory({
        ...ctx,
        workDir: cwd,
        cli: { command: 'fake-' + type, version: '0.175.0' },
      });
    },
  };
}

function makeJobs(opts: {
  sessionId: string;
  type: DelegateBackendId;
  backend: GenericDelegateBackend;
  listProcesses: () => Promise<ProcessInfo[]>;
  onOrphans?: (info: OrphanProcess, agent: string) => void;
  onFinish?: (n: unknown) => void;
  orphanCheckDelayMs?: number;
}) {
  const routeDeps: RouteDeps = {
    backendFor: (id) => (id === opts.type ? opts.backend : null),
    accountsForGroup: () => ['a'],
    defaultAccountForGroup: () => 'a',
  };
  const jobs = new DelegateJobs({
    sessionId: opts.sessionId,
    limiter: new WorkspaceLimiter(),
    git: noGit,
    routeDeps,
    orphanCheckDelayMs: opts.orphanCheckDelayMs ?? 60,
    listProcesses: opts.listProcesses,
    onFinish: (n) => { opts.onFinish?.(n); },
    onOrphans: (info, agent) => { opts.onOrphans?.(info, agent); },
  });
  cleanups.push(() => jobs.forget());
  return { jobs, routeDeps };
}

function makeCtx(cwd: string, type: DelegateBackendId, backend: GenericDelegateBackend, routeDeps: RouteDeps): DelegateCtx {
  return {
    cwd,
    agents: { configDir: '', cwd: '', disabled: [] },
    backend,
    backendFor: routeDeps.backendFor,
    routeDeps,
    defaults: { model: null, effort: null },
    route: () => ({
      backend,
      accountId: 'a',
      group: type,
      route: { backend: type, group: type, model: null, effort: null },
      defaults: { model: null, effort: null },
    }),
  };
}

describe('委派租约复核与父会话/任务身份透传', () => {
  it('真实 CodexPool：A 强停后 B 复用同 worker，延迟孤儿检测不报 B、旧 A 不强停 B、B 实时归属与注入身份均正确', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'cosyee-lease-codex-'));
    cleanups.push(() => rm(tmp, { recursive: true, force: true }));
    const cwd = path.join(tmp, 'work');
    const home = path.join(tmp, 'home');
    await mkdir(cwd, { recursive: true });
    await mkdir(home, { recursive: true });

    const turnStartedA = deferred<{ threadId: string; turnId: string }>();
    const turnStartedB = deferred<{ threadId: string; turnId: string }>();
    let turnCount = 0;
    const fake = createFakeCodexSpawn({
      basePid: 51001,
      onTurnStart(worker, threadId, turnId) {
        const idx = ++turnCount;
        worker.emitToolAndHold(threadId, turnId);
        if (idx === 1) turnStartedA.resolve({ threadId, turnId });
        else turnStartedB.resolve({ threadId, turnId });
      },
    });

    const adapter = makeAdapter('codex', home, cwd, (ctx) => createCodexDriver({ ...ctx, spawn: fake.spawn }));
    const registry = createHostTestRegistry([adapter]);
    const table = { codex: undefined } as unknown as Record<DelegateBackendId, GenericDelegateBackend>;
    const stopWatch = await bindLocalDelegates(registry, table);
    cleanups.push(async () => { stopWatch(); await registry.dispose(); });
    const backend = table.codex!;

    const beforeGate = deferred<void>();
    const beforeEntered = deferred<void>();
    const bOrphanPid = 99002;
    let bStarted = false;
    let listCallsA = 0;
    const activeWorkerPid = () => fake.workers.find(w => w.starts.length > 0)?.pid ?? 51002;
    const orphansA: OrphanProcess[] = [];
    const finishedA: unknown[] = [];
    const finishedB: unknown[] = [];
    const origRun = backend.run.bind(backend);
    const runHistory: { sessionId: string; pids: number[]; convId?: string }[] = [];
    backend.run = async (o) => {
      const rec = { sessionId: '', pids: [] as number[], convId: o.taskId };
      runHistory.push(rec);
      return origRun({
        ...o,
        onSession: (sid, aid) => { rec.sessionId = sid; o.onSession?.(sid, aid); },
        onPid: (pid) => { rec.pids.push(pid); o.onPid?.(pid); },
      });
    };

    const { jobs: jobsA, routeDeps } = makeJobs({
      sessionId: 'parent-main',
      type: 'codex',
      backend,
      orphanCheckDelayMs: 60,
      listProcesses: async () => {
        listCallsA++;
        if (listCallsA === 1) {
          beforeEntered.resolve();
          await beforeGate.promise;
        }
        const now = Date.now();
        const rows: ProcessInfo[] = [{ pid: activeWorkerPid(), ppid: 1, cmd: 'fake-codex', startedAt: now - 10_000 }];
        if (bStarted) {
          // B 复用同一 worker 后拉起并脱离进程树的子进程
          rows.push({
            pid: bOrphanPid,
            ppid: listCallsA === 1 ? activeWorkerPid() : 1,
            cmd: 'node worker-b.mjs',
            startedAt: now,
          });
        }
        return rows;
      },
      onOrphans: (info) => { orphansA.push(info); },
      onFinish: (n) => { finishedA.push(n); },
    });

    const { jobs: jobsB } = makeJobs({
      sessionId: 'parent-main',
      type: 'codex',
      backend,
      orphanCheckDelayMs: 60,
      listProcesses: async () => [],
      onFinish: (n) => { finishedB.push(n); },
    });

    const ctx = makeCtx(cwd, 'codex', backend, routeDeps);
    const resA = await jobsA.callTool(
      'AgentStart',
      { type: 'implement', description: '任务A', prompt: 'run A' },
      ctx,
      'tu-call-A',
      new AbortController().signal,
    );
    expect(resA.isError).toBeFalsy();
    await Promise.race([turnStartedA.promise, tick(4000).then(() => { throw new Error('turnStartedA timeout, workers=' + fake.workers.length + ' starts=' + (fake.workers[0]?.starts.length ?? 0) + ' finishedA=' + JSON.stringify(finishedA)); })]);
    await waitUntil(() => !!runHistory[0]?.sessionId && runHistory[0].pids.length > 0);
    const delegateWorker = fake.workers.find(w => w.starts.length > 0)!;
    expect(delegateWorker).toBeTruthy();
    const leaseA = backend.processFor(runHistory[0]!.sessionId);
    expect(leaseA).toMatchObject({ pid: delegateWorker.pid, activeSessions: 1, exclusive: true });
    const convA = runHistory[0]!.convId!;
    const receiptA = JSON.parse(resA.content[0].text);
    expect(receiptA).toMatchObject({ status: 'accepted', task_id: convA, session_id: expect.stringMatching(/^dlg_/) });

    // 核对 A 的线程注入身份与 jobs.ts 登记一致
    const startA = delegateWorker.starts[0]!;
    expect(startA.config['shell_environment_policy.set.COSYEE_SESSION_ID']).toBe('parent-main');
    expect(startA.config['shell_environment_policy.set.COSYEE_TASK_ID']).toBe(convA);
    expect(startA.config['shell_environment_policy.set.COSYEE_BROWSER_CALLER']).toBe(browserCallerOf(convA));
    expect(browserCallerInfo(browserCallerOf(convA))).toMatchObject({
      caller: browserCallerOf(convA),
      kind: 'delegate',
      conversationId: receiptA.session_id,
      parentCaller: sessionCallerOf('parent-main'),
    });

    // 强停 A（先采样再 abort），暂停在 before 快照
    expect(jobsA.stopByToolUse('tu-call-A', convA)).toBe(true);
    await Promise.race([beforeEntered.promise, tick(4000).then(() => { throw new Error('beforeEntered timeout'); })]);
    await waitUntil(() => finishedA.length > 0);
    await waitUntil(() => browserCallerInfo(browserCallerOf(convA)) === null);
    // A 结束并归还后，Codex 不得再回放旧独占快照
    expect(backend.processFor(runHistory[0]!.sessionId)).toBeNull();

    // 启动 B，复用同一常驻 worker #1
    const resB = await jobsB.callTool(
      'AgentStart',
      { type: 'implement', description: '任务B', prompt: 'run B' },
      ctx,
      'tu-call-B',
      new AbortController().signal,
    );
    expect(resB.isError).toBeFalsy();
    const bTurn = await Promise.race([turnStartedB.promise, tick(4000).then(() => { throw new Error('turnStartedB timeout, workers=' + fake.workers.length + ' starts=' + (fake.workers[0]?.starts.length ?? 0) + ' finishedB=' + JSON.stringify(finishedB)); })]);
    await waitUntil(() => !!runHistory[1]?.sessionId && runHistory[1].pids.length > 0);
    expect(fake.workers.filter(w => w.starts.length > 0)).toHaveLength(1);
    expect(delegateWorker.stops).toBe(0);
    expect(runHistory[1]!.pids).toEqual([delegateWorker.pid]);

    const convB = runHistory[1]!.convId!;
    const receiptB = JSON.parse(resB.content[0].text);
    expect(receiptB).toMatchObject({ status: 'accepted', task_id: convB, session_id: expect.stringMatching(/^dlg_/) });
    const leaseB = backend.processFor(runHistory[1]!.sessionId);
    expect(leaseB).toMatchObject({ pid: delegateWorker.pid, activeSessions: 1, exclusive: true });
    expect(leaseA?.sole?.()).toBe(false);
    expect(leaseB?.sole?.()).toBe(true);

    const startB = delegateWorker.starts[1]!;
    expect(startB.config['shell_environment_policy.set.COSYEE_SESSION_ID']).toBe('parent-main');
    expect(startB.config['shell_environment_policy.set.COSYEE_TASK_ID']).toBe(convB);
    expect(startB.config['shell_environment_policy.set.COSYEE_BROWSER_CALLER']).toBe(browserCallerOf(convB));
    expect(browserCallerInfo(browserCallerOf(convB))).toMatchObject({
      caller: browserCallerOf(convB),
      kind: 'delegate',
      conversationId: receiptB.session_id,
      parentCaller: sessionCallerOf('parent-main'),
    });

    // B 拉起模拟子进程后，放行 A 的 before 快照并等待 A 的延迟检测完成
    bStarted = true;
    beforeGate.resolve();
    await tick(180);

    // 关键断言：旧 A 不得误报 B 的子进程，也不得强停 B
    expect(orphansA).toHaveLength(0);
    expect(delegateWorker.stops).toBe(0);

    // B 正常完成并释放 browserCaller
    delegateWorker.completeTurn(bTurn.threadId, bTurn.turnId, 'done-B');
    await waitUntil(() => finishedB.length > 0);
    expect(browserCallerInfo(browserCallerOf(convB))).toBeNull();
  }, 20_000);

  it('Codex 同 PID 但在 after 快照前换了租约时，onOrphans 不误报', async () => {
    const base = fakeAdapter('local', true);
    let leaseId = 'lease-old';
    const turnStarted = deferred<void>();
    const adapter: EngineAdapter = {
      ...base.adapter,
      type: 'codex',
      async accounts() {
        return (await base.adapter.accounts()).map(a => ({ ...a, ref: { ...a.ref, type: 'codex' } }));
      },
      async createDriver(ctx) {
        const driver = await base.adapter.createDriver(ctx);
        return {
          ...driver,
          async start(spec: DriverStart, emit: (e: DriverEvent) => void) {
            const session = await driver.start(spec, emit);
            const wrapped: DriverSession = {
              ...session,
              async prompt(turn) {
                emit({
                  kind: 'turn.start',
                  data: {
                    turnId: turn.turnId,
                    messageIds: turn.messages.map(m => m.messageId),
                    startedBy: 'message',
                    startedAt: Date.now(),
                    anchor: turn.turnId,
                  },
                });
                emit({
                  kind: 'message',
                  data: {
                    type: 'assistant',
                    message: {
                      role: 'assistant',
                      content: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'sleep' } }],
                    },
                  },
                });
                turnStarted.resolve();
              },
            };
            return wrapped;
          },
        };
      },
    };
    const registry = createHostTestRegistry([adapter]);
    const table = { codex: undefined } as unknown as Record<DelegateBackendId, GenericDelegateBackend>;
    const stopWatch = await bindLocalDelegates(registry, table, {
      processInfo: () => {
        const taken = leaseId;
        return { pid: 52001, activeSessions: 1, exclusive: true, sole: () => leaseId === taken };
      },
    });
    cleanups.push(async () => { stopWatch(); await registry.dispose(); });
    const backend = table.codex!;

    const orphans: OrphanProcess[] = [];
    let calls = 0;
    const { jobs, routeDeps } = makeJobs({
      sessionId: 'parent-switch',
      type: 'codex',
      backend,
      orphanCheckDelayMs: 50,
      listProcesses: async () => {
        calls++;
        const now = Date.now();
        if (calls === 2) leaseId = 'lease-new';
        return [
          { pid: 52001, ppid: 1, cmd: 'fake-codex', startedAt: now - 10_000 },
          { pid: 99003, ppid: calls === 1 ? 52001 : 1, cmd: 'node sub.mjs', startedAt: now },
        ];
      },
      onOrphans: (info) => { orphans.push(info); },
    });

    const ctx = makeCtx(base.cwd, 'codex', backend, routeDeps);
    const res = await jobs.callTool(
      'AgentStart',
      { type: 'implement', description: '切换租约', prompt: 'run' },
      ctx,
      'tu-switch',
      new AbortController().signal,
    );
    await turnStarted.promise;
    await tick(30);
    const receipt = JSON.parse(res.content[0].text);
    expect(receipt).toMatchObject({ status: 'accepted', task_id: expect.any(String) });
    expect(jobs.stopByToolUse('tu-switch', receipt.task_id)).toBe(true);
    await tick(180);
    expect(orphans).toHaveLength(0);
  }, 15_000);

  it.each(['codex', 'agy'] as const)('分支续接：%s 同一会话按 A、B、A 重设身份，Codex 复用同一 worker', async type => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'cosyee-branch-'));
    cleanups.push(async () => {
      expect(path.dirname(tmp)).toBe(path.normalize(os.tmpdir()));
      expect(path.basename(tmp)).toMatch(/^cosyee-/);
      await rm(tmp, { recursive: true, force: true });
    });
    const fake = createFakeCodexSpawn({ basePid: 58001 });
    const agy = createFakeAgySpawn({ basePid: 59001 });
    const adapter = makeAdapter(type, tmp, tmp, ctx => type === 'codex'
      ? createCodexDriver({ ...ctx, spawn: fake.spawn }) : createAgyDriver({ ...ctx, spawn: agy.spawn }));
    const registry = createHostTestRegistry([adapter]);
    const table = { agy: undefined } as unknown as Record<DelegateBackendId, GenericDelegateBackend>;
    const stopWatch = await bindLocalDelegates(registry, table);
    cleanups.push(async () => { stopWatch(); await registry.dispose(); });
    const taskId = 'dlg_branch';
    const parents = ['A', 'B', 'A'];
    let sessionId: string | undefined;
    for (const parentSessionId of parents) {
      const run = await table[type].run({ cwd: tmp, prompt: '继续', sessionId, accountId: 'a', parentSessionId, taskId,
        signal: new AbortController().signal });
      sessionId ??= run.sessionId;
      expect(run.sessionId).toBe(sessionId);
      expect(registry.store.get(sessionId!)?.parent).toEqual({ sessionId: 'A', taskId });
    }
    if (type === 'agy') {
      const envs = agy.envs.filter(e => e.COSYEE_TASK_ID);
      expect(envs).toHaveLength(parents.length);
      for (const [i, env] of envs.entries()) {
        const { stdout } = await promisify(execFile)(process.execPath,
          ['-e', 'console.log(JSON.stringify([process.env.COSYEE_SESSION_ID,process.env.COSYEE_TASK_ID,process.env.COSYEE_BROWSER_CALLER]))'],
          { cwd: tmp, env: acpEnvironment(process.env, env) });
        expect(JSON.parse(stdout)).toEqual([parents[i], taskId, browserCallerOf(taskId)]);
      }
      return;
    }
    const workers = fake.workers.filter(w => w.starts.length);
    expect(workers).toHaveLength(1);
    const starts = workers[0]!.starts;
    expect(new Set(starts.map(s => s.threadId)).size).toBe(1);
    expect(starts.map(s => s.config)).toMatchObject(parents.map(id => ({
      'shell_environment_policy.set.COSYEE_SESSION_ID': id,
      'shell_environment_policy.set.COSYEE_TASK_ID': taskId,
      'shell_environment_policy.set.COSYEE_BROWSER_CALLER': browserCallerOf(taskId),
    })));
  });

  it('委派会话不存在时不重试认领，也不启动子进程', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'cosyee-lease-adopt-'));
    cleanups.push(() => rm(tmp, { recursive: true, force: true }));
    const cwd = path.join(tmp, 'work');
    const home = path.join(tmp, 'home');
    await mkdir(cwd, { recursive: true });
    await mkdir(home, { recursive: true });
    const fake = createFakeCodexSpawn({ basePid: 57001 });
    const adapter = makeAdapter('codex', home, cwd, (ctx) => createCodexDriver({ ...ctx, spawn: fake.spawn }));
    const adopt = vi.fn(async () => null);
    adapter.adopt = adopt;
    const registry = createHostTestRegistry([adapter]);
    const table = { codex: undefined } as unknown as Record<DelegateBackendId, GenericDelegateBackend>;
    const stopWatch = await bindLocalDelegates(registry, table);
    cleanups.push(async () => { stopWatch(); await registry.dispose(); });
    await expect(table.codex!.run({
      cwd, prompt: '继续', sessionId: 'old-thread', accountId: 'a', parentSessionId: 'parent-old', taskId: 'dlg_old',
      signal: new AbortController().signal,
    })).rejects.toThrow();
    expect(adopt.mock.calls.length).toBeLessThanOrEqual(1);
    expect(fake.workers.flatMap(w => w.starts)).toHaveLength(0);
  }, 15_000);

  it('真实 CodexPool：A 强停后 worker 没再租出时，仍上报 A 自己的残留', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'cosyee-lease-sole-'));
    cleanups.push(() => rm(tmp, { recursive: true, force: true }));
    const cwd = path.join(tmp, 'work');
    const home = path.join(tmp, 'home');
    await mkdir(cwd, { recursive: true });
    await mkdir(home, { recursive: true });
    const fake = createFakeCodexSpawn({ basePid: 56001, holdTurns: true });
    const adapter = makeAdapter('codex', home, cwd, (ctx) => createCodexDriver({ ...ctx, spawn: fake.spawn }));
    const registry = createHostTestRegistry([adapter]);
    const table = { codex: undefined } as unknown as Record<DelegateBackendId, GenericDelegateBackend>;
    const stopWatch = await bindLocalDelegates(registry, table);
    cleanups.push(async () => { stopWatch(); await registry.dispose(); });
    const backend = table.codex!;
    const orphans: OrphanProcess[] = [];
    let calls = 0;
    const { jobs, routeDeps } = makeJobs({
      sessionId: 'parent-sole',
      type: 'codex',
      backend,
      listProcesses: async () => {
        const pid = fake.workers.find(w => w.starts.length > 0)!.pid;
        const now = Date.now();
        return [
          { pid, ppid: 1, cmd: 'fake-codex', startedAt: now - 10_000 },
          { pid: 99004, ppid: calls++ ? 1 : pid, cmd: 'node left.mjs', startedAt: now },
        ];
      },
      onOrphans: (info) => { orphans.push(info); },
    });
    const res = await jobs.callTool(
      'AgentStart',
      { type: 'implement', description: '残留', prompt: 'run' },
      makeCtx(cwd, 'codex', backend, routeDeps),
      'tu-sole',
      new AbortController().signal,
    );
    await waitUntil(() => fake.workers.some(w => w.turns.length > 0));
    await tick(50);
    const receipt = JSON.parse(res.content[0].text);
    expect(receipt).toMatchObject({ status: 'accepted', task_id: expect.any(String) });
    expect(jobs.stopByToolUse('tu-sole', receipt.task_id)).toBe(true);
    await waitUntil(() => orphans.length > 0);
    expect(orphans).toHaveLength(1);
    expect(orphans[0]!.procs.map(p => p.pid)).toEqual([99004]);
  }, 15_000);

  it('Agy 委派实际注入的环境变量与 DelegateJobs 登记/释放一致，且 processFor 不含 browserCaller', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'cosyee-lease-agy-'));
    cleanups.push(() => rm(tmp, { recursive: true, force: true }));
    const cwd = path.join(tmp, 'work');
    const home = path.join(tmp, 'home');
    await mkdir(cwd, { recursive: true });
    await mkdir(home, { recursive: true });
    const fake = createFakeAgySpawn({ basePid: 53001 });
    const adapter = makeAdapter('agy', home, cwd, (ctx) => createAgyDriver({ ...ctx, spawn: fake.spawn }));
    const registry = createHostTestRegistry([adapter]);
    const table = { agy: undefined } as unknown as Record<DelegateBackendId, GenericDelegateBackend>;
    const stopWatch = await bindLocalDelegates(registry, table);
    cleanups.push(async () => { stopWatch(); await registry.dispose(); });
    const backend = table.agy!;

    let seenSid = '';
    let seenConv = '';
    let callerDuringRun: ReturnType<typeof browserCallerInfo> = null;
    let procDuringRun: DelegateProcessInfo | null = null;
    const origRun = backend.run.bind(backend);
    backend.run = async (o) => {
      seenConv = o.taskId ?? '';
      return origRun({
        ...o,
        onSession: (sid, aid) => {
          seenSid = sid;
          o.onSession?.(sid, aid);
        },
        onPid: (pid) => {
          o.onPid?.(pid);
          if (seenConv) callerDuringRun = browserCallerInfo(browserCallerOf(seenConv));
          if (seenSid) procDuringRun = backend.processFor(seenSid);
        },
      });
    };

    const finished: unknown[] = [];
    const { jobs, routeDeps } = makeJobs({
      sessionId: 'parent-agy',
      type: 'agy',
      backend,
      listProcesses: async () => [],
      onFinish: (n) => { finished.push(n); },
    });

    const ctx = makeCtx(cwd, 'agy', backend, routeDeps);
    const res = await jobs.callTool(
      'AgentStart',
      { type: 'implement', description: 'Agy身份', prompt: 'hello' },
      ctx,
      'tu-agy',
      new AbortController().signal,
    );
    expect(res.isError).toBeFalsy();
    await waitUntil(() => finished.length > 0);
    const sessionEnvs = fake.envs.filter(e => e.COSYEE_SESSION_ID !== undefined);
    expect(sessionEnvs).toHaveLength(1);
    const env = sessionEnvs[0]!;
    // 首个进程可能只用来查模型，按带身份的那次启动核对进程号
    const agyPid = 53001 + fake.envs.indexOf(env);
    expect(env.COSYEE_SESSION_ID).toBe('parent-agy');
    const receipt = JSON.parse(res.content[0].text);
    expect(receipt).toMatchObject({ status: 'accepted', task_id: seenConv, session_id: expect.stringMatching(/^dlg_/) });
    expect(env.COSYEE_TASK_ID).toBe(seenConv);
    expect(env.COSYEE_BROWSER_CALLER).toBe(browserCallerOf(seenConv));
    expect(callerDuringRun).toMatchObject({
      caller: browserCallerOf(seenConv),
      kind: 'delegate',
      conversationId: receipt.session_id,
      parentCaller: sessionCallerOf('parent-agy'),
    });
    expect(procDuringRun).toMatchObject({ pid: agyPid, activeSessions: 1, exclusive: true });
    expect('browserCaller' in (procDuringRun ?? {})).toBe(false);
    expect(browserCallerInfo(browserCallerOf(seenConv))).toBeNull();
  }, 15_000);

  it('主会话（kind=chat）在 Codex 与 Agy 下保持原 spec.sessionId、sessionCallerOf 且不设 COSYEE_TASK_ID', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'cosyee-lease-chat-'));
    cleanups.push(() => rm(tmp, { recursive: true, force: true }));
    const cwd = path.join(tmp, 'work');
    const home = path.join(tmp, 'home');
    await mkdir(cwd, { recursive: true });
    await mkdir(home, { recursive: true });
    const fakeCodex = createFakeCodexSpawn({ basePid: 54001 });
    const fakeAgy = createFakeAgySpawn({ basePid: 55001 });
    const account: DriverAccount = { accountId: 'a', home, env: {} };
    const resources = { revision: '1', skills: [], mcp: [], tools: {}, cosyeeTools: [] };
    const baseCtx: DriverContext = {
      workDir: cwd,
      machine: 'local',
      platform: process.platform,
      cli: { command: 'fake', version: '0.175.0' },
      log() {},
      host: { async call() { return []; }, async api() { throw new Error('unused'); }, async callTool() { throw new Error('unused'); } },
      async fetch() { throw new Error('unused'); },
      spawn: fakeCodex.spawn,
    };

    const codexDriver = createCodexDriver(baseCtx);
    const codexSession = await codexDriver.start({
      sessionId: 'main-chat-codex',
      account,
      cwd,
      systemPrompt: '',
      resources,
      spec: testSessionSpec('codex', 'chat', { sessionId: 'main-chat-codex' }),
    }, () => {});
    cleanups.push(async () => { await codexSession.close(); await codexDriver.dispose?.(); });

    const codexCfg = fakeCodex.workers[0]!.starts[0]!.config;
    expect(codexCfg['shell_environment_policy.set.COSYEE_SESSION_ID']).toBe('main-chat-codex');
    expect(codexCfg['shell_environment_policy.set.COSYEE_BROWSER_CALLER']).toBe(sessionCallerOf('main-chat-codex'));
    expect(codexCfg['shell_environment_policy.set.COSYEE_TASK_ID']).toBeUndefined();

    const agyDriver = createAgyDriver({ ...baseCtx, spawn: fakeAgy.spawn });
    const agySession = await agyDriver.start({
      sessionId: 'main-chat-agy',
      account,
      cwd,
      systemPrompt: '',
      resources,
      spec: testSessionSpec('agy', 'chat', { sessionId: 'main-chat-agy' }),
    }, () => {});
    cleanups.push(async () => { await agySession.close(); await agyDriver.dispose?.(); });

    const agyEnv = fakeAgy.envs[0]!;
    expect(agyEnv.COSYEE_SESSION_ID).toBe('main-chat-agy');
    expect(agyEnv.COSYEE_BROWSER_CALLER).toBe(sessionCallerOf('main-chat-agy'));
    expect(agyEnv.COSYEE_TASK_ID).toBeUndefined();
  }, 15_000);
});
