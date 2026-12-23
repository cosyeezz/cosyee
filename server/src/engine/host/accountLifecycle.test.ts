// 使用临时账号库（StateStore + Accounts + account-purge）和真实合成 CLI 子进程，
// 验证新引擎在「同一账号被占用」「启动失败」「强杀进程」三种情况下的行为与资源清理。
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { REQUIRED_CAPS, type AccountRef, type EngineEvent } from '@cosyee/shared';
import { Accounts, DEFAULT_ID } from '../../accounts/index.js';
import { accountUseCount, acquireAccountUse } from '../../accounts/account-purge.js';
import { setActiveConfigDir } from '../../paths.js';
import { StateStore } from '../../workspaces.js';
import {
  fault,
  type DriverEvent,
  type DriverSession,
  type DriverStart,
  type EngineAdapter,
} from '../contract.js';
import type { RuntimeRegistry } from '../runtime/index.js';
import { createHostTestRegistry } from '../runtime/testing.js';

// 轻量合成 CLI：启动时记录 PID；若存在 boot-fail 标记则非零退出；否则按 JSON 行回显输入
const syntheticCli = String.raw`
const fs = require('fs'), path = require('path');
const root = process.env.COSYEE_TEST_ROOT;
if (root) {
  fs.appendFileSync(path.join(root, 'pids.jsonl'), JSON.stringify({ pid: process.pid }) + '\n');
}
if (root && fs.existsSync(path.join(root, 'boot-fail'))) {
  process.stderr.write('synthetic boot failure\n');
  process.exit(17);
}
process.stdout.write(JSON.stringify({ type: 'ready', pid: process.pid }) + '\n');
let buf = '';
process.stdin.on('data', chunk => {
  buf += chunk;
  for (let i; (i = buf.indexOf('\n')) >= 0;) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'prompt') {
      process.stdout.write(JSON.stringify({
        type: 'reply',
        turnId: msg.turnId,
        text: 'echo:' + msg.text,
      }) + '\n');
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`;

let tmp: string;
let base: string;
let root: string;
let cwd: string;
let cliScript: string;
const saved: Record<string, string | undefined> = {};
const cleanups: Array<() => Promise<void> | void> = [];

function writeJson(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
}

function writeLogin(dir: string, uuid: string, name: string) {
  writeJson(path.join(dir, '.credentials.json'), {
    claudeAiOauth: { accessToken: 'tok', refreshToken: 'ref', subscriptionType: 'pro' },
  });
  writeJson(path.join(dir, '.claude.json'), {
    oauthAccount: { accountUuid: uuid, displayName: name, emailAddress: `${name}@x.test` },
  });
}

function readPids(): number[] {
  const file = path.join(tmp, 'pids.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(l => (JSON.parse(l) as { pid: number }).pid);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(fn: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise(r => setTimeout(r, 15));
  }
  throw new Error('等待超时');
}

function createSyntheticAdapter(accounts: Accounts): EngineAdapter {
  const spawned = new Set<ChildProcess>();

  function startProcess(spec: DriverStart, emit: (e: DriverEvent) => void): Promise<DriverSession> {
    return new Promise((resolve, reject) => {
      const child = nodeSpawn(process.execPath, [cliScript], {
        cwd: spec.cwd,
        env: { ...process.env, COSYEE_TEST_ROOT: tmp },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      spawned.add(child);
      const native = spec.native ?? { kind: 'synthetic', id: randomUUID() };
      let ready = false;
      let closing = false;
      let exited = false;
      let activeTurn: string | undefined;
      let buf = '';
      let stderr = '';

      const exitDone = new Promise<void>(r => {
        child.once('close', (code, signal) => {
          spawned.delete(child);
          exited = true;
          if (!ready) {
            reject(fault('ENGINE_UNAVAILABLE', `合成 CLI 启动失败: code=${code} signal=${signal} ${stderr.trim()}`));
            r();
            return;
          }
          if (activeTurn) {
            activeTurn = undefined;
            emit({
              kind: 'turn.end',
              data: { outcome: 'error', error: fault('PROCESS_CRASHED', '合成 CLI 意外退出').error },
            });
          }
          emit({
            kind: 'exit',
            data: {
              reason: closing ? 'closed' : 'crashed',
              ...(closing ? {} : { error: fault('PROCESS_CRASHED', `进程被终止: code=${code} signal=${signal}`).error }),
            },
          });
          r();
        });
      });

      child.stderr?.on('data', chunk => {
        stderr += String(chunk);
      });

      child.stdout?.on('data', chunk => {
        buf += String(chunk);
        for (let i; (i = buf.indexOf('\n')) >= 0;) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as { type: string; turnId?: string; text?: string };
          if (msg.type === 'ready' && !ready) {
            ready = true;
            const session: DriverSession = {
              native,
              async inventory() {
                return { tools: [], mcp: [] };
              },
              async prompt(turn) {
                activeTurn = turn.turnId;
                const text = turn.messages
                  .flatMap(m => m.content)
                  .map(c => (c.type === 'text' ? c.text : ''))
                  .join('');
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
                child.stdin?.write(JSON.stringify({ type: 'prompt', turnId: turn.turnId, text }) + '\n');
              },
              async interrupt() {
                if (!activeTurn) return;
                activeTurn = undefined;
                emit({ kind: 'turn.end', data: { outcome: 'interrupted' } });
              },
              async reply() {
                return { ok: true };
              },
              async configure() { return {}; },
              async close() {
                closing = true;
                try { child.stdin?.end(); } catch { /* ignore */ }
                if (!exited && child.exitCode === null) {
                  try { child.kill('SIGKILL'); } catch { /* ignore */ }
                }
                await exitDone;
              },
            };
            resolve(session);
          } else if (msg.type === 'reply' && activeTurn === msg.turnId) {
            activeTurn = undefined;
            emit({
              kind: 'message',
              data: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: msg.text ?? '' }] } },
            });
            emit({ kind: 'turn.end', data: { outcome: 'ok', text: msg.text ?? '' } });
          }
        }
      });
    });
  }

  return {
    type: 'claude',
    label: '合成测试驱动',
    icon: 'test',
    history: 'runtime',
    capabilities: REQUIRED_CAPS.map(id => ({ id, version: 1 })),
    async accounts() {
      return [
        { ref: { machine: 'local', type: 'claude', accountId: DEFAULT_ID }, label: 'Main', state: 'ready' as const, isDefault: true },
        { ref: { machine: 'local', type: 'claude', accountId: 'ww01' }, label: 'Worker', state: 'ready' as const, isDefault: false },
      ];
    },
    async defaultAccount() {
      return accounts.activeId();
    },
    async site(accountId) {
      return { home: accountId === DEFAULT_ID ? base : path.join(root, accountId), env: {}, mounts: [] };
    },
    async guestInstall() {
      throw fault('UNSUPPORTED', '不安装测试驱动');
    },
    async createDriver() {
      return {
        async probe() {
          return { available: true, cliVersion: '2.1.351' };
        },
        async models() {
          return [{ id: 'sonnet', label: 'Sonnet', images: false, efforts: [], isDefault: true }];
        },
        async inventory() {
          return { tools: [], mcp: [] };
        },
        async start(spec, emit) {
          return startProcess(spec, emit);
        },
        async release() {},
        async dispose() {
          for (const child of spawned) {
            if (child.exitCode === null) {
              try { child.kill('SIGKILL'); } catch { /* ignore */ }
            }
          }
          spawned.clear();
        },
      };
    },
  };
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-acct-life-'));
  base = path.join(tmp, 'claude');
  root = path.join(tmp, 'accounts');
  cwd = path.join(tmp, 'work');
  fs.mkdirSync(base, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  cliScript = path.join(tmp, 'fake-cli.cjs');
  fs.writeFileSync(cliScript, syntheticCli);
  for (const k of ['CLAUDE_CONFIG_DIR', 'COSYEE_ACCOUNTS_DIR', 'COSYEE_SUBAGENT_ACCOUNTS_DIR', 'COSYEE_TEST_ROOT']) {
    saved[k] = process.env[k];
  }
  process.env.CLAUDE_CONFIG_DIR = base;
  process.env.COSYEE_ACCOUNTS_DIR = root;
  process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR = path.join(tmp, 'subagents');
  process.env.COSYEE_TEST_ROOT = tmp;
  setActiveConfigDir(null);
});

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
  // 确认本例拉起过的合成 CLI 全部退出
  for (const pid of readPids()) {
    if (alive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
    }
  }
  setActiveConfigDir(null);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  expect(path.dirname(tmp)).toBe(os.tmpdir());
  expect(path.basename(tmp)).toMatch(/^cosyee-acct-life-/);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function setupHarness() {
  writeLogin(base, 'u-default', 'Main');
  const wDir = path.join(root, 'ww01');
  writeLogin(wDir, 'u-worker', 'Worker');
  const stateFile = path.join(tmp, 'state.json');
  writeJson(stateFile, {
    accounts: {
      list: [{ id: 'ww01', dir: wDir, label: 'Worker', createdAt: 1 }],
      active: null,
      sessions: {},
    },
  });
  const store = new StateStore(stateFile, { file: stateFile + '.sqlite' });
  cleanups.push(async () => {
    try { await store.idle(); } finally { store.closeAccounts(); }
  });

  let registry!: RuntimeRegistry;
  let denyLease = false;
  const claudeRef = (accountId: string): AccountRef => ({ machine: 'local', type: 'claude', accountId });
  const useKeyOf = (id: string) => ({ family: 'claude' as const, id });
  const countProcesses = (id: string) =>
    registry ? registry.gate.holders(claudeRef(id)).filter(h => h.sessionId !== undefined).length : 0;

  const accounts = new Accounts({
    store,
    running: (id?: string) => (id ? countProcesses(id) : countProcesses(DEFAULT_ID) + countProcesses('ww01')),
    processes: (id: string) => countProcesses(id),
    stop: async () => {},
    onChanged: () => {},
  });
  cleanups.push(() => accounts.dispose());

  const adapter = createSyntheticAdapter(accounts);
  const events: Array<{ sessionId: string; event: EngineEvent }> = [];
  registry = createHostTestRegistry([adapter], {
    database: ':memory:',
    mcp: [],
    acquireSessionUse: (ref) => {
      if (denyLease) return null;
      return acquireAccountUse(store.accountDb, useKeyOf(ref.accountId));
    },
  });
  cleanups.push(() => registry.dispose());

  return {
    store,
    accounts,
    registry,
    claudeRef,
    useKeyOf,
    events,
    setDenyLease(v: boolean) { denyLease = v; },
    subscribe(session: { sessionId: string; events(after?: unknown, o?: { signal?: AbortSignal }): AsyncIterable<EngineEvent> }) {
      const ac = new AbortController();
      cleanups.push(() => ac.abort());
      void (async () => {
        try {
          for await (const event of session.events(undefined, { signal: ac.signal })) {
            events.push({ sessionId: session.sessionId, event });
          }
        } catch {
          // 取消订阅时正常结束
        }
      })();
    },
    async waitTurnEnd(sessionId: string, nth = 1) {
      await waitFor(() => events.filter(e => e.sessionId === sessionId && e.event.kind === 'turn.end').length >= nth);
      return events.filter(e => e.sessionId === sessionId && e.event.kind === 'turn.end')[nth - 1]!.event;
    },
  };
}

describe('新引擎账号占用、启动失败与强杀进程', () => {
  it('同一账号被占用：排他维护等待与取消、多会话计数以及租约拒绝不泄漏', async () => {
    const h = setupHarness();
    const engine = await h.registry.get('claude');
    const ref = h.claudeRef('ww01');
    const useKey = h.useKeyOf('ww01');

    // 1. 同一账号可并发开两个会话，引用计数与 gate 持有者均为 2
    const s1 = await engine.open({ cwd, account: ref });
    h.subscribe(s1);
    await s1.send({ messageId: 'm1', content: [{ type: 'text', text: 'hi-1' }] });
    const end1 = await h.waitTurnEnd(s1.sessionId, 1);
    expect(end1.kind === 'turn.end' && end1.data.text).toBe('echo:hi-1');
    expect(accountUseCount(h.store.accountDb, useKey)).toBe(1);
    expect(h.registry.gate.holders(ref)).toHaveLength(1);

    const s2 = await engine.open({ cwd, account: ref });
    h.subscribe(s2);
    await s2.send({ messageId: 'm2', content: [{ type: 'text', text: 'hi-2' }] });
    const end2 = await h.waitTurnEnd(s2.sessionId, 1);
    expect(end2.kind === 'turn.end' && end2.data.text).toBe('echo:hi-2');
    expect(accountUseCount(h.store.accountDb, useKey)).toBe(2);
    expect(h.registry.gate.holders(ref)).toHaveLength(2);

    // 2. 发起排他维护：主动排空两个会话后进入回调；排他持有期间新进入请求会阻塞，取消则报 CANCELLED
    let releaseExclusive!: () => void;
    const exclusiveHeld = new Promise<void>(r => { releaseExclusive = r; });
    let enteredExclusive!: () => void;
    const exclusiveEntered = new Promise<void>(r => { enteredExclusive = r; });

    const exclusiveDone = h.registry.gate.exclusive(ref, '清理维护', async () => {
      expect(accountUseCount(h.store.accountDb, useKey)).toBe(0);
      expect(h.registry.gate.holders(ref)).toHaveLength(0);
      enteredExclusive();
      await exclusiveHeld;
      return 'done';
    });

    await exclusiveEntered;
    const cancelCtrl = new AbortController();
    const blockedEnter = h.registry.gate.enter(ref, { label: '新请求', stop: async () => {} }, cancelCtrl.signal);
    await new Promise(r => setTimeout(r, 30));
    cancelCtrl.abort();
    await expect(blockedEnter).rejects.toMatchObject({ code: 'CANCELLED' });

    releaseExclusive();
    await expect(exclusiveDone).resolves.toBe('done');
    expect(accountUseCount(h.store.accountDb, useKey)).toBe(0);
    expect(h.registry.gate.holders(ref)).toHaveLength(0);
    await s1.close();
    await s2.close();

    // 5. 外部清理占住账号导致租约返回 null 时，启动拒绝报 ACCOUNT_UNAVAILABLE 且不泄漏占用
    h.setDenyLease(true);
    const s3 = await engine.open({ cwd, account: ref });
    await expect(s3.send({ messageId: 'm3', content: [{ type: 'text', text: 'blocked' }] }))
      .rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
    expect(accountUseCount(h.store.accountDb, useKey)).toBe(0);
    expect(h.registry.gate.holders(ref)).toHaveLength(0);
    await s3.close();
  });

  it('合成 CLI 启动失败：上报 ENGINE_UNAVAILABLE、释放账号占用且后续可恢复', async () => {
    const h = setupHarness();
    const engine = await h.registry.get('claude');
    const ref = h.claudeRef('ww01');
    const useKey = h.useKeyOf('ww01');
    const marker = path.join(tmp, 'boot-fail');
    fs.writeFileSync(marker, '1');

    const s1 = await engine.open({ cwd, account: ref });
    await expect(s1.send({ messageId: 'm1', content: [{ type: 'text', text: 'boom' }] }))
      .rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    // 启动失败后必须释放 gate 持有者与账号库引用计数
    expect(accountUseCount(h.store.accountDb, useKey)).toBe(0);
    expect(h.registry.gate.holders(ref)).toHaveLength(0);
    await s1.close();

    // 移除故障标记后，同一账号重新启动并正常完成一轮对话
    fs.unlinkSync(marker);
    const s2 = await engine.open({ cwd, account: ref });
    h.subscribe(s2);
    await s2.send({ messageId: 'm2', content: [{ type: 'text', text: 'recover' }] });
    const end = await h.waitTurnEnd(s2.sessionId, 1);
    expect(end.kind === 'turn.end' && end.data.text).toBe('echo:recover');
    await s2.close();
    expect(accountUseCount(h.store.accountDb, useKey)).toBe(0);
  });

  it('外部强杀进程：触发 exited、释放账号占用，同一会话可重新拉起新进程续跑', async () => {
    const h = setupHarness();
    const engine = await h.registry.get('claude');
    const ref = h.claudeRef('ww01');
    const useKey = h.useKeyOf('ww01');

    const s = await engine.open({ cwd, account: ref });
    h.subscribe(s);
    await s.send({ messageId: 'm1', content: [{ type: 'text', text: 'before-kill' }] });
    const end1 = await h.waitTurnEnd(s.sessionId, 1);
    expect(end1.kind === 'turn.end' && end1.data.text).toBe('echo:before-kill');

    const pidsBefore = readPids();
    expect(pidsBefore).toHaveLength(1);
    const firstPid = pidsBefore[0]!;
    expect(alive(firstPid)).toBe(true);
    expect(accountUseCount(h.store.accountDb, useKey)).toBe(1);

    // 外部 SIGKILL 强杀子进程
    process.kill(firstPid, 'SIGKILL');
    await waitFor(() =>
      h.events.some(e => e.sessionId === s.sessionId && e.event.kind === 'closed' && e.event.data.reason === 'crashed'));
    await waitFor(() => !alive(firstPid));
    await waitFor(() => accountUseCount(h.store.accountDb, useKey) === 0);
    expect(h.registry.gate.holders(ref)).toHaveLength(0);

    // 同一会话再发消息，应自动拉起新的合成 CLI 进程并完成对话
    await s.send({ messageId: 'm2', content: [{ type: 'text', text: 'after-kill' }] });
    const end2 = await h.waitTurnEnd(s.sessionId, 2);
    expect(end2.kind === 'turn.end' && end2.data.text).toBe('echo:after-kill');

    const pidsAfter = readPids();
    expect(pidsAfter).toHaveLength(2);
    expect(pidsAfter[1]).not.toBe(firstPid);
    expect(accountUseCount(h.store.accountDb, useKey)).toBe(1);

    await s.close();
    await waitFor(() => !alive(pidsAfter[1]!));
    expect(accountUseCount(h.store.accountDb, useKey)).toBe(0);
  });
});
