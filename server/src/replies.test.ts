// 回复关系（replyTo）：存储清洗、Replies 模块、Manager.send 写入、history 接口返回与永久删除清理。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReplySource } from '@cosyee/shared';
import { Manager } from './claude/manager.js';
import { encodeCwd } from './engine/shared/pathIds.js';
import { Pins } from './pins.js';
import {
  Replies,
  REPLY_CONTEXT_MAX,
  REPLY_EXACT_MAX,
  REPLY_MAX_PER_SESSION,
  REPLY_MAX_SOURCES,
  sanitizeReplies,
  sanitizeReplySources,
} from './replies.js';
import { startServer } from './server.js';
import { testSessions } from './session/sessionFixture.js';
import { DotState } from './state.js';
import { Trash } from './trash.js';
import { StateStore } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';
import { testDual, testSessionStore } from './engine/testing/testDual.js';

const SID_A = '356bef19-b6ff-4428-a37c-12134e4e2bfd';
const SID_B = '11111111-2222-4333-8444-555555555555';
const MSG_1 = 'aaaaaaaa-1111-4111-8111-111111111111';
const MSG_2 = 'bbbbbbbb-2222-4222-8222-222222222222';
const MSG_3 = 'cccccccc-3333-4333-8333-333333333333';

describe('replies 清洗与持久化', () => {
  const stores = new TestStores();
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-replies-'));
  });

  afterEach(async () => {
    await stores.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('sanitizeReplySources：过滤非法项、截断 exact/prefix/suffix、限制最多 20 段', () => {
    const longExact = 'x'.repeat(REPLY_EXACT_MAX + 50);
    const longPre = 'p'.repeat(REPLY_CONTEXT_MAX + 20);
    const longSuf = 's'.repeat(REPLY_CONTEXT_MAX + 20);
    const raw = [
      null,
      123,
      [],
      { msgId: '', exact: 'ok' },
      { msgId: '   ', exact: 'ok' },
      { msgId: 'm1', exact: '' },
      { msgId: 'm1', exact: 123 },
      { msgId: 'm1', exact: longExact, prefix: longPre, suffix: longSuf },
      { msgId: 'm2', toolUseId: 'tu', exact: 'hello', prefix: '', suffix: 999 },
    ];
    expect(sanitizeReplySources(raw)).toEqual([
      {
        msgId: 'm1',
        exact: 'x'.repeat(REPLY_EXACT_MAX),
        prefix: 'p'.repeat(REPLY_CONTEXT_MAX),
        suffix: 's'.repeat(REPLY_CONTEXT_MAX),
      },
      { msgId: 'm2', toolUseId: 'tu', exact: 'hello' },
    ]);

    const many = Array.from({ length: REPLY_MAX_SOURCES + 5 }, (_, i) => ({ msgId: `m${i}`, exact: `t${i}` }));
    const capped = sanitizeReplySources(many);
    expect(capped).toHaveLength(REPLY_MAX_SOURCES);
    expect(capped[0]!.msgId).toBe('m0');
    expect(capped[capped.length - 1]!.msgId).toBe(`m${REPLY_MAX_SOURCES - 1}`);
  });

  it('StateStore sanitize：从磁盘恢复合法 replies，丢弃非法 sessionId / 条目，超 500 条截断', () => {
    const file = path.join(tmp, 'state.json');
    const bigSession: Record<string, unknown> = {};
    for (let i = 0; i < REPLY_MAX_PER_SESSION + 10; i++) {
      bigSession[`msg-${i}`] = [{ msgId: `src-${i}`, exact: `text-${i}` }];
    }
    fs.writeFileSync(
      file,
      JSON.stringify({
        replies: {
          [SID_A]: {
            [MSG_1]: [
              { msgId: 'turn-1', exact: 'quoted', prefix: 'pre', suffix: 'suf' },
              { msgId: '', exact: 'bad' },
            ],
            emptyMsg: [{ msgId: '', exact: '' }],
          },
          [SID_B]: bigSession,
          '../evil': { [MSG_1]: [{ msgId: 't', exact: 'x' }] },
          emptySession: { m: [] },
        },
      }),
    );

    const store = stores.track(new StateStore(file));
    expect(store.state.replies?.[SID_A]).toEqual({
      [MSG_1]: [{ msgId: 'turn-1', exact: 'quoted', prefix: 'pre', suffix: 'suf' }],
    });
    expect(store.state.replies?.['../evil']).toBeUndefined();
    expect(store.state.replies?.emptySession).toBeUndefined();

    const keysB = Object.keys(store.state.replies?.[SID_B] ?? {});
    expect(keysB).toHaveLength(REPLY_MAX_PER_SESSION);
    expect(keysB[0]).toBe('msg-10');
    expect(keysB[keysB.length - 1]).toBe(`msg-${REPLY_MAX_PER_SESSION + 9}`);

    expect(sanitizeReplies(null)).toEqual({});
    expect(sanitizeReplies([])).toEqual({});
  });

  it('Replies.record / get / clear：持久化并在重启后还原、超 500 条淘汰最早、get 返回副本', async () => {
    const file = path.join(tmp, 'state.json');
    const store = stores.track(new StateStore(file));
    const replies = new Replies(store);

    expect(replies.get(SID_A)).toEqual({});

    replies.record(SID_A, MSG_1, [{ msgId: 't1', exact: 'abc', prefix: '123' }]);
    const got = replies.get(SID_A);
    expect(got).toEqual({ [MSG_1]: [{ msgId: 't1', exact: 'abc', prefix: '123' }] });
    // 修改返回值不影响内部状态
    got[MSG_1]![0]!.exact = 'mutated';
    expect(replies.get(SID_A)[MSG_1]![0]!.exact).toBe('abc');

    // 非法输入不写入
    replies.record('../bad', MSG_2, [{ msgId: 't1', exact: 'abc' }]);
    replies.record(SID_A, MSG_2, [{ msgId: '', exact: 'abc' }]);
    expect(replies.get(SID_A)[MSG_2]).toBeUndefined();

    await store.idle();
    const reloaded = new Replies(stores.track(new StateStore(file)));
    expect(reloaded.get(SID_A)).toEqual({ [MSG_1]: [{ msgId: 't1', exact: 'abc', prefix: '123' }] });

    // 超出 500 条淘汰最早的
    for (let i = 0; i < REPLY_MAX_PER_SESSION + 5; i++) {
      replies.record(SID_B, `m-${i}`, [{ msgId: `t-${i}`, exact: `e-${i}` }]);
    }
    const keysB = Object.keys(replies.get(SID_B));
    expect(keysB).toHaveLength(REPLY_MAX_PER_SESSION);
    expect(keysB[0]).toBe('m-5');
    expect(keysB[keysB.length - 1]).toBe(`m-${REPLY_MAX_PER_SESSION + 4}`);

    replies.clear(SID_A);
    expect(replies.get(SID_A)).toEqual({});
  });

  it('Manager.send：受理后才校验并记录 replyTo；非法项丢弃；无有效项、不带 id、重复提交或被拒时不记录', async () => {
    const file = path.join(tmp, 'state.json');
    const store = stores.track(new StateStore(file));
    const dots = new DotState(store);
    const sessions = testSessions(dots);
    const pins = new Pins(store);
    const replies = new Replies(store);
    const recordSpy = vi.spyOn(replies, 'record');
    const manager = new Manager({ sessionStore: testSessionStore(), dual: testDual(), dots, sessions, pins, replies });
    const sendInternal = vi.spyOn(manager as unknown as { sendInternal: (...args: unknown[]) => Promise<{ duplicate: boolean }> }, 'sendInternal')
      .mockResolvedValue({ duplicate: false });
    const client = { send: vi.fn() };
    const settle = () => new Promise(resolve => setImmediate(resolve));
    const baseMsg = {
      t: 'send' as const,
      sessionId: SID_A,
      cwd: tmp,
      isNew: true,
      text: 'follow up',
      config: { model: 'sonnet', effort: 'medium' as const },
    };

    // 混合合法与非法 replyTo：合法项被记录，非法项丢弃；信箱受理前不写入
    let accept!: (result: { duplicate: boolean }) => void;
    sendInternal.mockReturnValueOnce(new Promise(resolve => { accept = resolve; }));
    manager.handle(client, {
      ...baseMsg,
      id: MSG_1,
      replyTo: [
        { msgId: 'turn-0', exact: 'target text', prefix: 'before ', suffix: ' after' },
        { msgId: '', exact: 'bad' } as ReplySource,
      ],
    });
    await settle();
    expect(recordSpy).not.toHaveBeenCalled();
    accept({ duplicate: false });
    await settle();
    expect(replies.get(SID_A)).toEqual({
      [MSG_1]: [{ msgId: 'turn-0', exact: 'target text', prefix: 'before ', suffix: ' after' }],
    });

    // 全是非法项：不调用 record
    recordSpy.mockClear();
    manager.handle(client, {
      ...baseMsg,
      id: MSG_2,
      replyTo: [{ msgId: '', exact: '' } as ReplySource],
    });
    await settle();
    expect(recordSpy).not.toHaveBeenCalled();

    // 不带 replyTo：不调用 record
    manager.handle(client, { ...baseMsg, id: MSG_3 });
    await settle();
    expect(recordSpy).not.toHaveBeenCalled();

    // 空数组 replyTo：不调用 record
    manager.handle(client, { ...baseMsg, id: MSG_3, replyTo: [] });
    await settle();
    expect(recordSpy).not.toHaveBeenCalled();

    // 重复提交：保留首次记录，不覆盖
    sendInternal.mockResolvedValueOnce({ duplicate: true });
    manager.handle(client, { ...baseMsg, id: MSG_1, replyTo: [{ msgId: 'turn-9', exact: 'other' }] });
    await settle();
    expect(recordSpy).not.toHaveBeenCalled();

    // 被拒的消息：不留下记录
    sendInternal.mockRejectedValueOnce(new Error('拒绝'));
    manager.handle(client, { ...baseMsg, id: MSG_3, replyTo: [{ msgId: 'turn-9', exact: 'other' }] });
    await settle();
    expect(recordSpy).not.toHaveBeenCalled();
    expect(sendInternal).toHaveBeenCalledTimes(6);
  });

  it('Trash.purge 清理该会话的 replies，softDelete 保留（可恢复）', async () => {
    const file = path.join(tmp, 'state.json');
    const store = stores.track(new StateStore(file));
    const dots = new DotState(store);
    const pins = new Pins(store);
    const trash = new Trash(store, dots, pins);
    const replies = new Replies(store);

    replies.record(SID_A, MSG_1, [{ msgId: 't1', exact: 'keep' }]);
    trash.softDelete(SID_A, tmp, 'title');
    expect(replies.get(SID_A)).toEqual({ [MSG_1]: [{ msgId: 't1', exact: 'keep' }] });

    await trash.purge(SID_A, async () => null);
    expect(replies.get(SID_A)).toEqual({});
    expect(store.state.replies?.[SID_A]).toBeUndefined();
  });

  it('GET /api/sessions/:id/history：全量与 unchanged: true 都返回 replies，没有时返回 {}', async () => {
    const prevClaude = process.env.CLAUDE_CONFIG_DIR;
    const prevHome = process.env.COSYEE_HOME;
    const claudeDir = path.join(tmp, 'claude');
    const homeDir = path.join(tmp, 'home');
    const wsDir = path.join(tmp, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    process.env.COSYEE_HOME = homeDir;

    const projDir = path.join(claudeDir, 'projects', encodeCwd(wsDir));
    fs.mkdirSync(projDir, { recursive: true });
    const entry = JSON.stringify({ type: 'user', uuid: MSG_1, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'hi' } }) + '\n';
    fs.writeFileSync(path.join(projDir, `${SID_A}.jsonl`), entry);
    fs.writeFileSync(path.join(projDir, `${SID_B}.jsonl`), entry);

    const stateFile = path.join(tmp, 'state.json');
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        replies: {
          [SID_A]: { [MSG_1]: [{ msgId: 'turn-0', exact: 'hello world', prefix: 'say ' }] },
        },
      }),
    );

    const srv = await startServer({ port: 0, webDist: null, stateFile });
    try {
      const urlA = `http://127.0.0.1:${srv.port}/api/sessions/${SID_A}/history?cwd=${encodeURIComponent(wsDir)}`;
      const fullA = (await (await fetch(urlA)).json()) as { version: string; entries?: unknown[]; unchanged?: true; replies: Record<string, ReplySource[]> };
      expect(fullA.entries).toHaveLength(1);
      expect(fullA.replies).toEqual({
        [MSG_1]: [{ msgId: 'turn-0', exact: 'hello world', prefix: 'say ' }],
      });

      const unchangedA = (await (await fetch(`${urlA}&since=${encodeURIComponent(fullA.version)}`)).json()) as {
        version: string;
        entries?: unknown[];
        unchanged?: true;
        replies: Record<string, ReplySource[]>;
      };
      expect(unchangedA).toEqual({
        version: fullA.version,
        unchanged: true,
        replies: { [MSG_1]: [{ msgId: 'turn-0', exact: 'hello world', prefix: 'say ' }] },
        translations: {},
      });

      const urlB = `http://127.0.0.1:${srv.port}/api/sessions/${SID_B}/history?cwd=${encodeURIComponent(wsDir)}`;
      const fullB = (await (await fetch(urlB)).json()) as { version: string; replies: Record<string, ReplySource[]> };
      expect(fullB.replies).toEqual({});
      const unchangedB = (await (await fetch(`${urlB}&since=${encodeURIComponent(fullB.version)}`)).json()) as {
        version: string;
        unchanged?: true;
        replies: Record<string, ReplySource[]>;
      };
      expect(unchangedB).toEqual({ version: fullB.version, unchanged: true, replies: {}, translations: {} });
    } finally {
      await srv.stop();
      if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaude;
      if (prevHome === undefined) delete process.env.COSYEE_HOME;
      else process.env.COSYEE_HOME = prevHome;
    }
  });
});
