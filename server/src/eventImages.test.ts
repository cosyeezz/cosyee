import { testSessions } from './session/sessionFixture.js';
import type { ServerMsg } from '@cosyee/shared';
import { describe, expect, it, vi } from 'vitest';
import { Manager, type Client } from './claude/manager.js';
import { testDual, testSessionStore } from './engine/testing/testDual.js';

const SID = '11111111-1111-4111-8111-111111111111';
const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } };
const text = { type: 'text', text: 'ok' };

const assistantToolEvent = (id: string, name: string) => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name }] },
});
const toolResultEvent = (toolUseId: string, content: unknown[]) => ({
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content }] },
});
const topLevelImageEvent = (content: unknown[] = [image]) => ({
  type: 'user',
  message: { role: 'user', content },
});
const omitted = { type: 'image', omitted: true };

function setup(initialEvents: unknown[] = []) {
  const m = new Manager({
    dual: testDual(),
    sessionStore: testSessionStore(),
    dots: { viewed: () => false },
    sessions: Object.assign(testSessions({} as never), { findCwd: async () => '/tmp' }),
    deferRecover: true,
  } as never);
  const fake = {
    sessionId: SID,
    cwd: '/tmp',
    accountId: 'acc1',
    status: 'running',
    alive: true,
    config: { model: 'sonnet', effort: 'medium' },
    promptItems: () => [],
    queueItems: () => [],
    snapshot: () => ({ events: initialEvents, status: 'running' as const }),
    interrupt() {},
  };
  (m as unknown as { runners: Map<string, unknown> }).runners.set(SID, fake);
  return { m };
}

function makeClient(withRaw = false) {
  const msgs: ServerMsg[] = [];
  const raws: ServerMsg[] = [];
  const client: Client = {
    send: (m) => { msgs.push(m); },
    ...(withRaw ? { sendRaw: (raw: string) => { raws.push(JSON.parse(raw) as ServerMsg); } } : {}),
  };
  return { client, msgs, raws, received: withRaw ? raws : msgs };
}

function eventsOf(msgs: ServerMsg[]): unknown[] {
  return msgs
    .filter((m): m is Extract<ServerMsg, { t: 'event' }> => m.t === 'event')
    .map((m) => m.e);
}

function replayOf(msgs: ServerMsg[]): Extract<ServerMsg, { t: 'replay' }> {
  const replay = msgs.find((m): m is Extract<ServerMsg, { t: 'replay' }> => m.t === 'replay');
  if (!replay) throw new Error('missing replay');
  return replay;
}

describe('Manager 实时事件图片裁剪', () => {
  it('普通订阅只省略非 MCP 图片，omitImages 省略全部工具结果图片，且不改原始事件/缓冲', async () => {
    const { m } = setup();
    const normal = makeClient(false);
    const normalRaw = makeClient(true);
    const omit = makeClient(true);
    for (const { client } of [normal, normalRaw, omit]) m.addClient(client);
    m.handle(normal.client, { t: 'subscribe', sessionId: SID });
    m.handle(normalRaw.client, { t: 'subscribe', sessionId: SID });
    m.handle(omit.client, { t: 'subscribe', sessionId: SID, omitImages: true });
    await Promise.resolve();

    const asstRead = assistantToolEvent('tu-read', 'Read');
    const asstMcp = assistantToolEvent('tu-mcp', 'mcp__computer__screenshot');
    const readEv = toolResultEvent('tu-read', [text, image]);
    const mcpEv = toolResultEvent('tu-mcp', [image]);
    const unknownEv = toolResultEvent('tu-unknown', [image]);
    const topEv = topLevelImageEvent();
    const emit = (e: unknown) => (m as unknown as { emit(id: string, msg: ServerMsg): void })
      .emit(SID, { t: 'event', sessionId: SID, e });
    for (const e of [asstRead, asstMcp, readEv, mcpEv, unknownEv, topEv]) emit(e);

    const normalEvents = eventsOf(normal.received);
    expect(normalEvents).toHaveLength(6);
    expect(normalEvents[0]).toBe(asstRead);
    expect(normalEvents[1]).toBe(asstMcp);
    expect(normalEvents[2]).toEqual({ ...readEv, message: { ...readEv.message, content: [{ ...readEv.message.content[0], content: [text, omitted] }] } });
    expect(normalEvents[3]).toBe(mcpEv);
    expect(normalEvents[4]).toBe(unknownEv);
    expect(normalEvents[5]).toBe(topEv);
    expect(eventsOf(normalRaw.received)).toEqual(normalEvents);

    const omitEvents = eventsOf(omit.received);
    expect(omitEvents).toHaveLength(6);
    const omitContent = (e: unknown) =>
      (e as { message: { content: Array<{ content: unknown[] }> } }).message.content[0]!.content;
    expect(omitContent(omitEvents[2])).toEqual([text, omitted]);
    expect(omitContent(omitEvents[3])).toEqual([omitted]);
    expect(omitContent(omitEvents[4])).toEqual([omitted]);
    expect(omitEvents[5]).toEqual(topEv);

    // 原始事件对象未被修改（runner 缓冲 / ledger 仍是原图）
    expect(readEv.message.content[0]!.content).toEqual([text, image]);
    expect(mcpEv.message.content[0]!.content).toEqual([image]);
    expect(unknownEv.message.content[0]!.content).toEqual([image]);
  });

  it('replay 按事件顺序重建工具名并按订阅选项裁剪，不修改 snapshot 原始事件', async () => {
    const events = [
      assistantToolEvent('tu-read', 'Read'),
      toolResultEvent('tu-read', [image]),
      assistantToolEvent('tu-mcp', 'mcp__computer__screenshot'),
      toolResultEvent('tu-mcp', [image]),
      toolResultEvent('tu-late-mcp', [image]),
      topLevelImageEvent(),
    ];
    const { m } = setup(events);
    const normal = makeClient(false);
    const omit = makeClient(false);
    m.handle(normal.client, { t: 'subscribe', sessionId: SID });
    m.handle(omit.client, { t: 'subscribe', sessionId: SID, omitImages: true });
    await new Promise((r) => setTimeout(r, 0));

    const normalReplay = replayOf(normal.msgs);
    expect(normalReplay.events).not.toBe(events);
    expect(normalReplay.events[1]).toEqual({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-read', content: [omitted] }] },
    });
    expect(normalReplay.events[3]).toBe(events[3]);
    expect(normalReplay.events[4]).toBe(events[4]);
    expect(normalReplay.events[5]).toBe(events[5]);

    const omitReplay = replayOf(omit.msgs);
    const blockContent = (e: unknown) =>
      (e as { message: { content: Array<{ content: unknown[] }> } }).message.content[0]!.content;
    for (const idx of [1, 3, 4]) {
      expect(blockContent(omitReplay.events[idx])).toEqual([omitted]);
    }
    expect(omitReplay.events[5]).toBe(events[5]);

    // snapshot 里的原事件仍保留图片
    expect(blockContent(events[1])).toEqual([image]);
    expect(blockContent(events[3])).toEqual([image]);
  });

  it('unsubscribe 清理 omitImages 选项，重新普通订阅后恢复 MCP 图片', async () => {
    const { m } = setup();
    const c = makeClient(false);
    m.handle(c.client, { t: 'subscribe', sessionId: SID, omitImages: true });
    m.handle(c.client, { t: 'unsubscribe', sessionId: SID });
    m.handle(c.client, { t: 'subscribe', sessionId: SID });
    await Promise.resolve();
    const asst = assistantToolEvent('tu-mcp', 'mcp__x');
    const ev = toolResultEvent('tu-mcp', [image]);
    const emit = (e: unknown) => (m as unknown as { emit(id: string, msg: ServerMsg): void })
      .emit(SID, { t: 'event', sessionId: SID, e });
    emit(asst);
    emit(ev);
    const got = eventsOf(c.msgs);
    expect(got[got.length - 1]).toBe(ev);
  });

  it('replay 入队超过 16MB 基础阈值时不断开，queue 等后续快照仍收到', async () => {
    const { m } = setup([{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'history' }] } }]);
    const base = 16 * 1024 * 1024;
    const replayBytes = 17_826_020;
    let buffered = 0;
    const sent: ServerMsg[] = [];
    const close = vi.fn();
    const client: Client = {
      send(msg) {
        sent.push(msg);
        // 模拟 17MB replay 同步入队：不实际构造 17MB 字符串，控制测试内存与耗时
        buffered += msg.t === 'replay' ? replayBytes : Buffer.byteLength(JSON.stringify(msg));
      },
      bufferedAmount: () => buffered,
      close,
    };
    m.addClient(client);
    m.handle(client, { t: 'subscribe', sessionId: SID });
    await Promise.resolve();

    expect(buffered).toBeGreaterThan(base);
    expect(close).not.toHaveBeenCalled();
    const types = sent.map((x) => x.t);
    for (const t of ['replay', 'queue', 'prompts', 'delegates', 'browser_cards', 'vault_cards']) {
      expect(types).toContain(t);
    }
    expect(types.indexOf('queue')).toBeGreaterThan(types.indexOf('replay'));
    const anyM = m as unknown as {
      clients: Set<Client>;
      subs: Map<string, Set<Client>>;
    };
    expect(anyM.clients.has(client)).toBe(true);
    expect(anyM.subs.get(SID)?.has(client)).toBe(true);

    // 在 replay 之上继续积压超过「基础阈值 + replay 额度」后仍断开并移除
    buffered = replayBytes + base + 1;
    const before = sent.length;
    m.changes.scope('pins'); m.changes.flush();
    expect(close).toHaveBeenCalledWith(1013, 'backpressure');
    expect(sent).toHaveLength(before);
    expect(anyM.clients.has(client)).toBe(false);
    expect(anyM.subs.has(SID)).toBe(false);
  });

  it('replay 额度下慢连接继续逐步积压仍会断开；buffer 回落到 16MB 以下后清除额度', async () => {
    const base = 16 * 1024 * 1024;
    const replayBytes = 17_000_000;
    const chunk = 4 * 1024 * 1024;
    const { m } = setup([
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'history' }] } },
    ]);
    let buffered = 0;
    const sent: ServerMsg[] = [];
    const close = vi.fn();
    const client: Client = {
      send(msg) {
        sent.push(msg);
        if (msg.t === 'replay') buffered += replayBytes;
        else if (msg.t === 'sessions.changed') buffered += chunk;
        else buffered += Buffer.byteLength(JSON.stringify(msg));
      },
      bufferedAmount: () => buffered,
      close,
    };
    m.addClient(client);
    m.handle(client, { t: 'subscribe', sessionId: SID });
    await Promise.resolve();
    expect(close).not.toHaveBeenCalled();

    // 每条 sidebar 广播只增 4MB：额度存在期间不能因 replay 字节被误断；
    // 积压超过 replay + 16MB 后下一次发送触发断开
    for (let i = 0; i < 5; i++) { m.changes.scope('pins'); m.changes.flush(); }
    expect(close).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledWith(1013, 'backpressure');
    expect(m.hasSubscribers(SID)).toBe(false);

    // 新客户端：模拟 replay 后网络排空到基础阈值以下，下一轮普通积压按原 16MB 阈值断开
    const client2Close = vi.fn();
    let buffered2 = 0;
    const sent2: ServerMsg[] = [];
    const client2: Client = {
      send(msg) {
        sent2.push(msg);
        buffered2 += msg.t === 'replay' ? replayBytes : 1;
      },
      bufferedAmount: () => buffered2,
      close: client2Close,
    };
    m.addClient(client2);
    m.handle(client2, { t: 'subscribe', sessionId: SID });
    await Promise.resolve();
    expect(client2Close).not.toHaveBeenCalled();
    buffered2 = 0;
    m.changes.scope('pins'); m.changes.flush();
    expect(client2Close).not.toHaveBeenCalled();
    expect(sent2.at(-1)?.t).toBe('sessions.changed');
    buffered2 = base + 1;
    m.changes.scope('pins'); m.changes.flush();
    expect(client2Close).toHaveBeenCalledWith(1013, 'backpressure');
    expect(m.hasSubscribers(SID)).toBe(false);
  });

  it('慢连接积压超阈值时丢弃消息、close(1013) 并移除订阅/客户端；bufferedAmount 异常不影响发送', () => {
    const { m } = setup();
    const fast = makeClient(false);
    const slowSend = vi.fn();
    const slowClose = vi.fn();
    let buffered = 0;
    const slow: Client = {
      send: slowSend,
      bufferedAmount: () => buffered,
      close: slowClose,
    };
    m.addClient(fast.client);
    m.addClient(slow);
    m.handle(fast.client, { t: 'subscribe', sessionId: SID });
    m.handle(slow, { t: 'subscribe', sessionId: SID });

    const badAmount: Client = {
      send: vi.fn(),
      bufferedAmount: () => { throw new Error('closed'); },
    };
    m.changes.scope('pins'); m.changes.flush();
    m.addClient(badAmount);
    m.changes.scope('pins'); m.changes.flush();
    expect(badAmount.send).toHaveBeenCalledTimes(1);

    const fastCount = fast.msgs.length;
    buffered = 20 * 1024 * 1024;
    slowSend.mockClear();
    slowClose.mockClear();
    const ev = toolResultEvent('tu-missing', [image]);
    (m as unknown as { emit(id: string, msg: ServerMsg): void }).emit(SID, { t: 'event', sessionId: SID, e: ev });

    expect(slowSend).not.toHaveBeenCalled();
    expect(slowClose).toHaveBeenCalledWith(1013, 'backpressure');
    const fastEvents = eventsOf(fast.msgs.slice(fastCount));
    expect(fastEvents[0]).toBe(ev);
    const anyM = m as unknown as {
      clients: Set<Client>;
      subs: Map<string, Set<Client>>;
      eventNames: Map<string, unknown>;
    };
    expect(anyM.clients.has(slow)).toBe(false);
    expect(anyM.subs.get(SID)?.has(slow)).toBe(false);
    expect(m.hasSubscribers(SID)).toBe(true);
    expect(anyM.eventNames.has(SID)).toBe(true);
    m.clearSessionAccountCache(SID);
    expect(anyM.eventNames.has(SID)).toBe(false);
  });
});
