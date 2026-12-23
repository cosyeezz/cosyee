import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { DELEGATE_BACKEND_IDS, type DelegateBackendId, type OrphanProcess } from '@cosyee/shared';
import { killTreeSync, listProcesses } from '../../claude/bin.js';
import type { GitRunner } from '../../delegate/context.js';
import { type DelegateCtx, DelegateJobs } from '../../delegate/jobs.js';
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
      const { backend } = await setupEngine(engine, {
        processInfoForSession: () => ({ pid: expectedPid, activeSessions: 1, exclusive: true }),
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
      const pInfo = backend.processFor(sid);
      expect(pInfo).toEqual({ pid: expectedPid, activeSessions: 1, exclusive: true });
      expect('browserCaller' in (pInfo ?? {})).toBe(false);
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
});
