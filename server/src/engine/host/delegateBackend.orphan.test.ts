import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { DELEGATE_BACKEND_IDS, type DelegateBackendId, type OrphanProcess } from '@cosyee/shared';
import { killTreeSync, listProcesses } from '../../cli/process.js';
import type { GitRunner } from '../../delegate/context.js';
import { DelegateJobs } from '../../delegate/jobsFixture.js';
import type { DelegateCtx } from '../../delegate/jobTypes.js';
import { WorkspaceLimiter } from '../../delegate/limiter.js';
import { delegateQuota } from '../../delegate/quota.js';
import type { RouteDeps } from '../../delegate/routes.js';
import type { DriverEvent, DriverSession, DriverStart, EngineAdapter, EngineSession } from '../contract.js';
import { fakeAdapter } from '../runtime/fake-adapter.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { bindLocalDelegates } from './bindLocalDelegates.js';
import type { DelegateProcessInfo, GenericDelegateBackend } from './delegateBackend.js';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'delegateOrphanCli.fixture.mjs');
const cleanups: (() => Promise<void> | void)[] = [];
const spawnedPids = new Set<number>();

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  for (const pid of spawnedPids) {
    try { killTreeSync(pid); } catch { /* 进程可能已退出 */ }
  }
  spawnedPids.clear();
  delegateQuota.reset();
});

const noGit: GitRunner = async () => { throw new Error('no git'); };
const tick = (ms = 20) => new Promise(r => setTimeout(r, ms));

/** 隔离测试环境 PATH 可能仅含 System32，补上 WindowsPowerShell\v1.0 以让真实 listProcesses() 可执行 */
function ensurePowerShellInPath(): () => void {
  if (process.platform !== 'win32') return () => {};
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const psDir = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0');
  const prev = process.env.PATH ?? '';
  if (prev.toLowerCase().includes(psDir.toLowerCase())) return () => {};
  process.env.PATH = prev ? `${prev};${psDir}` : psDir;
  return () => { process.env.PATH = prev; };
}

async function waitUntil(check: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await tick(25);
  }
  throw new Error('waitUntil timeout');
}

function startFixtureCli(marker: string): Promise<{
  child: ChildProcess;
  pid: number;
  spawnOrphan(): Promise<number>;
  stop(): Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [FIXTURE, marker], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (!child.pid) {
      reject(new Error('无法启动合成 CLI'));
      return;
    }
    const cliPid = child.pid;
    spawnedPids.add(cliPid);
    const rl = readline.createInterface({ input: child.stdout! });
    const waiters: ((line: string) => void)[] = [];
    let settled = false;
    rl.on('line', (line) => {
      if (!settled && line.startsWith('READY=')) {
        settled = true;
        resolve({
          child,
          pid: cliPid,
          spawnOrphan() {
            return new Promise<number>((res, rej) => {
              const timer = setTimeout(() => rej(new Error('等待合成子进程超时')), 5000);
              waiters.push((l) => {
                if (!l.startsWith('CHILD_PID=')) return;
                clearTimeout(timer);
                const cpid = Number(l.slice('CHILD_PID='.length));
                if (cpid > 0) spawnedPids.add(cpid);
                res(cpid);
              });
              child.stdin!.write('spawn\n');
            });
          },
          async stop() {
            rl.close();
            if (child.exitCode === null) {
              try { child.stdin!.write('exit\n'); } catch { /* ignore */ }
              await Promise.race([
                new Promise<void>(r => child.once('exit', () => r())),
                tick(1500),
              ]);
              if (child.exitCode === null) {
                try { child.kill('SIGKILL'); } catch { /* ignore */ }
                await Promise.race([
                  new Promise<void>(r => child.once('exit', () => r())),
                  tick(1500),
                ]);
              }
            }
            spawnedPids.delete(cliPid);
          },
        });
        return;
      }
      const next = waiters.shift();
      if (next) next(line);
    });
    child.once('error', (err) => { if (!settled) { settled = true; reject(err); } });
    child.once('exit', (code) => { if (!settled) { settled = true; reject(new Error(`合成 CLI 提前退出: ${code}`)); } });
  });
}

async function setupEngine(
  type: DelegateBackendId,
  opts: {
    processInfoForSession: (session: EngineSession) => DelegateProcessInfo | null;
    onPrompt?: (turn: { turnId: string; messages: { messageId: string }[] }, emit: (e: DriverEvent) => void, spec: DriverStart) => Promise<void> | void;
    onClose?: (spec: DriverStart) => Promise<void> | void;
  },
) {
  const base = fakeAdapter('local', true);
  const adapter: EngineAdapter = {
    ...base.adapter,
    type,
    async accounts() {
      return (await base.adapter.accounts()).map(a => ({ ...a, ref: { ...a.ref, type } }));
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
              if (opts.onPrompt) {
                void Promise.resolve().then(() => opts.onPrompt!(turn, emit, spec));
                return;
              }
              await session.prompt(turn);
            },
            async close(o) {
              await opts.onClose?.(spec);
              await session.close(o);
            },
          };
          return wrapped;
        },
      };
    },
  };

  const registry = createHostTestRegistry([adapter]);
  const table = { [type]: undefined } as unknown as Record<DelegateBackendId, GenericDelegateBackend>;
  const stopWatch = await bindLocalDelegates(registry, table, {
    owns: () => true,
    processInfo: opts.processInfoForSession,
  });
  cleanups.push(async () => {
    stopWatch();
    await registry.dispose();
  });
  return { backend: table[type]!, registry, cwd: base.cwd };
}

describe('GenericDelegateBackend 进程号上报与残留子进程检测', () => {
  it('七个委派引擎都上报进程号并通过 processFor 暴露独占进程信息（不含 browserCaller）', async () => {
    expect([...DELEGATE_BACKEND_IDS].sort()).toEqual(['agy', 'claude', 'codebuddy', 'codex', 'dsh', 'kirocli', 'pi']);

    let fakePid = 41000;
    for (const engine of DELEGATE_BACKEND_IDS) {
      const expectedPid = ++fakePid;
      let liveDuringRun: DelegateProcessInfo | null | undefined;
      let liveSid = '';
      const { backend } = await setupEngine(engine, {
        processInfoForSession: () => ({ pid: expectedPid, activeSessions: 1, exclusive: true }),
        async onPrompt(turn, emit, spec) {
          liveSid = spec.sessionId;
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
          // 运行期间实时查询：包括 Codex 在内的七个引擎均可看到当前独占租约信息
          liveDuringRun = backend.processFor(liveSid);
          emit({ kind: 'turn.end', data: { outcome: 'ok', text: 'ok' } });
        },
      });

      const seenPids: number[] = [];
      let sid = '';
      const result = await backend.run({
        cwd: process.cwd(),
        prompt: '检查进程号',
        signal: new AbortController().signal,
        onSession: (id) => { sid = id; },
        onPid: (pid) => { seenPids.push(pid); },
      });

      expect(result.stopReason).toBe('end_turn');
      expect(seenPids).toEqual([expectedPid]);
      expect(liveDuringRun).toEqual({ pid: expectedPid, activeSessions: 1, exclusive: true });
      expect('browserCaller' in (liveDuringRun ?? {})).toBe(false);
      const pInfo = backend.processFor(sid);
      if (engine === 'codex') {
        // Codex 常驻池租约结束后不得回放旧独占快照
        expect(pInfo).toBeNull();
      } else {
        // 非池化引擎保留结束后的快照行为以供残留检测
        expect(pInfo).toEqual({ pid: expectedPid, activeSessions: 1, exclusive: true });
        expect('browserCaller' in (pInfo ?? {})).toBe(false);
      }
    }
  });

  it('合成 CLI 拉起不退出的孙子进程：委派结束后 DelegateJobs 能检测到残留并回调 onOrphans', async () => {
    cleanups.push(ensurePowerShellInPath());
    const marker = `cosyee-orphan-test-${Date.now()}`;
    let cli: Awaited<ReturnType<typeof startFixtureCli>> | undefined;
    let orphanPid = 0;

    const { backend, cwd } = await setupEngine('pi', {
      processInfoForSession: () => (cli ? { pid: cli.pid, activeSessions: 1, exclusive: true } : null),
      async onPrompt(turn, emit) {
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
        cli = await startFixtureCli(marker);
        // 先发出工具调用开始事件，触发 DelegateJobs 记录 firstToolAt
        emit({
          kind: 'message',
          data: {
            type: 'assistant',
            message: {
              role: 'assistant',
              content: [{ type: 'tool_use', id: 'tu-orphan-1', name: 'Bash', input: { command: 'spawn-bg' } }],
            },
          },
        });
        // 工具调用期间由合成 CLI 拉起一个不退出的孙子进程
        orphanPid = await cli.spawnOrphan();
        // 模拟委派在工具执行后异常结束（留下孤儿进程），触发 DelegateJobs 的残留检测
        emit({
          kind: 'turn.end',
          data: {
            outcome: 'error',
            error: { code: 'INTERNAL', message: '后台命令异常退出', retryable: false },
          },
        });
      },
      async onClose() {
        // 仅退出合成 CLI 主进程，孙子进程仍存活
        await cli?.stop();
      },
    });

    const reports: { info: OrphanProcess; agent: string }[] = [];
    const finished: unknown[] = [];
    const routeDeps: RouteDeps = {
      backendFor: (id) => (id === 'pi' ? backend : null),
      accountsForGroup: () => ['a'],
      defaultAccountForGroup: () => 'a',
    };
    const jobs = new DelegateJobs({
      sessionId: 'sess-orphan-test',
      limiter: new WorkspaceLimiter(),
      git: noGit,
      routeDeps,
      orphanCheckDelayMs: 80,
      listProcesses,
      onFinish: (n) => { finished.push(n); },
      onOrphans: (info, agent) => { reports.push({ info, agent }); },
    });
    cleanups.push(() => jobs.forget());

    const ctx: DelegateCtx = {
      cwd,
      agents: { configDir: '', cwd: '', disabled: [] },
      backend,
      backendFor: routeDeps.backendFor,
      routeDeps,
      defaults: { model: null, effort: null },
      route: () => ({
        backend,
        accountId: 'a',
        group: 'pi',
        route: { backend: 'pi', group: 'pi', model: null, effort: null },
        defaults: { model: null, effort: null },
      }),
    };

    const res = await jobs.callTool(
      'delegate',
      { agent: 'general-purpose', description: '残留检测', prompt: '跑个后台命令', run_in_background: true },
      ctx,
      'tu-call-orphan',
      new AbortController().signal,
    );
    expect(res.isError).toBeFalsy();
    await waitUntil(() => finished.length > 0, 10_000);
    expect(cli?.pid).toBeGreaterThan(0);
    expect(orphanPid).toBeGreaterThan(0);

    await waitUntil(() => reports.length > 0, 15_000);
    expect(reports[0]!.agent).toBe('general-purpose');
    expect(reports[0]!.info.procs.some(p => p.pid === orphanPid)).toBe(true);
  }, 30_000);

  it('共享进程池（exclusive=false）不误报残留子进程', async () => {
    cleanups.push(ensurePowerShellInPath());
    const marker = `cosyee-shared-test-${Date.now()}`;
    let cli: Awaited<ReturnType<typeof startFixtureCli>> | undefined;
    let orphanPid = 0;

    const { backend, cwd } = await setupEngine('codex', {
      processInfoForSession: () => (cli ? { pid: cli.pid, activeSessions: 2, exclusive: false } : null),
      async onPrompt(turn, emit) {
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
        cli = await startFixtureCli(marker);
        emit({
          kind: 'message',
          data: {
            type: 'assistant',
            message: {
              role: 'assistant',
              content: [{ type: 'tool_use', id: 'tu-shared-1', name: 'Bash', input: { command: 'spawn-bg' } }],
            },
          },
        });
        orphanPid = await cli.spawnOrphan();
        emit({ kind: 'turn.end', data: { outcome: 'ok', text: '共享池完成' } });
      },
      async onClose() {
        await cli?.stop();
      },
    });

    const reports: OrphanProcess[] = [];
    const finished: unknown[] = [];
    const routeDeps: RouteDeps = {
      backendFor: (id) => (id === 'codex' ? backend : null),
      accountsForGroup: () => ['a'],
      defaultAccountForGroup: () => 'a',
    };
    const jobs = new DelegateJobs({
      sessionId: 'sess-shared-test',
      limiter: new WorkspaceLimiter(),
      git: noGit,
      routeDeps,
      orphanCheckDelayMs: 50,
      listProcesses,
      onFinish: (n) => { finished.push(n); },
      onOrphans: (info) => { reports.push(info); },
    });
    cleanups.push(() => jobs.forget());

    const ctx: DelegateCtx = {
      cwd,
      agents: { configDir: '', cwd: '', disabled: [] },
      backend,
      backendFor: routeDeps.backendFor,
      routeDeps,
      defaults: { model: null, effort: null },
      route: () => ({
        backend,
        accountId: 'a',
        group: 'codex',
        route: { backend: 'codex', group: 'codex', model: null, effort: null },
        defaults: { model: null, effort: null },
      }),
    };

    const res = await jobs.callTool(
      'delegate',
      { agent: 'general-purpose', description: '共享池不误报', prompt: '跑一下', run_in_background: true },
      ctx,
      'tu-call-shared',
      new AbortController().signal,
    );
    expect(res.isError).toBeFalsy();
    await waitUntil(() => finished.length > 0, 10_000);
    expect(orphanPid).toBeGreaterThan(0);
    await tick(250);
    expect(reports).toEqual([]);
  }, 15_000);

  it('Codex 委派：A 结束并归还租约后 B 复用同一 worker，A 不得回放旧独占快照把 B 的子进程误报为孤儿', async () => {
    const sharedPid = 55001;
    const childOfB = 55099;
    let stateA: 'exclusive' | 'released' = 'exclusive';
    let closeObservedProc: DelegateProcessInfo | null | undefined;
    let sidA = '';
    let phase: 'before' | 'after' = 'before';
    let bSpawned = false;
    let bToolAt = 0;

    let closeGate!: () => void;
    const closeHold = new Promise<void>(r => { closeGate = r; });
    cleanups.push(() => closeGate());
    let closeEntered!: () => void;
    const closeEnteredP = new Promise<void>(r => { closeEntered = r; });
    let runCount = 0;

    const { backend, cwd } = await setupEngine('codex', {
      processInfoForSession: () => (stateA === 'exclusive'
        ? { pid: sharedPid, activeSessions: 1, exclusive: true }
        : { pid: sharedPid, activeSessions: 1, exclusive: false }),
      async onPrompt(turn, emit) {
        const myRun = ++runCount;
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
        if (myRun === 1) {
          emit({
            kind: 'message',
            data: {
              type: 'assistant',
              message: {
                role: 'assistant',
                content: [{ type: 'tool_use', id: 'tu-codex-a', name: 'Bash', input: { command: 'a-step' } }],
              },
            },
          });
          // 模拟 A 异常结束并即将归还 Codex 常驻池租约
          emit({
            kind: 'turn.end',
            data: {
              outcome: 'error',
              error: { code: 'INTERNAL', message: 'A 任务异常结束', retryable: false },
            },
          });
        } else {
          // B 复用同一 worker 后拉起自己的子进程
          bSpawned = true;
          bToolAt = Date.now();
          emit({
            kind: 'turn.end',
            data: { outcome: 'ok', text: 'B 完成' },
          });
        }
      },
      async onClose(spec) {
        if (runCount === 1) {
          sidA = spec.sessionId;
          stateA = 'released';
          closeEntered();
          closeObservedProc = backend.processFor(sidA);
          await closeHold;
        }
      },
    });

    const reports: { info: OrphanProcess; agent: string }[] = [];
    const finished: unknown[] = [];
    const routeDeps: RouteDeps = {
      backendFor: (id) => (id === 'codex' ? backend : null),
      accountsForGroup: () => ['a'],
      defaultAccountForGroup: () => 'a',
    };
    const fakeListProcesses = async () => {
      const now = bToolAt || Date.now();
      const base = [{ pid: sharedPid, ppid: 1, cmd: 'codex app-server', startedAt: now - 10_000 }];
      if (!bSpawned) return base;
      if (phase === 'before') {
        phase = 'after';
        return [...base, { pid: childOfB, ppid: sharedPid, cmd: 'node b-worker.mjs', startedAt: now + 10 }];
      }
      // 模拟 B 的子进程在二次快照时脱离原父进程，用于验证修正前确实会把复用者子进程误报为 A 的孤儿
      return [...base, { pid: childOfB, ppid: 1, cmd: 'node b-worker.mjs', startedAt: now + 10 }];
    };

    const jobs = new DelegateJobs({
      sessionId: 'sess-codex-reuse',
      limiter: new WorkspaceLimiter(),
      git: noGit,
      routeDeps,
      orphanCheckDelayMs: 60,
      listProcesses: fakeListProcesses,
      onFinish: (n) => { finished.push(n); },
      onOrphans: (info, agent) => { reports.push({ info, agent }); },
    });
    cleanups.push(() => jobs.forget());

    const ctx: DelegateCtx = {
      cwd,
      agents: { configDir: '', cwd: '', disabled: [] },
      backend,
      backendFor: routeDeps.backendFor,
      routeDeps,
      defaults: { model: null, effort: null },
      route: () => ({
        backend,
        accountId: 'a',
        group: 'codex',
        route: { backend: 'codex', group: 'codex', model: null, effort: null },
        defaults: { model: null, effort: null },
      }),
    };

    // 通过直接调用 backend.run 模拟 A 与 B 复用，同时让 A 走 DelegateJobs 触发结束检测
    const resA = await jobs.callTool(
      'delegate',
      { agent: 'general-purpose', description: 'Codex A', prompt: '执行 A', run_in_background: true },
      ctx,
      'tu-call-codex-a',
      new AbortController().signal,
    );
    expect(resA.isError).toBeFalsy();
    await closeEnteredP;
    expect(sidA).toBeTruthy();
    // 修正前此处会因回放 lastProcess 返回 { pid: 55001, activeSessions: 1, exclusive: true }
    expect(backend.processFor(sidA)).toBeNull();
    expect(closeObservedProc).toBeNull();

    // B 在 A 结束归还后立即复用同一常驻 worker 并拉起自己的子进程
    closeGate();
    await backend.run({
      cwd,
      prompt: '执行 B',
      signal: new AbortController().signal,
    });
    expect(bSpawned).toBe(true);
    await waitUntil(() => finished.length > 0, 10_000);
    // 等待足以覆盖 orphanCheckDelayMs 的窗口
    await tick(250);

    expect(backend.processFor(sidA)).toBeNull();
    expect(reports).toEqual([]);
  }, 15_000);

  it('Codex 委派：实时单独/共享/已归还/关闭中与未知会话按实时语义返回，且保留 onPid 上报', async () => {
    const workerPid = 56001;
    let liveState: DelegateProcessInfo | null = { pid: workerPid, activeSessions: 1, exclusive: true };
    let sid = '';
    let seenDuringSolo: DelegateProcessInfo | null = null;
    let seenDuringShared: DelegateProcessInfo | null = null;
    let seenAfterLiveRelease: DelegateProcessInfo | null = null;
    let seenDuringClose: DelegateProcessInfo | null = null;
    const seenPids: number[] = [];

    let releaseTurn!: () => void;
    const turnHold = new Promise<void>(r => { releaseTurn = r; });
    let started!: () => void;
    const startedP = new Promise<void>(r => { started = r; });

    const { backend, cwd } = await setupEngine('codex', {
      processInfoForSession: () => liveState,
      async onPrompt(turn, emit) {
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
        started();
        await turnHold;
        emit({ kind: 'turn.end', data: { outcome: 'ok', text: 'done' } });
      },
      async onClose() {
        seenDuringClose = backend.processFor(sid);
      },
    });

    const runP = backend.run({
      cwd,
      prompt: '实时租约测试',
      signal: new AbortController().signal,
      onSession: (id) => { sid = id; },
      onPid: (pid) => { seenPids.push(pid); },
    });

    await startedP;
    expect(seenPids).toEqual([workerPid]);
    // 1. 实时单独
    seenDuringSolo = backend.processFor(sid);
    // 2. 实时共享
    liveState = { pid: workerPid, activeSessions: 2, exclusive: false };
    seenDuringShared = backend.processFor(sid);
    // 3. 实时已归还（即使仍在活跃表里，也不得回放先前独占快照）
    liveState = { pid: workerPid, activeSessions: 1, exclusive: false };
    seenAfterLiveRelease = backend.processFor(sid);

    releaseTurn();
    await runP;

    expect(seenDuringSolo).toEqual({ pid: workerPid, activeSessions: 1, exclusive: true });
    expect(seenDuringShared).toEqual({ pid: workerPid, activeSessions: 2, exclusive: false });
    expect(seenAfterLiveRelease).toEqual({ pid: workerPid, activeSessions: 1, exclusive: false });
    // 4. 关闭中 & 结束后 & 未知会话
    expect(seenDuringClose).toBeNull();
    expect(backend.processFor(sid)).toBeNull();
    expect(backend.processFor('nonexistent-session')).toBeNull();
  }, 15_000);
});
