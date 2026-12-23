// 主会话消息队列持久化单测：
// 覆盖 QueueStore 原子写与空删、Runner pending/started/completed/撤回流转、CompactFlow held 并入与去重、
// 排空开关（held: 'restart' 不写 stdin）、重启恢复（started 丢弃、pending/held 顺序、与续接合成一轮、无续接订阅投递）、
// 订阅快照带持久化队列、forgetSession 删除队列文件。
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContextUsage, QueueItem, ServerMsg, SessionConfig } from '@cosyee/shared';
import { type Client, Manager } from './claude/manager.js';
import { QueueStore, toQueueItems } from './claude/queueStore.js';
import { Runner } from './claude/runner.js';
import { Sessions } from './sessions.js';
import { DotState } from './state.js';
import { StateStore } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';

const SID1 = '11111111-1111-4111-8111-111111111111';
const SID2 = '22222222-2222-4222-8222-222222222222';
const CFG: SessionConfig = { model: 'sonnet', effort: 'medium' };

/**
 * 可控假 CLI：
 * - 收到第一条消息后默认保持运行中（发 init + assistant，不发 result），以便测试运行中排队、lifecycle、cancel_async_message；
 * - 若消息文本含 `AUTO_FINISH`，立即回 assistant + result；
 * - 若收到 `/compact`，发 status: compacting 并挂起，等测试通过 handleMessage 推进；
 * - 收到 cancel_async_message 回 cancelled: true。
 */
const FAKE_CLI = String.raw`
const fs = require('fs');
const logFile = process.env.FAKE_LOG;
let buf = '';

function out(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    let m;
    try { m = JSON.parse(line); } catch { continue; }

    if (m.type === 'control_request') {
      const sub = m.request.subtype;
      if (sub === 'cancel_async_message') {
        fs.appendFileSync(logFile, 'CANCEL ' + JSON.stringify({ uuid: m.request.message_uuid }) + '\n');
        out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { cancelled: true } } });
        continue;
      }
      let body = {};
      if (sub === 'get_context_usage') body = { categories: [], totalTokens: 1000, maxTokens: 200000, percentage: 1 };
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: body } });
      continue;
    }

    if (m.type !== 'user') continue;
    const rawContent = m.message && m.message.content;
    const text = typeof rawContent === 'string'
      ? rawContent
      : Array.isArray(rawContent)
        ? rawContent.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('')
        : '';
    fs.appendFileSync(logFile, 'USER ' + JSON.stringify({ uuid: m.uuid || '', text, priority: m.priority || null }) + '\n');
    out({ type: 'system', subtype: 'init', tools: ['Bash', 'Read'] });

    if (text.startsWith('/compact')) {
      out({ type: 'system', subtype: 'status', status: 'compacting' });
      continue;
    }

    if (text.includes('AUTO_FINISH')) {
      out({ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } });
      out({ type: 'result', subtype: 'success', is_error: false });
      continue;
    }

    // 默认保持运行中（不发 result），便于测试排队
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'working' }] } });
  }
});
`;

function makeFakeCli(dir: string): string {
  const js = path.join(dir, 'fake-cli.cjs');
  fs.writeFileSync(js, FAKE_CLI);
  if (process.platform === 'win32') {
    const cmd = path.join(dir, 'fake-cli.cmd');
    fs.writeFileSync(cmd, `@"${process.execPath}" "${js}" %*\r\n`);
    return cmd;
  }
  const sh = path.join(dir, 'fake-cli.sh');
  fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
  return sh;
}

function readUserLogs(logFile: string): Array<{ uuid: string; text: string; priority: string | null }> {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, 'utf8')
    .split('\n')
    .filter((l) => l.startsWith('USER '))
    .map((l) => JSON.parse(l.slice(5)) as { uuid: string; text: string; priority: string | null });
}

function queueSnapshots(msgs: ServerMsg[], sid: string): QueueItem[][] {
  return msgs
    .filter((m): m is Extract<ServerMsg, { t: 'queue' }> => m.t === 'queue' && m.sessionId === sid)
    .map((m) => m.items);
}

function makeContextUsage(): ContextUsage {
  return {
    usedTokens: 70_000,
    totalTokens: 200_000,
    percent: 35,
    untilAutocompact: 30_000,
    autoCompactThreshold: 100_000,
    categories: [],
    deferred: [],
    mcpTools: [],
    skills: [],
    agents: [],
    mcpServers: [],
    at: 1,
  };
}

describe('QueueStore 同步原子落盘与基本操作', () => {
  let dir = '';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-qstore-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('使用 writeJsonAtomicSync 同步原子落盘到 <state>/queues/<sessionId>.json，队列为空时删除文件', () => {
    const qs = new QueueStore(dir);
    const renameSpy = vi.spyOn(fs, 'renameSync');

    const m1 = randomUUID();
    const m2 = randomUUID();

    qs.upsert(SID1, { id: m1, text: '第一条', mode: 'next', createdAt: 100, state: 'pending' });
    expect(renameSpy).toHaveBeenCalledTimes(1);
    const file = qs.filePath(SID1);
    expect(file).toBe(path.join(dir, 'queues', `${SID1}.json`));
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readdirSync(qs.dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    expect(qs.listSessions()).toEqual([SID1]);

    // 按 id 去重原地更新
    qs.upsert(SID1, { id: m1, text: '第一条改', mode: 'later', createdAt: 101, state: 'held', heldReason: 'compact' });
    qs.upsert(SID1, { id: m2, text: '第二条', mode: 'next', createdAt: 102, state: 'pending' });
    expect(qs.read(SID1)).toEqual([
      { id: m1, text: '第一条改', mode: 'later', createdAt: 101, state: 'held', heldReason: 'compact' },
      { id: m2, text: '第二条', mode: 'next', createdAt: 102, state: 'pending' },
    ]);

    // updateState 标为 started 时自动清除 heldReason，toQueueItems 过滤 started
    expect(qs.updateState(SID1, m1, 'started')).toBe(true);
    expect(qs.updateState(SID1, m1, 'started')).toBe(false);
    expect(qs.read(SID1)[0]).toEqual({ id: m1, text: '第一条改', mode: 'later', createdAt: 101, state: 'started' });
    expect(toQueueItems(qs.read(SID1))).toEqual([{ id: m2, text: '第二条', mode: 'next', at: 102 }]);

    // 删除全部条目后文件自动移除
    expect(qs.remove(SID1, m1)?.id).toBe(m1);
    expect(fs.existsSync(file)).toBe(true);
    expect(qs.remove(SID1, m2)?.id).toBe(m2);
    expect(fs.existsSync(file)).toBe(false);
    expect(qs.listSessions()).toEqual([]);
  });

  it('无人值守标记随条目落盘，改状态后保留，非 true 的值被丢弃', () => {
    const qs = new QueueStore(dir);
    const m1 = randomUUID();
    qs.upsert(SID1, { id: m1, text: '定时任务', mode: 'later', createdAt: 1, state: 'held', heldReason: 'restart', auto: true });
    expect(new QueueStore(dir).read(SID1)[0]).toMatchObject({ id: m1, auto: true });
    expect(qs.updateState(SID1, m1, 'pending')).toBe(true);
    expect(new QueueStore(dir).read(SID1)[0]).toMatchObject({ id: m1, state: 'pending', auto: true });
    fs.writeFileSync(qs.filePath(SID1), JSON.stringify([{ id: m1, text: 'x', mode: 'later', createdAt: 1, state: 'pending', auto: 'yes' }]));
    expect(new QueueStore(dir).read(SID1)[0]).not.toHaveProperty('auto');
  });

  it('损坏 JSON 容错返回空数组，非法 sessionId 被拦截', () => {
    const qs = new QueueStore(dir);
    fs.mkdirSync(qs.dir, { recursive: true });
    fs.writeFileSync(qs.filePath(SID1), '{not-valid-json', 'utf8');
    expect(qs.read(SID1)).toEqual([]);
    expect(() => qs.filePath('../evil')).toThrow();
    expect(qs.read('../evil')).toEqual([]);
  });
});

describe('Runner 队列状态流转与排空开关', () => {
  let dir = '';
  let cwd = '';
  let logFile = '';
  let claudePath = '';
  let activeRunner: Runner | null = null;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-qrunner-'));
    cwd = path.join(dir, 'ws');
    fs.mkdirSync(cwd, { recursive: true });
    logFile = path.join(dir, 'cli.log');
    claudePath = makeFakeCli(dir);
  });

  afterEach(async () => {
    if (activeRunner) {
      activeRunner.killSync();
      activeRunner = null;
    }
    vi.restoreAllMocks();
    await new Promise((r) => setTimeout(r, 50));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('运行中发消息先落盘 pending，started/回显标 started，completed/cancelled/撤回删除', async () => {
    const qs = new QueueStore(dir);
    const queues: QueueItem[][] = [];
    const runner = new Runner({
      sessionId: SID1,
      cwd,
      isNew: true,
      config: CFG,
      claudePath,
      extraEnv: () => ({ FAKE_LOG: logFile }),
      queueStore: qs,
      hooks: {
        onEvent: () => {},
        onStatus: () => {},
        onSettings: () => {},
        onTurnEnd: () => {},
        onQueue: (items) => queues.push(items),
        onExit: () => {},
      },
    });
    activeRunner = runner;

    // 1. 开轮消息
    runner.send('开轮任务', CFG, randomUUID());
    await vi.waitFor(() => {
      expect(readUserLogs(logFile)).toHaveLength(1);
    }, { timeout: 5000 });

    // 2. 运行中发两条排队消息：先同步落盘为 pending，再写 stdin
    const q1 = randomUUID();
    const q2 = randomUUID();
    const q3 = randomUUID();
    runner.send('排队一', CFG, q1, 'next');
    runner.send('排队二', CFG, q2, 'later');
    runner.send('排队三', CFG, q3, 'later');

    expect(qs.read(SID1).map((m) => ({ id: m.id, state: m.state, mode: m.mode }))).toEqual([
      { id: q1, state: 'pending', mode: 'next' },
      { id: q2, state: 'pending', mode: 'later' },
      { id: q3, state: 'pending', mode: 'later' },
    ]);
    await vi.waitFor(() => {
      expect(readUserLogs(logFile)).toHaveLength(4);
    }, { timeout: 5000 });

    // 3. q1 收到回显 → 磁盘标 started，内存队列移出
    runner.handleMessage({ type: 'user', isReplay: true, uuid: q1 });
    expect(qs.read(SID1).find((m) => m.id === q1)?.state).toBe('started');
    expect(runner.queueItems().map((q) => q.id)).toEqual([q2, q3]);

    // 4. q1 收到 completed → 从磁盘删除
    runner.handleMessage({ type: 'command_lifecycle', command_uuid: q1, state: 'completed' });
    expect(qs.read(SID1).map((m) => m.id)).toEqual([q2, q3]);

    // 5. q2 通过 lifecycle started → 标 started，随后 cancelled → 删除
    runner.handleMessage({ type: 'command_lifecycle', command_uuid: q2, state: 'started' });
    expect(qs.read(SID1).find((m) => m.id === q2)?.state).toBe('started');
    runner.handleMessage({ type: 'command_lifecycle', command_uuid: q2, state: 'cancelled' });
    expect(qs.read(SID1).map((m) => m.id)).toEqual([q3]);

    // 6. q3 通过 cancelQueued 撤回 → 从磁盘删除，队列空时文件自动删除
    const cancelRes = await runner.cancelQueued(q3);
    expect(cancelRes).toEqual({ ok: true, text: '排队三' });
    expect(qs.read(SID1)).toEqual([]);
    expect(fs.existsSync(qs.filePath(SID1))).toBe(false);
  });

  it('排空开关 setHoldForRestart(true) 打开后新消息存 held(restart)，不写 stdin，且不阻塞当前轮收尾', async () => {
    const qs = new QueueStore(dir);
    const queues: QueueItem[][] = [];
    const runner = new Runner({
      sessionId: SID1,
      cwd,
      isNew: true,
      config: CFG,
      claudePath,
      extraEnv: () => ({ FAKE_LOG: logFile }),
      queueStore: qs,
      hooks: {
        onEvent: () => {},
        onStatus: () => {},
        onSettings: () => {},
        onTurnEnd: () => {},
        onQueue: (items) => queues.push(items),
        onExit: () => {},
      },
    });
    activeRunner = runner;

    // 空闲时开启排空开关：不启动进程、不写 stdin
    runner.setHoldForRestart(true);
    expect(runner.holdingForRestart).toBe(true);
    const h1 = randomUUID();
    runner.send('排空期间消息1', CFG, h1, 'next');
    expect(runner.alive).toBe(false);
    expect(readUserLogs(logFile)).toEqual([]);
    expect(qs.read(SID1)).toEqual([
      expect.objectContaining({ id: h1, text: '排空期间消息1', state: 'held', heldReason: 'restart' }),
    ]);
    expect(queues.at(-1)).toEqual([
      expect.objectContaining({ id: h1, text: '排空期间消息1', held: 'restart' }),
    ]);

    // sendNow 对 held 消息直接返回 ok: false
    expect(await runner.sendNow(h1)).toEqual({ ok: false, state: 'held' });
    // cancelQueued 可直接撤回 held 消息
    expect(await runner.cancelQueued(h1)).toEqual({ ok: true, text: '排空期间消息1' });
    expect(fs.existsSync(qs.filePath(SID1))).toBe(false);

    // 关闭开关先开一轮，运行中再打开排空开关：新消息不写 stdin，且本轮 result 到达后正常回到 idle
    runner.setHoldForRestart(false);
    runner.send('运行中的一轮', CFG, randomUUID());
    await vi.waitFor(() => {
      expect(readUserLogs(logFile)).toHaveLength(1);
    }, { timeout: 5000 });

    runner.setHoldForRestart(true);
    const h2 = randomUUID();
    runner.send('排空期间消息2', CFG, h2, 'later');
    await new Promise((r) => setTimeout(r, 80));
    expect(readUserLogs(logFile)).toHaveLength(1); // 没有写进 stdin
    expect(qs.read(SID1)).toEqual([
      expect.objectContaining({ id: h2, text: '排空期间消息2', state: 'held', heldReason: 'restart' }),
    ]);

    // 当前轮 result 到达：held 消息未发给 CLI，应直接回到 idle（不卡 limbo）
    runner.handleMessage({ type: 'result', subtype: 'success', is_error: false });
    expect(runner.status).toBe('idle');
    // 磁盘仍保留该 held 消息
    expect(qs.read(SID1).map((m) => m.id)).toEqual([h2]);
  });
});

describe('Manager CompactFlow 并入、排空、重启恢复、订阅快照与 forgetSession', () => {
  let dir = '';
  let cwd = '';
  let logFile = '';
  let claudePath = '';
  const managers: Manager[] = [];
  const stores = new TestStores();

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-qmgr-'));
    cwd = path.join(dir, 'ws');
    fs.mkdirSync(cwd, { recursive: true });
    logFile = path.join(dir, 'cli.log');
    claudePath = makeFakeCli(dir);
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const m of managers.splice(0)) {
      await m.shutdown(1000);
    }
    vi.restoreAllMocks();
    await stores.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('CompactFlow held 并入同一队列且按 id 去重，压缩结束放行后清理磁盘条目', async () => {
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
    const dots = new DotState(store);
    const qs = new QueueStore(dir);
    let now = 10_000;
    const manager = new Manager({
      dots,
      sessions: new Sessions(dots),
      queues: qs,
      claudePath,
      now: () => now,
      extraEnv: () => ({ FAKE_LOG: logFile }),
      timings: { idleMs: 60_000, probeIdleMs: 60_000, interruptKillMs: 2000 },
    });
    managers.push(manager);

    const msgs: ServerMsg[] = [];
    const client: Client = { send: (m) => msgs.push(m) };
    manager.addClient(client);

    // 制造 presend 触发条件
    const mgrInternal = manager as unknown as {
      contextCache: Map<string, ContextUsage>;
      advisorFor(id: string): { observeAssistant(u: Record<string, unknown>): void };
      runners: Map<string, Runner>;
    };
    mgrInternal.contextCache.set(SID1, makeContextUsage());
    mgrInternal.advisorFor(SID1).observeAssistant({ input_tokens: 140_000 });
    now += 6 * 60 * 1000;

    const msgId = randomUUID();
    manager.handle(client, {
      t: 'send',
      sessionId: SID1,
      cwd,
      isNew: true,
      text: '压缩后发送 AUTO_FINISH',
      config: CFG,
      id: msgId,
    });

    // 缓存过期时先弹发送前压缩卡，同时 held 已落盘；选「直接压缩」后进入 /compact
    const promptMsg = [...msgs]
      .reverse()
      .find((m): m is Extract<ServerMsg, { t: 'prompts' }> => m.t === 'prompts' && m.sessionId === SID1);
    const card = promptMsg?.items.find((it) => it.kind === 'compact');
    expect(card).toBeTruthy();
    expect(qs.read(SID1)).toEqual([
      expect.objectContaining({ id: msgId, text: '压缩后发送 AUTO_FINISH', state: 'held', heldReason: 'compact' }),
    ]);
    manager.handle(client, { t: 'prompt.reply', sessionId: SID1, id: card!.id, reply: { kind: 'compactChoice', choice: 'direct' } });

    await vi.waitFor(() => {
      expect(readUserLogs(logFile).map((u) => u.text)).toEqual(['/compact']);
    }, { timeout: 5000 });

    // 磁盘上已并入同一队列（state: 'held', heldReason: 'compact'）
    expect(qs.read(SID1)).toEqual([
      expect.objectContaining({ id: msgId, text: '压缩后发送 AUTO_FINISH', state: 'held', heldReason: 'compact' }),
    ]);

    // 用相同 id 再次发送：按 id 去重不产生重复项
    manager.handle(client, {
      t: 'send',
      sessionId: SID1,
      cwd,
      isNew: false,
      text: '压缩后发送 AUTO_FINISH',
      config: CFG,
      id: msgId,
    });
    expect(qs.read(SID1)).toHaveLength(1);
    expect(queueSnapshots(msgs, SID1).at(-1)).toHaveLength(1);

    // 结束压缩轮：放行消息，磁盘 held 项被清理
    const r = mgrInternal.runners.get(SID1)!;
    r.handleMessage({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual' } });
    r.handleMessage({ type: 'result', subtype: 'success', is_error: false });

    await vi.waitFor(() => {
      expect(readUserLogs(logFile).map((u) => u.text)).toEqual(['/compact', '压缩后发送 AUTO_FINISH']);
    }, { timeout: 5000 });
    expect(qs.read(SID1)).toEqual([]);
    expect(fs.existsSync(qs.filePath(SID1))).toBe(false);
  });

  it('Manager.setHoldForRestart(true) 暂存新消息为 held(restart) 不写 stdin，订阅快照可见且支持撤回', async () => {
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
    const dots = new DotState(store);
    const qs = new QueueStore(dir);
    const manager = new Manager({
      dots,
      sessions: new Sessions(dots),
      queues: qs,
      claudePath,
      extraEnv: () => ({ FAKE_LOG: logFile }),
    });
    managers.push(manager);

    manager.setHoldForRestart(true);
    expect(manager.holdingForRestart).toBe(true);

    const msgs: ServerMsg[] = [];
    const client: Client = { send: (m) => msgs.push(m) };
    manager.addClient(client);

    const m1 = randomUUID();
    manager.handle(client, { t: 'send', sessionId: SID1, cwd, isNew: true, text: '排空消息A', config: CFG, id: m1 });

    expect(manager.runnerCount).toBe(0);
    expect(readUserLogs(logFile)).toEqual([]);
    expect(qs.read(SID1)).toEqual([
      expect.objectContaining({ id: m1, text: '排空消息A', state: 'held', heldReason: 'restart' }),
    ]);
    expect(queueSnapshots(msgs, SID1).at(-1)).toEqual([
      expect.objectContaining({ id: m1, text: '排空消息A', held: 'restart' }),
    ]);

    // 新客户端订阅快照带上持久化队列
    const lateMsgs: ServerMsg[] = [];
    const lateClient: Client = { send: (m) => lateMsgs.push(m) };
    manager.addClient(lateClient);
    manager.handle(lateClient, { t: 'subscribe', sessionId: SID1 });
    await vi.waitFor(() => {
      expect(queueSnapshots(lateMsgs, SID1)).toHaveLength(1);
    });
    expect(queueSnapshots(lateMsgs, SID1)[0]).toEqual([
      expect.objectContaining({ id: m1, text: '排空消息A', held: 'restart' }),
    ]);

    // 撤回该 restart held 消息
    manager.handle(client, { t: 'queue.cancel', sessionId: SID1, id: m1 });
    await vi.waitFor(() => {
      expect(msgs.some((m) => m.t === 'queue.cancelled' && m.id === m1)).toBe(true);
    });
    expect(qs.read(SID1)).toEqual([]);
    expect(fs.existsSync(qs.filePath(SID1))).toBe(false);
  });

  it('重启恢复（有 inflight 需续接）：丢弃 started，pending/held 按原顺序与续接文案合成一轮发出并删除文件', async () => {
    vi.useFakeTimers();
    const stateFile = path.join(dir, 'state.json');
    const store1 = stores.track(new StateStore(stateFile));
    store1.state.sessionConfigs[SID1] = CFG;
    store1.save();
    await store1.idle();

    const dots1 = new DotState(store1);
    dots1.markInflight(SID1, cwd, 'tool-running', 'tu_1');

    const qs1 = new QueueStore(dir);
    qs1.write(SID1, [
      { id: randomUUID(), text: '已开始的旧消息', mode: 'next', createdAt: 100, state: 'started' },
      { id: randomUUID(), text: '第一条待发消息', mode: 'next', createdAt: 200, state: 'pending' },
      { id: randomUUID(), text: '第二条压缩暂存', mode: 'later', createdAt: 300, state: 'held', heldReason: 'compact' },
      { id: randomUUID(), text: '第三条重启暂存', mode: 'next', createdAt: 400, state: 'held', heldReason: 'restart' },
    ]);

    // 模拟重启
    const sent: Array<{ id: string; cwd: string; text: string; config: SessionConfig; opts?: Record<string, unknown> }> = [];
    vi.spyOn(Manager.prototype as any, 'sendInternal').mockImplementation((...args: any[]) => {
      sent.push({ id: args[0], cwd: args[1], text: args[2], config: args[3], opts: args[4] });
    });

    const store2 = stores.track(new StateStore(stateFile));
    const dots2 = new DotState(store2);
    const qs2 = new QueueStore(dir);
    const m2 = new Manager({
      dots: dots2,
      sessions: { findCwd: async () => cwd } as any,
      queues: qs2,
      configs: {
        get: (id) => store2.state.sessionConfigs[id] ?? null,
        set: (id, c) => { store2.state.sessionConfigs[id] = c; },
      },
      retryPollMs: 0,
    });
    managers.push(m2);

    // 启动瞬间：started 已被丢弃，pending / held 按原顺序保留
    expect(qs2.read(SID1).map((m) => m.text)).toEqual([
      '第一条待发消息',
      '第二条压缩暂存',
      '第三条重启暂存',
    ]);

    // 在错峰触发前订阅，快照应带上这 3 条持久化消息
    const subMsgs: ServerMsg[] = [];
    const subClient: Client = { send: (m) => subMsgs.push(m) };
    m2.addClient(subClient);
    m2.handle(subClient, { t: 'subscribe', sessionId: SID1 });
    await Promise.resolve();
    expect(queueSnapshots(subMsgs, SID1)[0]!.map((q) => q.text)).toEqual([
      '第一条待发消息',
      '第二条压缩暂存',
      '第三条重启暂存',
    ]);

    // 推进定时器触发续接：续接文案在前，用户消息原文按原顺序在后（合并了真实用户消息，不标 source:system）
    vi.advanceTimersByTime(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      id: SID1,
      cwd,
      config: CFG,
      opts: undefined,
      text: [
        '服务已重启，从中断处继续。上次的工具调用在执行中被中断，结果可能不完整，先核实再继续。',
        '第一条待发消息',
        '第二条压缩暂存',
        '第三条重启暂存',
      ].join('\n\n'),
    });

    // 发出后队列文件被删除，且通知订阅者队列清空
    expect(qs2.read(SID1)).toEqual([]);
    expect(fs.existsSync(qs2.filePath(SID1))).toBe(false);
    expect(queueSnapshots(subMsgs, SID1).at(-1)).toEqual([]);
  });

  it('重启恢复（无 inflight 不需续接）：启动不拉起进程，订阅时先发快照再按顺序投递', async () => {
    const stateFile = path.join(dir, 'state.json');
    const store1 = stores.track(new StateStore(stateFile));
    store1.state.sessionConfigs[SID2] = CFG;
    store1.save();
    await store1.idle();

    const qs1 = new QueueStore(dir);
    const idStarted = randomUUID();
    const id1 = randomUUID();
    const id2 = randomUUID();
    qs1.write(SID2, [
      { id: idStarted, text: '已开始的丢弃', mode: 'next', createdAt: 100, state: 'started' },
      { id: id1, text: '恢复消息1 AUTO_FINISH', mode: 'next', createdAt: 200, state: 'pending' },
      { id: id2, text: '恢复消息2 AUTO_FINISH', mode: 'later', createdAt: 300, state: 'held', heldReason: 'restart' },
    ]);

    // 模拟重启（无 inflight）
    const store2 = stores.track(new StateStore(stateFile));
    const dots2 = new DotState(store2);
    const qs2 = new QueueStore(dir);
    const m2 = new Manager({
      dots: dots2,
      sessions: { findCwd: async (id: string) => (id === SID2 ? cwd : null) } as any,
      queues: qs2,
      claudePath,
      extraEnv: () => ({ FAKE_LOG: logFile }),
      configs: {
        get: (id) => store2.state.sessionConfigs[id] ?? null,
        set: (id, c) => { store2.state.sessionConfigs[id] = c; },
      },
      retryPollMs: 0,
    });
    managers.push(m2);

    // 启动时只清理 started，不主动拉起进程
    expect(qs2.read(SID2).map((m) => m.id)).toEqual([id1, id2]);
    expect(m2.runnerCount).toBe(0);

    // 客户端订阅：首条快照带持久化队列，随后自动按原顺序投递
    const subMsgs: ServerMsg[] = [];
    const subClient: Client = { send: (m) => subMsgs.push(m) };
    m2.addClient(subClient);
    m2.handle(subClient, { t: 'subscribe', sessionId: SID2 });

    await vi.waitFor(() => {
      expect(readUserLogs(logFile)).toHaveLength(2);
    }, { timeout: 5000 });

    expect(queueSnapshots(subMsgs, SID2)[0]!.map((q) => q.id)).toEqual([id1, id2]);
    expect(readUserLogs(logFile).map((u) => ({ uuid: u.uuid, text: u.text }))).toEqual([
      { uuid: id1, text: '恢复消息1 AUTO_FINISH' },
      { uuid: id2, text: '恢复消息2 AUTO_FINISH' },
    ]);
  });

  it('forgetSession 时删除对应会话的队列文件', () => {
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
    const dots = new DotState(store);
    const qs = new QueueStore(dir);
    qs.upsert(SID1, { id: randomUUID(), text: '待删消息', mode: 'next', createdAt: 100, state: 'pending' });
    expect(fs.existsSync(qs.filePath(SID1))).toBe(true);

    const manager = new Manager({
      dots,
      sessions: new Sessions(dots),
      queues: qs,
      retryPollMs: 0,
    });
    managers.push(manager);

    manager.forgetSession(SID1);
    expect(fs.existsSync(qs.filePath(SID1))).toBe(false);
    expect(qs.read(SID1)).toEqual([]);
  });

  it('QueueStore 落盘与 updateState 保留 source:system 与 source:peer', () => {
    const qs = new QueueStore(dir);
    const idSys = randomUUID();
    const idPeer = randomUUID();
    qs.upsert(SID1, { id: idSys, text: '内部通知', mode: 'later', createdAt: 100, state: 'held', heldReason: 'restart', source: 'system' });
    qs.upsert(SID1, { id: idPeer, text: '跨机任务', mode: 'later', createdAt: 101, state: 'held', heldReason: 'restart', source: 'peer' });
    expect(qs.read(SID1).map((m) => [m.id, m.source])).toEqual([
      [idSys, 'system'],
      [idPeer, 'peer'],
    ]);
    expect(qs.updateState(SID1, idSys, 'pending')).toBe(true);
    expect(qs.updateState(SID1, idPeer, 'pending')).toBe(true);
    expect(qs.read(SID1)).toMatchObject([
      { id: idSys, state: 'pending', source: 'system' },
      { id: idPeer, state: 'pending', source: 'peer' },
    ]);
  });

  it('Manager.startPeerTurn 发出 source=peer 且空闲进程 peerPrompt 不匹配时自动重建', async () => {
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
    const dots = new DotState(store);
    const peerMap = new Map<string, { machine: string; sessionId: string; title: string }>();
    const manager = new Manager({
      dots,
      sessions: new Sessions(dots),
      claudePath,
      extraEnv: () => ({ FAKE_LOG: logFile }),
      peers: {
        get: (id) => peerMap.get(id),
        set: (id, p) => {
          peerMap.set(id, p);
          return true;
        },
      },
      retryPollMs: 0,
    });
    managers.push(manager);

    const msgs: ServerMsg[] = [];
    const client: Client = { send: (m) => msgs.push(m) };
    manager.addClient(client);
    manager.handle(client, { t: 'subscribe', sessionId: SID1 });

    // 先以非 peer 身份发一轮并跑完回到 idle
    manager.handle(client, { t: 'send', sessionId: SID1, cwd, id: randomUUID(), text: '本机消息 AUTO_FINISH', isNew: true, config: CFG });
    await vi.waitFor(() => {
      const r = (manager as unknown as { runners: Map<string, Runner> }).runners.get(SID1);
      expect(readUserLogs(logFile)).toHaveLength(1);
      expect(r?.status).toBe('idle');
    }, { timeout: 5000 });
    const firstRunner = (manager as unknown as { runners: Map<string, Runner> }).runners.get(SID1);
    expect(firstRunner).toBeDefined();
    expect(firstRunner!.startPeerPrompt).toBe('');

    // 再通过 startPeerTurn 发送：peers 变为 mac-a → 空闲 runner peerPrompt 不匹配 → 销毁重建并带 peerPrompt + source:'peer'
    const peerMsgId = randomUUID();
    manager.startPeerTurn({
      sessionId: SID1,
      cwd,
      config: CFG,
      text: '跨机检查 AUTO_FINISH',
      msgId: peerMsgId,
      peer: { machine: 'mac-a', sessionId: 'src-1', title: '巡检' },
      isNew: false,
    });

    await vi.waitFor(() => {
      expect(readUserLogs(logFile)).toHaveLength(2);
    }, { timeout: 5000 });

    const secondRunner = (manager as unknown as { runners: Map<string, Runner> }).runners.get(SID1);
    expect(secondRunner).toBeDefined();
    expect(secondRunner).not.toBe(firstRunner);
    expect(secondRunner!.startPeerPrompt).toContain('mac-a');
    expect(secondRunner!.startPeerPrompt).not.toContain('请在本机环境里处理');

    // 同 peer 再次发送：peerPrompt 一致，复用同一空闲进程不重建
    await vi.waitFor(() => {
      expect(secondRunner!.status).toBe('idle');
    }, { timeout: 5000 });
    manager.startPeerTurn({
      sessionId: SID1,
      cwd,
      config: CFG,
      text: '跨机追加 AUTO_FINISH',
      msgId: randomUUID(),
      peer: { machine: 'mac-a', sessionId: 'src-1', title: '巡检' },
      isNew: false,
    });
    await vi.waitFor(() => {
      expect(readUserLogs(logFile)).toHaveLength(3);
    }, { timeout: 5000 });
    expect((manager as unknown as { runners: Map<string, Runner> }).runners.get(SID1)).toBe(secondRunner);

    const peerUserEv = msgs.find(
      (m) =>
        m.t === 'event' &&
        m.sessionId === SID1 &&
        (m.e as { type?: string; id?: string }).type === 'cosyee_user' &&
        (m.e as { id?: string }).id === peerMsgId,
    );
    expect(peerUserEv).toBeDefined();
    expect((peerUserEv as Extract<ServerMsg, { t: 'event' }>).e).toMatchObject({
      type: 'cosyee_user',
      id: peerMsgId,
      text: '跨机检查 AUTO_FINISH',
      source: 'peer',
    });
  });
});
