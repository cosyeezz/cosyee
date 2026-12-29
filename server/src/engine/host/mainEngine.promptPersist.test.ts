import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ServerMsg } from '@cosyee/shared';
import { CONFIG, crashFixture, SID, until } from './crashFixture.js';

describe('M8：关闭/排空关闭/换号保留未答复卡片，答复/撤回/删除清空', () => {
  let f: ReturnType<typeof crashFixture>;

  beforeEach(() => {
    f = crashFixture();
  });

  afterEach(async () => {
    await f.dispose();
  });

  async function setupPending(kind: 'ASK' | 'PLANCARD') {
    const h = f.boot();
    const before = f.received().length;
    const firstId = h.send('你好', undefined, true);
    await until(() => f.received().length === before + 1);
    await until(() => h.manager['runners'].get(SID)?.status === 'idle');

    const cfg = kind === 'PLANCARD' ? { ...CONFIG, permissionMode: 'plan' as const } : CONFIG;
    h.sessionStore.setConfig(SID, cfg);
    const secondId = crypto.randomUUID();
    h.manager['sendInternal'](SID, h.cwd, `${kind} 进行中`, cfg, {
      msgId: secondId,
      mode: 'later',
      isNew: false,
    });
    await until(() => h.manager['hasPendingPrompt'](SID));
    await until(() => h.promptStore.read(SID).prompts.length === 1);
    return { h, firstId, secondId };
  }

  const closeCases = (['ASK', 'PLANCARD'] as const).flatMap(kind =>
    (['close', 'drain'] as const).map(way => [kind, way] as const),
  );

  it.each(closeCases)('%s 经 %s 后问答可续、旧计划不可续', async (kind, way) => {
    const { h } = await setupPending(kind);
    const expectedKind = kind === 'ASK' ? 'question' : 'plan';

    if (way === 'drain') {
      await h.manager.coordinator.drainSessions({ timeoutMs: 200 });
    }
    await h.close();

    // 关闭后磁盘仍保留未答复的卡片
    expect(h.promptStore.read(SID).prompts).toHaveLength(1);
    expect(h.promptStore.read(SID).prompts[0]!.kind).toBe(expectedKind);

    const home = f.crash();
    const recvMark = f.received().length;
    const n = f.boot(home);
    n.recover();

    // 重启后磁盘与列表只有 1 张 stale 卡
    expect(n.promptStore.read(SID).prompts).toHaveLength(1);
    const itemsBeforeLoad = n.manager['mergedPromptItems'](SID);
    expect(itemsBeforeLoad).toHaveLength(1);
    expect(itemsBeforeLoad[0]!.kind).toBe(expectedKind);
    expect('stale' in itemsBeforeLoad[0]! && itemsBeforeLoad[0]!.stale).toBe(true);

    // 问答可加载；旧计划拒绝启动，两条路径都不能复制卡片。
    const starts = f.starts().length;
    const saved = n.promptStore.read(SID);
    const got: ServerMsg[] = [];
    const client = { send: (m: ServerMsg) => got.push(m) };
    const subscribe = () => {
      n.manager.addClient(client as never);
      n.manager.handle(client as never, { t: 'subscribe', sessionId: SID } as never);
    };
    const requests = structuredClone(n.store.get(SID)?.requests);
    if (kind === 'PLANCARD') {
      expect(requests).toMatchObject([{ kind: 'plan' }]);
      subscribe();
    }
    const probe = await n.manager['startProbe'](SID, n.cwd);
    if (kind === 'PLANCARD') {
      await probe.whenClosed();
      expect(got.some(m => m.t === 'status' && m.error?.includes('[CONFLICT] 旧计划已暂停'))).toBe(true);
      expect(n.store.get(SID)?.requests).toEqual(requests);
      expect(n.manager['runners'].has(SID)).toBe(false);
    } else {
      await until(() => n.manager['runners'].get(SID)?.status === 'idle');
    }
    const itemsAfterLoad = n.manager['mergedPromptItems'](SID);
    expect(itemsAfterLoad).toHaveLength(1);
    expect(itemsAfterLoad[0]!.id).toBe(itemsBeforeLoad[0]!.id);

    // 问答成功后清空，旧计划拒绝审批并保留原件。
    if (kind === 'ASK') subscribe();
    n.manager.handle(client as never, {
      t: 'prompt.reply',
      sessionId: SID,
      id: itemsAfterLoad[0]!.id,
      reqId: 'req-m8-restart',
      reply: kind === 'ASK' ? { kind: 'answer', answers: { 选哪个: '甲' } } : { kind: 'approve' },
    } as never);

    await until(() => got.some(m => m.t === 'prompt.reply.result' && m.reqId === 'req-m8-restart'));
    const res = got.find(m => m.t === 'prompt.reply.result' && m.reqId === 'req-m8-restart') as Extract<ServerMsg, { t: 'prompt.reply.result' }>;
    if (kind === 'PLANCARD') {
      expect(res).toMatchObject({ ok: false, reason: 'stale' });
      expect(f.received()).toHaveLength(recvMark);
      expect(f.starts()).toHaveLength(starts);
      expect(n.promptStore.read(SID)).toEqual(saved);
      expect(n.store.get(SID)?.requests).toEqual(requests);
      return;
    }
    expect(res.ok).toBe(true);

    await until(() => f.received().length > recvMark);
    await until(() => n.manager['runners'].get(SID)?.status === 'idle');
    expect(n.promptStore.read(SID).prompts).toEqual([]);
    expect(n.manager['mergedPromptItems'](SID)).toEqual([]);
  }, 45_000);

  it.each(['ASK', 'PLANCARD'] as const)('%s 换号后问答可续、旧计划不可续', async kind => {
    const { h } = await setupPending(kind);
    const expectedKind = kind === 'ASK' ? 'question' : 'plan';
    const startMark = f.starts().length;
    const recvMark = f.received().length;

    const switched = await h.manager.switchSessionAccount(SID, 'b', { force: false });
    expect(switched.ok).toBe(true);

    // 换号后磁盘仍保留未答复的卡片，且列表只有 1 张卡
    expect(h.promptStore.read(SID).prompts).toHaveLength(1);
    const items = h.manager['mergedPromptItems'](SID);
    expect(items).toHaveLength(1);
    expect(items[0]!.kind).toBe(expectedKind);

    const got: ServerMsg[] = [];
    const client = { send: (m: ServerMsg) => got.push(m) };
    h.manager.addClient(client as never);
    h.manager.handle(client as never, { t: 'subscribe', sessionId: SID } as never);
    h.manager.handle(client as never, {
      t: 'prompt.reply',
      sessionId: SID,
      id: items[0]!.id,
      reqId: 'req-m8-switch',
      reply: kind === 'ASK' ? { kind: 'answer', answers: { 选哪个: '甲' } } : { kind: 'approve' },
    } as never);

    await until(() => got.some(m => m.t === 'prompt.reply.result' && m.reqId === 'req-m8-switch'));
    const res = got.find(m => m.t === 'prompt.reply.result' && m.reqId === 'req-m8-switch') as Extract<ServerMsg, { t: 'prompt.reply.result' }>;
    if (kind === 'PLANCARD') {
      expect(res).toMatchObject({ ok: false, reason: 'stale' });
      expect(f.received()).toHaveLength(recvMark);
      expect(h.promptStore.read(SID).prompts).toMatchObject([{ kind: 'plan' }]);
      return;
    }
    expect(res.ok).toBe(true);

    expect(h.dual.local.mailbox.holdReasons(SID).includes('restart')).toBe(false);
    await until(() => f.received().length > recvMark, '换号后的问答仍被旧 restart 扣住');
    await until(() => h.manager['runners'].get(SID)?.status === 'idle');
    const newStarts = f.starts().slice(startMark);
    expect(newStarts.some(s => s.account === 'claude-b')).toBe(true);
    expect(h.promptStore.read(SID).prompts).toEqual([]);
    expect(h.manager['mergedPromptItems'](SID)).toEqual([]);
  }, 45_000);

  it('换号后问答不能绕过原回合的原生计划证据', async () => {
    const { h } = await setupPending('ASK');
    expect((await h.manager.switchSessionAccount(SID, 'b', { force: false })).ok).toBe(true);
    const saved = h.promptStore.read(SID);
    const starts = f.starts().length;
    const received = f.received().length;
    fs.appendFileSync(h.history(), JSON.stringify({ type: 'assistant', message: {
      content: [{ type: 'tool_use', name: 'ExitPlanMode', id: 'old-plan', input: {} }],
    } }) + '\n');
    const got: ServerMsg[] = [];
    h.manager.handle({ send: (m: ServerMsg) => got.push(m) } as never, {
      t: 'prompt.reply', sessionId: SID, id: saved.prompts[0]!.id, reply: { kind: 'answer', answers: { 选哪个: '甲' } },
    });
    await until(() => got.some(m => m.t === 'prompt.reply.result'));
    expect(got.find(m => m.t === 'prompt.reply.result')).toMatchObject({ ok: false, reason: 'stale' });
    expect(h.store.legacyDecision(SID)).toMatchObject({ decision: 'review', evidence: 'native:old-plan' });
    expect(h.promptStore.read(SID)).toEqual(saved);
    expect(f.starts()).toHaveLength(starts);
    expect(f.received()).toHaveLength(received);
  }, 45_000);

  it('用户答复现役卡、撤回消息、删除会话后磁盘记录均清空', async () => {
    // 1. 用户答复现役卡 -> 磁盘清空
    {
      const { h } = await setupPending('ASK');
      const items = h.manager['mergedPromptItems'](SID);
      expect(items).toHaveLength(1);
      const got: ServerMsg[] = [];
      const client = { send: (m: ServerMsg) => got.push(m) };
      h.manager.addClient(client as never);
      h.manager.handle(client as never, {
        t: 'prompt.reply',
        sessionId: SID,
        id: items[0]!.id,
        reqId: 'req-live-answer',
        reply: { kind: 'answer', answers: { 选哪个: '甲' } },
      } as never);
      await until(() => h.promptStore.read(SID).prompts.length === 0);
      expect(h.manager['mergedPromptItems'](SID)).toEqual([]);
      f.release();
      await until(() => h.manager['runners'].get(SID)?.status === 'idle');
      await h.close();
    }

    // 2. 撤回消息（rewind）-> 磁盘清空且不留答不了的卡
    {
      const { h, secondId } = await setupPending('ASK');
      expect(h.promptStore.read(SID).prompts).toHaveLength(1);
      const res = await h.manager.rewindSession(SID, h.cwd, secondId, CONFIG);
      expect(res.rewound).toBe(true);
      await until(() => h.promptStore.read(SID).prompts.length === 0);
      expect(h.manager['mergedPromptItems'](SID)).toEqual([]);
      await h.close();
    }

    // 3. 删除会话（forgetSession）-> 磁盘持久化文件删除
    {
      const h = f.boot();
      const delId = '33333333-3333-4333-8333-333333333333';
      h.promptStore.upsertPrompt(delId, {
        id: 'p-del',
        kind: 'plan',
        input: { plan: '# 将被删除' },
        createdAt: Date.now(),
      });
      const promptFile = h.promptStore.filePath(delId);
      expect(fs.existsSync(promptFile)).toBe(true);
      h.manager.forgetSession(delId);
      expect(fs.existsSync(promptFile)).toBe(false);
      expect(h.promptStore.read(delId).prompts).toEqual([]);
      await h.close();
    }
  }, 45_000);
});
