import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ServerMsg } from '@cosyee/shared';
import { Manager } from './claude/manager.js';
import { DotState } from './state.js';
import { StateStore } from './workspaces.js';

const SID = '22222222-2222-4222-8222-222222222222';
const CONFIG = { model: 'opus', effort: 'high' } as const;

describe('新会话首条消息指定执行账号', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-newacct-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  function setup(validate: (acc: string) => any, withAccounts = true) {
    const pinned: [string, string, string][] = [];
    const m = new Manager({
      dots: new DotState(new StateStore(path.join(dir, 'state.json'))),
      ...(withAccounts
        ? { accounts: { validateTarget: validate, setPin: (id: string, acc: string, kind: string) => pinned.push([id, acc, kind]) } as any }
        : {}),
    } as any);
    const sent: any[] = [];
    (m as any).sendInternal = (...a: any[]) => sent.push(a);
    const got: ServerMsg[] = [];
    const client = { send: (msg: ServerMsg) => got.push(msg) } as any;
    const send = (extra: Record<string, unknown>) =>
      m.handle(client, { t: 'send', sessionId: SID, cwd: dir, text: '你好', config: CONFIG, ...extra } as any);
    return { m, pinned, sent, got, send };
  }

  it('isNew 带账号：先固定再发送', () => {
    const { pinned, sent, send } = setup(() => ({ ok: true, dir: '/acc2' }));
    send({ isNew: true, account: 'acc2' });
    expect(pinned).toEqual([[SID, 'acc2', 'pin']]);
    expect(sent).toHaveLength(1);
  });

  it('草稿已有探测进程时照样固定（投递前按账号不符重建进程）', () => {
    const { pinned, sent, send, m } = setup(() => ({ ok: true, dir: '/acc2' }));
    (m as any).runners.set(SID, { sessionId: SID, accountId: 'acc1', status: 'idle' });
    send({ isNew: true, account: 'acc2' });
    expect(pinned).toEqual([[SID, 'acc2', 'pin']]);
    expect(sent).toHaveLength(1);
  });

  it('账号无效：报错，不固定也不发送', () => {
    const { pinned, sent, got, send } = setup(() => ({ ok: false, code: 400, error: '该账号还没有登录' }));
    send({ isNew: true, account: 'acc2' });
    expect(pinned).toHaveLength(0);
    expect(sent).toHaveLength(0);
    expect(got.some((x) => x.t === 'error' && JSON.stringify(x).includes('该账号还没有登录'))).toBe(true);
  });

  it('不是新会话时忽略账号', () => {
    const { pinned, sent, send } = setup(() => ({ ok: true, dir: null }));
    send({ isNew: false, account: 'acc2' });
    expect(pinned).toHaveLength(0);
    expect(sent).toHaveLength(1);
  });

  it('未启用多账号时指定账号报错', () => {
    const { sent, got, send } = setup(() => ({ ok: true, dir: null }), false);
    send({ isNew: true, account: 'acc2' });
    expect(sent).toHaveLength(0);
    expect(got.some((x) => x.t === 'error')).toBe(true);
  });
});
