import { fileAccountSites } from '../host/claudeAccounts.js';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ENGINE_CONTRACT_VERSION, type AccountRef, type EngineTurnEnd } from '@cosyee/shared';
import { FakeCli } from '../adapters/acp/fake.js';
import { FakeClaude } from '../adapters/claude/fake.js';
import { createClaudeAdapter } from '../adapters/claude/index.js';
import { scriptedCli } from '../adapters/codex/common/conformance.js';
import { CodexPool } from '../adapters/codex/pool.js';
import type { EngineSession } from '../contract.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { missingRequiredCapabilities } from './capabilities.js';
import { createConformanceDir, type ModelRequest, type ScriptStep } from './fixture.js';
import { createUnseenAdapter } from './unseen.js';

const types = ['claude', 'codex', 'agy', 'pi', 'codebuddy', 'dsh', 'kirocli', 'unseen'] as const;
const machine = 'local';

interface Conversation {
  type: typeof types[number];
  account: AccountRef;
  session: EngineSession;
  cli?: { scripts: ScriptStep[][]; requests: ModelRequest[] };
  history: unknown[];
}

// 某个引擎失败时也等同批操作结束，再由外层统一释放注册中心。
async function together<T>(operations: Promise<T>[]) {
  return (await Promise.allSettled(operations)).map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

// 共同发起后才放行首轮，防止仅靠顺序执行也能通过。按每个会话自己的游标取回结果。
async function round(rows: Conversation[], n: number, release?: () => void) {
  const turns = await together(rows.map(async row => {
    const { type, cli, session } = row;
    const { epoch, lastSeq } = await session.info();
    const messageId = randomUUID();
    const text = `问题-${type}-${n}`;
    const answer = cli ? `回答-${type}-${n}` : '回声:' + text;
    if (cli) {
      const steps: ScriptStep[] = [{ kind: 'text', text: answer }];
      if (release) steps.unshift({ kind: 'gate', id: 'parallel' });
      cli.scripts.push(steps);
    }
    const sent = await session.send({ messageId, content: [{ type: 'text', text }] });
    expect(sent, type).toMatchObject({ state: 'started', turnId: expect.any(String) });
    return { ...row, cursor: { epoch, seq: lastSeq }, messageId, text, answer, turnId: sent.turnId };
  }));
  if (release) {
    for (const { type, cli, session, turnId } of turns) {
      if (cli) expect(session.state().turn?.turnId, type).toBe(turnId);
    }
    release();
  }
  await together(turns.map(async turn => {
    const { type, cli, session, history, cursor, messageId, text, answer, turnId } = turn;
    let end: EngineTurnEnd | undefined;
    for await (const event of session.events(cursor, { signal: AbortSignal.timeout(5000) })) {
      expect(event.sessionId, type).toBe(session.sessionId);
      if (event.kind === 'turn.end') {
        expect(event.turnId, type).toBe(turnId);
        end = event.data;
        break;
      }
    }
    expect(end, type).toMatchObject({ outcome: 'ok', text: answer });
    if (cli) {
      expect(cli.requests, type).toHaveLength(n);
      expect(cli.requests[n - 1].messages, type).toMatchObject([{ messageId, content: [{ text }] }]);
    }
    // Claude 保留原生消息块，其余由 runtime 写入文本历史。
    const content = type === 'claude' ? [{ type: 'text', text }] : text;
    history.push(
      { type: 'user', uuid: messageId, message: { content } },
      { type: 'assistant', message: { content: [{ type: 'text', text: answer }] } },
    );
    expect((await session.history({ turns: 'all' })).entries, type).toMatchObject(history);
  }));
}

async function exercise(cwd: string) {
  const workRoot = path.join(cwd, 'drivers');
  const baseHome = path.join(cwd, 'claude');
  await mkdir(workRoot);
  await mkdir(baseHome);
  // 七个账号故意同名，目录各自独立。只按 accountId 缓存驱动或查账号会串线。
  const claude = new FakeClaude(baseHome);
  const adapter = createClaudeAdapter({ ...fileAccountSites(),
    machine, baseHome, version: async () => '2.1.351',
    accounts: {
      listAsync: async () => ({ list: [{ id: 'a', label: 'A', name: null, plan: null,
        active: true, isDefault: true, loggedIn: true, disabled: false }] }),
      dirFor: id => id === 'a' ? baseHome : undefined,
      activeId: () => 'a', subagentClaudeId: () => 'a',
      sessionAccountState: () => ({ id: 'a', missing: false }),
    },
  });
  const codex = await scriptedCli('codex', path.join(cwd, 'codex'));
  const agy = await scriptedCli('agy', path.join(cwd, 'agy'));
  const pi = new FakeCli('pi'), codebuddy = new FakeCli('codebuddy');
  const dsh = new FakeCli('dsh'), kirocli = new FakeCli('kirocli');
  const acp = [pi, codebuddy, dsh, kirocli];
  const clients = { claude, codex, agy, pi, codebuddy, dsh, kirocli };
  const unseen = createUnseenAdapter();
  const adapters = [adapter, codex.adapter, agy.adapter, ...acp.map(f => f.adapter), unseen.adapter];
  const registry = createHostTestRegistry(adapters, {
    machine, workRoot, skills: [], mcp: [],
    async fetch() { throw new Error('禁止联网'); },
    spawn(command, args, options) {
      if (command === 'fake-claude') return claude.spawn(command, args, options);
      if (command === 'fake-codex') return codex.spawn(command, args, options);
      if (command === 'fake-agy') return agy.spawn(command, args, options);
      const cli = acp.find(f => command === process.execPath && args[0] === 'fake-' + f.type);
      if (!cli) throw new Error('未注册的测试命令');
      return cli.ctx.spawn(command, args, options);
    },
  });
  const release = () => {
    claude.wait('parallel').release();
    for (const f of [codex, agy, ...acp]) f.gate('parallel').release();
  };
  const homes = new Set<string>();
  const rows: Conversation[] = [];
  try {
    const catalog = await registry.list(machine);
    expect(catalog.map(d => d.type).sort()).toEqual([...types].sort());
    await expect(registry.get('not-registered', machine).then(e => e.type))
      .rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    for (const type of types) {
      const engine = await registry.get(type, machine);
      const description = await engine.describe();
      expect(description, type).toMatchObject({ type, machine, available: true, contractVersion: ENGINE_CONTRACT_VERSION });
      expect(catalog.find(d => d.type === type), type).toEqual(description);
      expect(description.capabilities, type).toEqual(adapters.find(a => a.type === type)!.capabilities);
      expect(missingRequiredCapabilities(description.capabilities), type).toEqual([]);

      const accounts = await engine.accounts();
      const account = { machine, type, accountId: type === 'unseen' ? 'one' : 'a' };
      expect(accounts.filter(a => a.isDefault && a.state === 'ready').map(a => a.ref), type).toEqual([account]);
      for (const a of accounts) expect(a.ref, type).toMatchObject({ machine, type });
      const foreign = { ...account, type: type === 'claude' ? 'codex' : 'claude' };
      await expect(engine.open({ cwd, account: foreign }).then(s => s.info()), type)
        .rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });
      const session = await engine.open({ cwd, account });
      expect((await session.info()).account, type).toEqual(account);
      const site = (await registry.placement.driver(account)).account;
      const home = type === 'unseen' ? cwd : type === 'claude' ? baseHome : clients[type].home;
      expect(site.home, type).toBe(home);
      homes.add(site.home);
      rows.push({ type, session, account, cli: type === 'unseen' ? undefined : clients[type], history: [] });
    }
    expect(homes.size).toBe(types.length);
    expect(new Set(rows.map(r => r.session.sessionId)).size).toBe(types.length);
    await round(rows, 1, release);
    expect(unseen.starts.map(s => s.sessionId)).toEqual([rows.find(r => r.type === 'unseen')!.session.sessionId]);

    // 按 ID 回查会话，再核对账号变更只影响本引擎，不能波及其他引擎的同名账号。
    for (const { type, session, account } of rows) {
      const { sessionId } = session;
      const linked = await registry.session(sessionId);
      expect(await linked.info(), type).toMatchObject({ sessionId, account });
      const affected = await registry.byAccounts([account]);
      expect(affected, type).toMatchObject([{ effect: 'stop', sessionId, type, accountId: account.accountId }]);
    }

    await registry.registrations.get('codex')!();
    const removed = rows.find(r => r.type === 'codex')!;
    const remaining = rows.filter(r => r !== removed);
    expect((await registry.list()).map(d => d.type).sort()).toEqual(remaining.map(r => r.type).sort());
    await expect(registry.get('codex')).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    await expect(removed.session.info()).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    expect(registry.gate.holders(removed.account)).toEqual([]);
    codex.assertStopped();
    for (const { type, session, account } of remaining) {
      const live = await registry.sessions({ type, live: true });
      expect(live.map(s => [s.sessionId, s.account]), type).toEqual([[session.sessionId, account]]);
    }
    await round(remaining, 2);
  } finally {
    release();
    await registry.dispose();
  }
  await expect(registry.list()).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  for (const { type, session, account } of rows) {
    await expect(session.info(), type).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    expect(registry.gate.holders(account), type).toEqual([]);
  }
  expect(await readdir(workRoot)).toEqual([]);
  expect(claude.processes.every(p => p.stopped)).toBe(true);
  codex.assertStopped();
  agy.assertStopped();
  for (const cli of acp) {
    expect(cli.errors, cli.type).toEqual([]);
    expect(cli.children.every(c => c.ended && c.sockets.every(s => s.destroyed)), cli.type).toBe(true);
  }
}

it('同一注册中心的七种适配器和陌生引擎并行对话，账号、历史及注销相互隔离', async () => {
  const { cwd, cleanup } = await createConformanceDir();
  try {
    // FakeCli 在系统临时目录下建账号，让它们随本例一起回收。
    for (const key of ['TEMP', 'TMP', 'TMPDIR', 'COSYEE_HOME']) vi.stubEnv(key, cwd);
    vi.stubEnv('COSYEE_CLAUDE', 'fake-claude');
    expect(tmpdir()).toBe(cwd);
    await exercise(cwd);
  } finally {
    vi.unstubAllEnvs();
    await cleanup();
  }
});

describe('Codex 停止契约', () => {
  async function withCli(run: (cli: Awaited<ReturnType<typeof scriptedCli>>, cwd: string) => Promise<void>) {
    const { cwd, cleanup } = await createConformanceDir();
    try {
      const cli = await scriptedCli('codex', cwd);
      await run(cli, cwd);
      cli.assertStopped();
    } finally {
      await cleanup();
    }
  }

  it('启动即停时，已订阅的退出回调先于 stop 返回', () => withCli(async cli => {
    const proc = cli.spawn('fake-codex', []);
    const order: string[] = [];
    const observed = proc.exited.then(status => {
      order.push('exited');
      return status;
    });
    await proc.stop();
    order.push('stop');
    await expect(observed).resolves.toEqual({ code: 0, signal: null });
    expect(order).toEqual(['exited', 'stop']);
  }));

  it.each(['正常关闭', '提前返回', '停止被拒绝'] as const)('池内交互后%s', mode => withCli(async (cli, cwd) => {
    const pool = new CodexPool({
      machine, workDir: cwd, platform: process.platform, cli: { command: 'fake-codex', version: '0.177.1' },
      spawn: cli.spawn, log: vi.fn(),
      host: { async call() { return []; }, async api() { throw Error(); }, async callTool() { throw Error(); } },
      async fetch() { throw Error('禁止联网'); },
    });
    try {
      const lease = await pool.acquire({ accountId: 'a', home: cli.home, env: {} }, cwd, 'delegate');
      const { proc } = lease.rpc;
      await expect(lease.rpc.call('account/read', {})).resolves.toEqual({ account: { type: 'chatgpt' } });
      if (mode === '正常关闭') {
        await expect(lease.release(true)).resolves.toBeUndefined();
        expect(cli.processes.has(proc.pid)).toBe(false);
        return;
      }

      // 只替换底层停止结果。保留原退出信号，让池自己判断能否解除归属。
      const failure = new Error('模拟停止失败');
      const stop = vi.spyOn(proc, 'stop');
      if (mode === '提前返回') stop.mockResolvedValue(undefined);
      else stop.mockRejectedValue(failure);
      const rejected = (task: Promise<unknown>) => mode === '提前返回'
        ? expect(task).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE', message: 'Codex 进程退出未确认' })
        : expect(task).rejects.toBe(failure);
      try {
        await rejected(lease.release(true));
        await rejected(pool.release());
        expect(stop).toHaveBeenCalledTimes(1);
        expect(cli.processes.has(proc.pid)).toBe(true);
      } finally {
        stop.mockRestore();
        await proc.stop();
      }
    } finally {
      await expect(pool.release()).resolves.toBeUndefined();
    }
  }));
});
