import { execFile, spawn as nodeSpawn } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { DelegateRecorder } from '../../delegate/record.js';
import { packCliSource } from '../../pack/cli.js';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REQUIRED_CAPS, type DelegateBackendId } from '@cosyee/shared';
import {
  browserCallerInfo, browserCallerOf, clearBrowserCallers, isSessionCaller,
  sessionCallerOf, USER_BROWSER_CALLER, type BrowserCallerInfo,
} from '../../browser/caller.js';
import { checkTabPermission } from '../../browser/permissions.js';
import type { LegacyTurnRequest } from '../../scheduler/legacySession.js';
import { FakeCli } from '../adapters/acp/fake.js';
import { createCodeBuddyAdapter } from '../adapters/codebuddy/index.js';
import { identityEnv } from '../adapters/codex/common/resources.js';
import { executeAgent } from '../consumers/automation.js';
import { fault, type DriverEvent, type DriverProcess, type DriverSession, type DriverSpawnOptions, type DriverStart, type EngineAdapter } from '../contract.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { testSessionSpec } from '../testing/specFixture.js';
import { createDelegateBackends, legacyDelegate } from './delegateBackend.js';
import { createLegacySessionPort, type LegacySessionDeps } from './legacySession.js';
import { piEnvironment } from './piLaunch.js';
import { acpEnvironment } from './localProcess.js';

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const fn of cleanups.splice(0).reverse()) await fn();
  clearBrowserCallers();
});

const NON_CLAUDE: readonly DelegateBackendId[] = ['codex', 'pi', 'agy', 'codebuddy', 'dsh', 'kirocli'];

function callerInfoLikeManager(caller: string): BrowserCallerInfo {
  const info = browserCallerInfo(caller);
  if (info) return info;
  if (caller === USER_BROWSER_CALLER) return { caller: USER_BROWSER_CALLER, kind: 'user', label: '用户' };
  if (isSessionCaller(caller)) return { caller, kind: 'session', label: caller };
  return { caller, kind: 'delegate', label: caller };
}

const userTab: BrowserCallerInfo = { caller: USER_BROWSER_CALLER, kind: 'user', label: '用户' };

async function makeTempDir(prefix: string) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(async () => {
    const rel = path.relative(os.tmpdir(), dir);
    if (!rel || rel.startsWith('..') || !path.basename(dir).startsWith('cosyee-')) {
      throw new Error(`refusing to remove unexpected dir: ${dir}`);
    }
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeFakeRegistry(types: readonly DelegateBackendId[], cwd: string, database?: string) {
  const starts: { type: DelegateBackendId; spec: DriverStart; env: Record<string, string> }[] = [];
  const adapters: EngineAdapter[] = [];
  for (const type of types) {
    const ref = { type, machine: 'local', accountId: 'acc-1' };
    const adapter: EngineAdapter = {
      type,
      label: `模拟-${type}`,
      icon: type,
      history: 'runtime',
      capabilities: [...REQUIRED_CAPS, 'effort'].map(id => ({ id, version: 1 })),
      async accounts() {
        const first = { ref, label: `${type}-acc`, state: 'ready' as const, isDefault: true };
        return database ? [first, { ...first, ref: { ...ref, accountId: 'acc-2' }, isDefault: false }] : [first];
      },
      async migrate({ native }) { return native; },
      async defaultAccount() { return 'acc-1'; },
      async site() { return { home: cwd, env: {}, mounts: [] }; },
      async guestInstall() { throw fault('UNSUPPORTED', '测试不安装'); },
      async adopt(id) {
        const row = legacyDelegate(type, id);
        if (!row) return null;
        return {
          native: { kind: type === 'codex' ? 'thread' : type === 'agy' ? 'session' : type === 'pi' ? 'uuid' : 'acp', id: row.nativeId },
          accountId: row.accountId,
          cwd: row.cwd,
          kind: row.kind,
          model: 'm1',
        };
      },
      async createDriver() {
        return {
          async probe() { return { available: true }; },
          async models() { return [{ id: 'm1', label: 'm1', images: false, efforts: ['none', 'low', 'medium', 'high'] }]; },
          async quota() { return null; },
          async inventory() { return { tools: [], mcp: [] }; },
          async start(spec: DriverStart, emit: (e: DriverEvent) => void): Promise<DriverSession> {
            starts.push({ type, spec, env: identityEnv(spec) });
            const native = spec.native ?? { kind: 'fake', id: randomUUID() };
            return {
              native,
              async prompt({ turnId, messages }) {
                emit({ kind: 'turn.start', data: { turnId, messageIds: messages.map(m => m.messageId), startedBy: 'message', startedAt: Date.now(), anchor: turnId } });
                emit({ kind: 'message', data: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } } });
                emit({ kind: 'turn.end', data: { outcome: 'ok', text: 'ok' } });
              },
              async steer() {},
              async interrupt() {},
              async inventory() { return { tools: [], mcp: [] }; },
              async configure() {
                const now = { effective: 'now' as const };
                return { tools: { ...now, enforced: true }, mcp: now, skills: now, systemPrompt: now, model: now, effort: now };
              },
              async reply() { return { ok: true }; },
              async plan() {},
              async close() { emit({ kind: 'exit', data: { reason: 'closed' } }); },
            };
          },
          async release() {},
          async dispose() {},
        };
      },
    };
    adapters.push(adapter);
  }
  const reg = createHostTestRegistry(adapters, { machine: 'local', database });
  if (!database) cleanups.push(() => reg.dispose());
  const manager = {
    entries: { scheduled: vi.fn() },
    coordinator: { run: vi.fn() },
    onTurnEnd: vi.fn(() => () => {}),
  } as unknown as LegacySessionDeps['manager'];
  return { reg, starts, manager, cwd };
}

function makeLegacyRequest(o: Partial<LegacyTurnRequest> & { engine: DelegateBackendId; sessionId: string; cwd: string; runId: string }): LegacyTurnRequest {
  return {
    prompt: '定时检查',
    signal: new AbortController().signal,
    onAccepted: () => {},
    ...o,
  };
}

describe('委派分支隔离', () => {
  it.each(NON_CLAUDE)('%s：来源删除并重启后 B 不得读取、换号或续接 A 的委派', async engine => {
    const cwd = await makeTempDir('cosyee-branch-');
    const taskId = `dlg_${'a'.repeat(24)}`;
    let sessionId: string | undefined;
    for (const parentSessionId of ['A', 'B']) {
      const rec = new DelegateRecorder(cwd);
      const { reg, starts } = makeFakeRegistry([engine], cwd, path.join(cwd, 'engine.sqlite'));
      const dir = createDelegateBackends(reg, { owns: (owner, id) => rec.ports(owner).ids.owns(id) });
      try {
        await dir.refresh();
        const ids = rec.ports(parentSessionId).ids;
        const row = await ids.readId(taskId);
        expect(row).toBeNull();
        const backend = dir.byId(engine)!;
        const accountId = 'acc-1';
        if (sessionId) {
          expect(await backend.migrate!({ cwd, sessionId, fromAccountId: accountId, toAccountId: 'acc-2',
            parentSessionId, taskId })).toMatchObject({ ok: false });
          await expect(backend.run({ cwd, sessionId, accountId, parentSessionId, taskId, prompt: '继续',
            signal: new AbortController().signal })).rejects.toThrow('不存在');
          expect(starts).toHaveLength(0);
          continue;
        }
        ids.createId(taskId, { backend: engine, agent: 'general-purpose', cwd, createdAt: Date.now() });
        const result = await backend.run({ cwd, prompt: '继续', signal: new AbortController().signal,
          accountId, parentSessionId, taskId });
        expect(result.accountId).toBe(accountId);
        sessionId ??= result.sessionId;
        expect(result.sessionId).toBe(sessionId);
        expect(reg.store.get(sessionId!)?.parent).toEqual({ sessionId: 'A', taskId });
        expect(starts.at(-1)!.env).toEqual({ COSYEE_SESSION_ID: parentSessionId,
          COSYEE_TASK_ID: taskId, COSYEE_BROWSER_CALLER: browserCallerOf(taskId) });
        if (parentSessionId === 'A') {
          await ids.saveId(taskId, { backend: engine, sessionId: sessionId!, agent: 'general-purpose', cwd, createdAt: Date.now() });
          await rec.deleteSession('A');
        }
      } finally {
        await dir.dispose();
        await reg.dispose();
        await rec.close();
      }
    }
  });

  it.each(['pi', 'codebuddy', 'dsh', 'kirocli'] as const)('%s：生产驱动只允许 A 续跑，子进程 schedule create 仍以 A 为来源', async type => {
    const fake = new FakeCli(type);
    const cwd = fake.root;
    cleanups.push(() => {
      expect(path.dirname(cwd)).toBe(path.normalize(os.tmpdir()));
      expect(path.basename(cwd)).toMatch(/^cosyee-/);
      fake.cleanup();
    });
    const reg = createHostTestRegistry([fake.adapter], { machine: 'local', spawn: fake.ctx.spawn, mcp: [], skills: [] });
    cleanups.push(() => reg.dispose());
    const dir = createDelegateBackends(reg, { owns: () => true });
    cleanups.push(() => dir.dispose());
    await dir.refresh();
    const backend = dir.byId(type)!;
    const taskId = 'dlg_schedule';
    let sessionId: string | undefined;
    const environments: NodeJS.ProcessEnv[] = [];
    for (const parentSessionId of ['A', 'B', 'A']) {
      if (parentSessionId === 'B') {
        await expect(backend.run({ cwd, prompt: '继续', signal: new AbortController().signal, taskId,
          sessionId, accountId: 'a', parentSessionId })).rejects.toThrow('不存在');
        continue;
      }
      fake.scripts.push([{ kind: 'text', text: 'done' }, { kind: 'end' }]);
      const result = await backend.run({ cwd, prompt: '继续', signal: new AbortController().signal, taskId,
        sessionId, accountId: 'a', parentSessionId });
      sessionId ??= result.sessionId;
      expect(result.sessionId).toBe(sessionId);
      expect(reg.store.get(sessionId!)?.parent).toEqual({ sessionId: 'A', taskId });
      const child = fake.children.filter(c => c.env.COSYEE_TASK_ID === taskId).at(-1)!;
      const env = type === 'pi' ? piEnvironment(
        id => id === 'a' ? { dir: fake.home, command: process.execPath, args: ['fake-pi'] } : undefined,
        id => id === sessionId ? { accountId: 'a', cwd } : undefined,
        child.command, child.args, { cwd, env: child.env },
      ) : acpEnvironment(process.env, child.env);
      environments.push(env);
      const { stdout } = await promisify(execFile)(process.execPath,
        ['-e', 'console.log(JSON.stringify([process.env.COSYEE_SESSION_ID,process.env.COSYEE_TASK_ID,process.env.COSYEE_BROWSER_CALLER]))'],
        { cwd, env });
      expect(JSON.parse(stdout)).toEqual([parentSessionId, taskId, browserCallerOf(taskId)]);
      if (type === 'pi' && environments.length === 2) {
        const before = fake.children.length;
        expect(await backend.compact!({ cwd, accountId: 'a', sessionId: sessionId!, parentSessionId, taskId,
          signal: new AbortController().signal })).toMatchObject({ ok: true });
        expect(fake.children.slice(before).map(c => c.env)).toContainEqual(expect.objectContaining({
          COSYEE_SESSION_ID: sessionId, COSYEE_PI_PARENT_SESSION: 'A', COSYEE_TASK_ID: taskId,
        }));
      }
    }
    const cli = path.join(cwd, 'toolkit.mjs');
    await writeFile(cli, packCliSource('toolkit', path.join(cwd, 'agent-api.json')));
    await writeFile(path.join(cwd, 'spec.json'), '{}');
    let body: unknown;
    const server = createServer(async (req, res) => {
      let text = '';
      for await (const chunk of req) text += chunk;
      if (req.method === 'POST' && req.url?.endsWith('/schedule/tasks')) body = JSON.parse(text);
      res.end('{"ok":true}');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const { port } = server.address() as { port: number };
    await promisify(execFile)(process.execPath, [cli, 'schedule', 'create', '--json', 'spec.json'], { cwd, env: {
      ...environments[1], HOME: cwd, USERPROFILE: cwd, COSYEE_HOME: cwd, COSYEE_API_URL: `http://127.0.0.1:${port}`,
      COSYEE_AGENT_TOKEN: 'test',
    } });
    expect(body).toMatchObject({ originSessionId: 'A' });
  });
});

describe('B1：无父会话子进程身份与浏览器权限隔离', () => {
  it.each(NON_CLAUDE)('%s：legacySession.run 走到驱动启动，核对三变量、续跑更新与写失败兜底', async engine => {
    const cwd = await makeTempDir('cosyee-b1-legacy-');
    const { reg, starts, manager } = makeFakeRegistry([engine], cwd);
    const dir = createDelegateBackends(reg);
    cleanups.push(() => dir.dispose());
    await dir.refresh();

    const port = createLegacySessionPort({
      store: reg.store,
      manager,
      backendFor: id => dir.byId(id),
      pollMs: 5,
    });

    const backend = dir.byId(engine)!;
    await expect(backend.run({ cwd, parentSessionId: 'A', taskId: 'dlg_no_store',
      prompt: '无归属端口', signal: new AbortController().signal, routeAccountId: 'acc-1' })).rejects.toThrow('不存在');
    expect(starts).toHaveLength(0);
    // 先由新引擎建立一个无父会话的委派会话，再由定时任务按 runId 续用
    const init = await backend.run({
      cwd, cwdExplicit: true, prompt: '新建无父会话委派', signal: new AbortController().signal,
      routeAccountId: 'acc-1',
    });
    const sid = init.sessionId!;
    expect(starts).toHaveLength(1);
    expect(starts[0]!.env.COSYEE_SESSION_ID).toBeUndefined();
    expect(starts[0]!.env.COSYEE_TASK_ID).toBeUndefined();
    expect(starts[0]!.env.COSYEE_BROWSER_CALLER).toBe(browserCallerOf(sid));
    expect(isSessionCaller(starts[0]!.env.COSYEE_BROWSER_CALLER!)).toBe(false);

    const r1 = await port.run(makeLegacyRequest({ engine, sessionId: sid, cwd, runId: 'run_1', accountId: 'acc-1' }));
    if (r1.state !== 'done') throw new Error(`${engine} legacy r1 failed: ${JSON.stringify(r1)}`);
    expect(starts).toHaveLength(2);
    const first = starts[1]!;
    expect(first.spec.spec.origin.source).toBe('peer');
    expect(first.spec.parent).toEqual({ taskId: 'run_1' });
    expect(first.env.COSYEE_SESSION_ID).toBeUndefined();
    expect(first.env.COSYEE_TASK_ID).toBe('run_1');
    expect(first.env.COSYEE_BROWSER_CALLER).toBe(browserCallerOf('run_1'));
    expect(isSessionCaller(first.env.COSYEE_BROWSER_CALLER!)).toBe(false);
    expect(reg.store.get(sid)?.parent).toEqual({ taskId: 'run_1' });

    // Pi 还要经过 piEnvironment：宿主先用本会话编号核对归属，核对后省略 COSYEE_SESSION_ID。
    if (engine === 'pi') {
      const piEnv = piEnvironment(
        id => id === 'acc-1' ? { dir: cwd, command: process.execPath, args: ['pi.js'] } : undefined,
        id => id === sid ? { accountId: 'acc-1', cwd } : undefined,
        process.execPath,
        ['pi.js', '--mode', 'rpc'],
        {
          cwd,
          env: {
            ...first.env,
            COSYEE_SESSION_ID: sid,
            COSYEE_PI_PARENT_SESSION: first.env.COSYEE_SESSION_ID ?? '',
            COSYEE_PI_PIPE: 'pipe-1',
            PI_CODING_AGENT_DIR: cwd,
          },
        },
      );
      expect(piEnv.COSYEE_SESSION_ID).toBeUndefined();
      expect(piEnv.COSYEE_TASK_ID).toBe('run_1');
      expect(piEnv.COSYEE_BROWSER_CALLER).toBe(browserCallerOf('run_1'));
    }

    // 第二次定时运行：任务号更新为本次 runId
    const r2 = await port.run(makeLegacyRequest({ engine, sessionId: sid, cwd, runId: 'run_2', accountId: 'acc-1' }));
    expect(r2.state).toBe('done');
    expect(starts).toHaveLength(3);
    expect(starts[2]!.env.COSYEE_SESSION_ID).toBeUndefined();
    expect(starts[2]!.env.COSYEE_TASK_ID).toBe('run_2');
    expect(starts[2]!.env.COSYEE_BROWSER_CALLER).toBe(browserCallerOf('run_2'));
    expect(reg.store.get(sid)?.parent).toEqual({ taskId: 'run_2' });

    // 第三次定时运行，但写记录失败：仍须是委派级标识，COSYEE_TASK_ID 用本次值而非旧值 run_2，且省略 COSYEE_SESSION_ID
    const origSave = reg.store.save.bind(reg.store);
    const saveSpy = vi.spyOn(reg.store, 'save').mockImplementation((record, expected, part) => {
      if (!part && record.parent?.taskId === 'run_3') return undefined;
      return origSave(record, expected, part);
    });
    const r3 = await port.run(makeLegacyRequest({ engine, sessionId: sid, cwd, runId: 'run_3', accountId: 'acc-1' }));
    saveSpy.mockRestore();
    expect(r3.state).toBe('done');
    expect(starts).toHaveLength(4);
    expect(starts[3]!.env.COSYEE_SESSION_ID).toBeUndefined();
    expect(starts[3]!.env.COSYEE_TASK_ID).toBe('run_3');
    expect(starts[3]!.env.COSYEE_BROWSER_CALLER).toBe(browserCallerOf('run_3'));
    expect(isSessionCaller(starts[3]!.env.COSYEE_BROWSER_CALLER!)).toBe(false);
    // 持久化失败，库中仍保持旧记录，没有损坏
    expect(reg.store.get(sid)?.parent).toEqual({ taskId: 'run_2' });
  });

  it('生产 ACP 驱动（codebuddy）+ 假 CLI 子进程实测环境变量：legacySession.run 与 automation', async () => {
    const dir = await makeTempDir('cosyee-b1-realcli-');
    const home = path.join(dir, 'cb-home');
    await mkdir(home, { recursive: true });
    const fakeCli = path.join(dir, 'fake-acp-cli.mjs');
    await writeFile(fakeCli, `
import readline from 'node:readline';
if (process.argv.includes('--version') || process.argv.includes('-v')) {
  process.stdout.write('1.0.0\\n');
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
rl.on('close', () => process.exit(0));
const envSnapshot = {
  pid: process.pid,
  COSYEE_SESSION_ID: process.env.COSYEE_SESSION_ID ?? null,
  COSYEE_TASK_ID: process.env.COSYEE_TASK_ID ?? null,
  COSYEE_BROWSER_CALLER: process.env.COSYEE_BROWSER_CALLER ?? null,
};
const models = {
  currentModelId: 'cb-m1',
  availableModels: [{ modelId: 'cb-m1', name: 'CB M1', _meta: { effortOptions: [{ value: 'none' }, { value: 'low' }] } }],
};
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let sid = 'acp-s-1';
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, models } });
  } else if (msg.method === 'session/load') {
    sid = msg.params?.sessionId || sid;
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, models } });
  } else if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(envSnapshot) } },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  } else if (msg.id !== undefined) {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`, 'utf8');

    const adapter: EngineAdapter = createCodeBuddyAdapter({
      machine: 'local',
      accounts: async () => [{ id: 'cb-1', label: 'CB', home, state: 'ready', isDefault: true }],
      locate: async () => ({ command: process.execPath, args: [fakeCli] }),
      install: async () => ({ kind: 'npm', package: 'fake', version: '0.0.0', bin: 'fake' }),
      legacy: async id => {
        const row = legacyDelegate('codebuddy', id);
        return row ? { native: { kind: 'acp', id: row.nativeId }, accountId: row.accountId, cwd: row.cwd, kind: 'delegate', model: 'cb-m1' } : null;
      },
    });
    const spawned: { cp: ReturnType<typeof nodeSpawn>; exited: Promise<unknown> }[] = [];
    const realSpawn = (command: string, args: readonly string[], options?: DriverSpawnOptions): DriverProcess => {
      const mergedEnv: Record<string, string | undefined> = { ...process.env, ...options?.env };
      for (const [k, v] of Object.entries(mergedEnv)) if (v === undefined) delete mergedEnv[k];
      const cp = nodeSpawn(command, [...args], {
        cwd: options?.cwd,
        env: mergedEnv as NodeJS.ProcessEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
        cp.once('exit', (code, signal) => resolve({ code, signal }));
      });
      spawned.push({ cp, exited });
      return {
        child: cp,
        pid: cp.pid ?? 0,
        exited,
        async stop() {
          if (cp.exitCode === null && cp.signalCode === null && !cp.killed) cp.kill();
          await exited;
        },
      };
    };
    const reg = createHostTestRegistry([adapter], { machine: 'local', spawn: realSpawn, mcp: [], skills: [] });
    cleanups.push(() => reg.dispose());
    cleanups.push(async () => {
      for (const { cp } of spawned) {
        if (cp.exitCode === null && cp.signalCode === null && !cp.killed) cp.kill();
      }
      await Promise.all(spawned.map(s => s.exited));
    });

    const backends = createDelegateBackends(reg);
    cleanups.push(() => backends.dispose());
    await backends.refresh();

    // 1) legacySession.run -> 生产 CodeBuddy ACP 驱动 -> 真实子进程读取 process.env
    const port = createLegacySessionPort({
      store: reg.store,
      manager: {
        entries: { scheduled: vi.fn() },
        coordinator: { run: vi.fn() },
        onTurnEnd: vi.fn(() => () => {}),
      } as unknown as LegacySessionDeps['manager'],
      backendFor: id => backends.byId(id),
      pollMs: 5,
    });
    const legacySid = 'cb-legacy-' + randomUUID().slice(0, 8);
    const res = await port.run(makeLegacyRequest({
      engine: 'codebuddy', sessionId: legacySid, cwd: dir, runId: 'run_real_1', accountId: 'cb-1',
    }));
    if (res.state !== 'done') throw new Error(`codebuddy legacySession.run failed: ${JSON.stringify(res)}`);
    const childEnv = JSON.parse(res.text!) as Record<string, string | number | null>;
    expect(childEnv.COSYEE_SESSION_ID).toBeNull();
    expect(childEnv.COSYEE_TASK_ID).toBe('run_real_1');
    expect(childEnv.COSYEE_BROWSER_CALLER).toBe(browserCallerOf('run_real_1'));
    expect(isSessionCaller(String(childEnv.COSYEE_BROWSER_CALLER))).toBe(false);

    // 同一会话第二次定时运行：换了新进程，进程内读到的是新任务号
    const again = await port.run(makeLegacyRequest({
      engine: 'codebuddy', sessionId: legacySid, cwd: dir, runId: 'run_real_2', accountId: 'cb-1',
    }));
    if (again.state !== 'done') throw new Error(`codebuddy 第二次运行失败: ${JSON.stringify(again)}`);
    const nextEnv = JSON.parse(again.text!) as Record<string, string | number | null>;
    expect(nextEnv.pid).not.toBe(childEnv.pid);
    expect(nextEnv.COSYEE_SESSION_ID).toBeNull();
    expect(nextEnv.COSYEE_TASK_ID).toBe('run_real_2');
    expect(nextEnv.COSYEE_BROWSER_CALLER).toBe(browserCallerOf('run_real_2'));

    // 2) automation（ACP 新建）-> 生产 CodeBuddy ACP 驱动 -> 真实子进程读取 process.env
    let autoSid = '';
    const autoRes = await executeAgent({
      kind: 'agent',
      backend: 'codebuddy',
      account: 'cb-1',
      cwd: dir,
      prompt: '检查环境',
      session: 'new',
    }, {
      id: 'auto_real_1',
      taskName: 'ACP定时任务',
      number: 1,
      signal: new AbortController().signal,
      onSession(id) { autoSid = id; },
    }, { registry: reg, toolkitCommand: 'cosyee' });
    expect(autoRes.status).toBe('ok');
    expect(autoSid).toBeTruthy();
    const autoEnv = JSON.parse(autoRes.output!) as Record<string, string | null>;
    expect(autoEnv.COSYEE_SESSION_ID).toBe(autoSid);
    expect(autoEnv.COSYEE_TASK_ID).toBeNull();
    expect(autoEnv.COSYEE_BROWSER_CALLER).toBe(browserCallerOf(autoSid));
    expect(isSessionCaller(autoEnv.COSYEE_BROWSER_CALLER!)).toBe(false);
  });

  it('checkTabPermission：旧定时接管、缺任务号委派与 automation 均不得接管用户页签；主会话仍可接管', () => {
    const legacyCaller = identityEnv(
      testSessionSpec('codex', 'delegate', { sessionId: 'sess-legacy-1', parent: { taskId: 'run_perm_1' } }),
    ).COSYEE_BROWSER_CALLER!;
    const fallbackCaller = identityEnv(
      testSessionSpec('codex', 'delegate', { sessionId: 'sess-no-task' }),
    ).COSYEE_BROWSER_CALLER!;
    const autoCaller = identityEnv(
      testSessionSpec('codex', 'automation', { sessionId: 'sess-auto-1' }),
    ).COSYEE_BROWSER_CALLER!;
    const chatCaller = identityEnv(
      testSessionSpec('codex', 'chat', { sessionId: 'sess-main-1' }),
    ).COSYEE_BROWSER_CALLER!;

    for (const c of [legacyCaller, fallbackCaller, autoCaller]) {
      expect(isSessionCaller(c)).toBe(false);
      const actor = callerInfoLikeManager(c);
      expect(actor.kind).toBe('delegate');
      const perm = checkTabPermission({ action: 'take', actor, tabOwner: userTab, paused: false, targetId: 'tab-u1' });
      expect(perm.allowed).toBe(false);
    }

    expect(chatCaller).toBe(sessionCallerOf('sess-main-1'));
    expect(isSessionCaller(chatCaller)).toBe(true);
    const mainActor = callerInfoLikeManager(chatCaller);
    expect(mainActor.kind).toBe('session');
    const mainPerm = checkTabPermission({ action: 'take', actor: mainActor, tabOwner: userTab, paused: false, targetId: 'tab-u1' });
    expect(mainPerm.allowed).toBe(true);
  });

  it('automation 新建与复用：全部非 Claude 引擎均用委派级 browserCallerOf(sessionId) 且保持 COSYEE_SESSION_ID', async () => {
    const cwd = await makeTempDir('cosyee-b1-auto-');
    const { reg, starts } = makeFakeRegistry(NON_CLAUDE, cwd);

    for (const backend of NON_CLAUDE) {
      let createdSid = '';
      const rNew = await executeAgent({
        kind: 'agent',
        backend,
        account: 'acc-1',
        cwd,
        prompt: '新建测试',
        session: 'new',
      }, {
        id: `auto-new-${backend}`,
        taskName: '定时测试',
        number: 1,
        signal: new AbortController().signal,
        onSession(id) { createdSid = id; },
      }, { registry: reg, toolkitCommand: 'cosyee' });
      expect(rNew.status).toBe('ok');
      expect(createdSid).toBeTruthy();

      const startNew = starts.at(-1)!;
      expect(startNew.spec.spec.origin.source).toBe('host');
      expect(startNew.env.COSYEE_SESSION_ID).toBe(createdSid);
      expect(startNew.env.COSYEE_TASK_ID).toBeUndefined();
      expect(startNew.env.COSYEE_BROWSER_CALLER).toBe(browserCallerOf(createdSid));
      expect(isSessionCaller(startNew.env.COSYEE_BROWSER_CALLER!)).toBe(false);

      const rReuse = await executeAgent({
        kind: 'agent',
        backend,
        account: 'acc-1',
        cwd,
        prompt: '复用测试',
        session: 'reuse',
        sessionId: createdSid,
      }, {
        id: `auto-reuse-${backend}`,
        taskName: '定时测试',
        number: 2,
        backendAccount: 'acc-1',
        signal: new AbortController().signal,
        onSession() {},
      }, { registry: reg, toolkitCommand: 'cosyee' });
      expect(rReuse.status).toBe('ok');

      const startReuse = starts.at(-1)!;
      expect(startReuse.spec.spec.origin.source).toBe('host');
      expect(startReuse.env.COSYEE_SESSION_ID).toBe(createdSid);
      expect(startReuse.env.COSYEE_TASK_ID).toBeUndefined();
      expect(startReuse.env.COSYEE_BROWSER_CALLER).toBe(browserCallerOf(createdSid));
      expect(isSessionCaller(startReuse.env.COSYEE_BROWSER_CALLER!)).toBe(false);
    }
  });

  it('已有父会话号的正常委派不被定时复用覆盖；无父会话的旧记录走通用代码也不得拿到会话级标识；分支续接被拒绝', async () => {
    const cwd = await makeTempDir('cosyee-b1-reuse-');
    const { reg, starts, manager } = makeFakeRegistry(['codex'], cwd);
    const dir = createDelegateBackends(reg, { owns: () => true });
    cleanups.push(() => dir.dispose());
    await dir.refresh();
    const backend = dir.byId('codex')!;
    const port = createLegacySessionPort({
      store: reg.store, manager, backendFor: id => dir.byId(id), pollMs: 5,
    });

    // 1) 新引擎正常委派（有父会话号和任务号）
    const created = await backend.run({
      cwd, cwdExplicit: true, prompt: '正常委派', signal: new AbortController().signal,
      parentSessionId: 'parent_1', taskId: 'dlg_norm_keep',
    });
    const sidOk = created.sessionId!;
    expect(reg.store.get(sidOk)?.parent).toEqual({ sessionId: 'parent_1', taskId: 'dlg_norm_keep' });
    expect(starts.at(-1)!.env).toEqual({
      COSYEE_SESSION_ID: 'parent_1',
      COSYEE_TASK_ID: 'dlg_norm_keep',
      COSYEE_BROWSER_CALLER: browserCallerOf('dlg_norm_keep'),
    });

    // 2) 定时不能接管已有父会话的委派。
    const before = starts.length;
    await port.run(makeLegacyRequest({ engine: 'codex', sessionId: sidOk, cwd, runId: 'run_later_9', accountId: 'acc-1' }));
    expect(reg.store.get(sidOk)?.parent).toEqual({ sessionId: 'parent_1', taskId: 'dlg_norm_keep' });
    expect(starts.at(-1)!.env).toEqual({
      COSYEE_SESSION_ID: 'parent_1',
      COSYEE_TASK_ID: 'dlg_norm_keep',
      COSYEE_BROWSER_CALLER: browserCallerOf('dlg_norm_keep'),
    });

    expect(starts).toHaveLength(before);
    // 3) 分支不能接管，原委派仍使用独立的浏览器标识。
    await expect(backend.run({
      cwd, cwdExplicit: true, prompt: '分支续接', signal: new AbortController().signal,
      sessionId: sidOk, accountId: 'acc-1', parentSessionId: 'parent_forked', taskId: 'dlg_norm_keep',
    })).rejects.toThrow('不存在');
    expect(starts).toHaveLength(before);
    const branchCaller = starts.at(-1)!.env.COSYEE_BROWSER_CALLER!;
    expect(branchCaller).toBe(browserCallerOf('dlg_norm_keep'));
    expect(isSessionCaller(branchCaller)).toBe(false);
    expect(checkTabPermission({
      action: 'take', actor: callerInfoLikeManager(branchCaller), tabOwner: userTab, paused: false, targetId: 'tab-u2',
    }).allowed).toBe(false);

    // 4) 新引擎无父会话的委派（不传 parentSessionId，仅传或都不传 taskId）：绝不退回会话级标识
    const orphan = await backend.run({
      cwd, cwdExplicit: true, prompt: '无父会话委派', signal: new AbortController().signal,
    });
    const orphanEnv = starts.at(-1)!.env;
    expect(orphanEnv.COSYEE_SESSION_ID).toBeUndefined();
    expect(orphanEnv.COSYEE_TASK_ID).toBeUndefined();
    expect(orphanEnv.COSYEE_BROWSER_CALLER).toBe(browserCallerOf(orphan.sessionId!));
    expect(isSessionCaller(orphanEnv.COSYEE_BROWSER_CALLER!)).toBe(false);
    // 5) 未写旧记录专用分支时，旧记录经通用代码（adopt 不带 parent）同样不得拿到会话级标识
    const oldSid = 'old-generic-' + randomUUID().slice(0, 8);
    const oldRes = await port.run(makeLegacyRequest({ engine: 'codex', sessionId: oldSid, cwd, runId: 'run_old_1', accountId: 'acc-1' }));
    expect(oldRes.state).toBe('done');
    const oldEnv = starts.at(-1)!.env;
    expect(oldEnv.COSYEE_SESSION_ID).toBeUndefined();
    expect(oldEnv.COSYEE_TASK_ID).toBe('run_old_1');
    expect(oldEnv.COSYEE_BROWSER_CALLER).toBe(browserCallerOf('run_old_1'));
    expect(isSessionCaller(oldEnv.COSYEE_BROWSER_CALLER!)).toBe(false);
    expect(checkTabPermission({
      action: 'take', actor: callerInfoLikeManager(oldEnv.COSYEE_BROWSER_CALLER!), tabOwner: userTab, paused: false, targetId: 'tab-u4',
    }).allowed).toBe(false);
  });

  it('列表与筛选能处理缺失父会话号的记录；普通委派身份不变；Pi 主会话剥离旧身份仍成立', async () => {
    const cwd = await makeTempDir('cosyee-b1-list-');
    const { reg, starts, manager } = makeFakeRegistry(['codex'], cwd);
    const dir = createDelegateBackends(reg, { owns: () => true });
    cleanups.push(() => dir.dispose());
    await dir.refresh();
    const backend = dir.byId('codex')!;
    const port = createLegacySessionPort({
      store: reg.store, manager, backendFor: id => dir.byId(id), pollMs: 5,
    });

    // 无父会话号的旧定时接管记录
    const sidNoParent = 'list-no-parent-' + randomUUID().slice(0, 8);
    await port.run(makeLegacyRequest({ engine: 'codex', sessionId: sidNoParent, cwd, runId: 'run_list_1', accountId: 'acc-1' }));

    // 普通委派（带父会话号和任务号）
    const normalRes = await backend.run({
      cwd, cwdExplicit: true, prompt: '普通委派', signal: new AbortController().signal,
      parentSessionId: 'main-p1', taskId: 'dlg_norm_1',
    });
    expect(starts.at(-1)!.env).toEqual({
      COSYEE_SESSION_ID: 'main-p1',
      COSYEE_TASK_ID: 'dlg_norm_1',
      COSYEE_BROWSER_CALLER: browserCallerOf('dlg_norm_1'),
    });

    // 列表与按 parentId 筛选
    const all = await reg.sessions();
    expect(all.some(s => s.sessionId === sidNoParent && s.parent?.sessionId === undefined && s.parent?.taskId === 'run_list_1')).toBe(true);
    const filtered = await reg.sessions({ parentId: 'main-p1' });
    expect(filtered.map(s => s.sessionId)).toEqual([normalRes.sessionId]);

    // Pi 主会话剥离宿主继承来的旧身份，且归属核对不放松
    vi.stubEnv('COSYEE_SESSION_ID', 'stale-host');
    vi.stubEnv('COSYEE_TASK_ID', 'stale-task');
    vi.stubEnv('COSYEE_BROWSER_CALLER', 'stale-caller');
    const piMain = piEnvironment(
      id => id === 'pi-a' ? { dir: cwd, command: process.execPath, args: ['pi.js'] } : undefined,
      id => id === 'main-pi' ? { accountId: 'pi-a', cwd } : undefined,
      process.execPath,
      ['pi.js', '--mode', 'rpc'],
      { cwd, env: { COSYEE_SESSION_ID: 'main-pi', COSYEE_PI_PIPE: 'pipe', PI_CODING_AGENT_DIR: cwd } },
    );
    expect(piMain.COSYEE_SESSION_ID).toBe('main-pi');
    expect(piMain.COSYEE_TASK_ID).toBeUndefined();
    expect(piMain.COSYEE_BROWSER_CALLER).toBeUndefined();
    expect(() => piEnvironment(
      id => id === 'pi-a' ? { dir: cwd, command: process.execPath, args: ['pi.js'] } : undefined,
      id => id === 'main-pi' ? { accountId: 'pi-a', cwd } : undefined,
      process.execPath,
      ['pi.js', '--mode', 'rpc'],
      { cwd, env: { COSYEE_SESSION_ID: 'wrong-id', COSYEE_PI_PIPE: 'pipe', PI_CODING_AGENT_DIR: cwd } },
    )).toThrow('Pi 启动归属不符');
  });
});
