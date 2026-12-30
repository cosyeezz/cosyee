import { testSessions } from './session/sessionFixture.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PromptReply, ServerMsg } from '@cosyee/shared';
import { Manager } from './claude/manager.js';
import { SessionStore } from './session/store.js';
import { DotState } from './state.js';
import { StateStore } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';
import { fakeMainHost } from './engine/testing/fakeMain.js';

const SID = '11111111-1111-4111-8111-111111111111';

describe('Manager prompt.reply 回执', () => {
  const stores = new TestStores();
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-prompt-reply-')); });
  afterEach(async () => {
    await stores.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function setup(opts: { hasRunner?: boolean; replyOk?: boolean } = {}) {
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
    const sessionStore = new SessionStore({ state: store, enginesFile: path.join(dir, 'session-engines.json'), log: () => {} });
    sessionStore.setConfig(SID, { model: 'sonnet', effort: 'medium' });
    const dots = new DotState(store);
    const m = new Manager({
      dual: fakeMainHost({}).dual,
      sessionStore,
      dots,
      sessions: Object.assign(testSessions(dots), { findCwd: async () => dir }),
    } as any);
    const replyFn = vi.fn((_id: string, _reply: PromptReply) => opts.replyOk ?? true);
    if (opts.hasRunner !== false) (m as any).runners.set(SID, { reply: replyFn });
    const received: ServerMsg[] = [];
    const otherReceived: ServerMsg[] = [];
    const client = { send: (msg: ServerMsg) => received.push(msg) };
    m.addClient(client);
    m.addClient({ send: (msg: ServerMsg) => otherReceived.push(msg) });
    return { m, client, received, otherReceived, sessionStore, replyFn };
  }

  it.each(['approve', 'revise'])('拒绝旧客户端的 %s，不转发给 runner', kind => {
    const { m, client, received, otherReceived, replyFn } = setup();
    m.handle(client, { t: 'prompt.reply', sessionId: SID, id: 'p1', reply: { kind } as never });
    expect(replyFn).not.toHaveBeenCalled();
    expect(received).toMatchObject([{ t: 'error', message: '回应类型不合法' }]);
    expect(otherReceived).toEqual([]);
  });

  it.each([true, false])('问答失效时返回 stale，不修改配置（hasRunner=%s）', hasRunner => {
    const { m, client, received, sessionStore, replyFn } = setup({ hasRunner, replyOk: false });
    m.handle(client, { t: 'prompt.reply', sessionId: SID, id: 'gone', reqId: 'req-3', reply: { kind: 'skip' } });
    expect(replyFn).toHaveBeenCalledTimes(hasRunner ? 1 : 0);
    expect(received).toEqual([
      { t: 'prompt.reply.result', sessionId: SID, id: 'gone', reqId: 'req-3', ok: false, reason: 'stale' },
    ]);
    expect(sessionStore.configOf(SID)).toEqual({ model: 'sonnet', effort: 'medium' });
  });

  it('普通问答和意图计时照常转发，回执只发给请求方', () => {
    const { m, client, received, otherReceived, replyFn } = setup();
    const holdPrompt = vi.fn(), retimePrompt = vi.fn();
    Object.assign(m['runners'].get(SID)!, { holdPrompt, retimePrompt });
    m.handle(client, { t: 'prompt.hold', sessionId: SID, id: 'i', hold: false, manual: true });
    m.handle(client, { t: 'prompt.retime', sessionId: SID, id: 'i', seconds: 30 });
    expect(holdPrompt.mock.calls).toEqual([['i', false, true]]);
    expect(retimePrompt.mock.calls).toEqual([['i', 30]]);
    m.handle(client, { t: 'prompt.reply', sessionId: SID, id: 'q', reply: { kind: 'skip' } });
    expect(replyFn.mock.calls).toEqual([['q', { kind: 'skip' }]]);
    expect(received).toEqual([{ t: 'prompt.reply.result', sessionId: SID, id: 'q', ok: true }]);
    expect(otherReceived).toEqual([]);
  });

  it('订阅快照在状态之后补发 auto 模式', async () => {
    const { m, client, received } = setup({ hasRunner: false });
    m.handle(client, { t: 'subscribe', sessionId: SID });
    await vi.waitFor(() => expect(received.some((x) => x.t === 'prompts')).toBe(true));
    const idx = received.findIndex((x) => x.t === 'status');
    expect(received[idx + 1]).toEqual({ t: 'mode', sessionId: SID, permissionMode: 'auto' });
  });
});
