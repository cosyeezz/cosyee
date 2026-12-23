import { afterEach, expect, it } from 'vitest';
import { HANDOFF_BLOCK, type SessionConfig } from '@cosyee/shared';
import { CONFIG, crashFixture, SID, until, type Host } from './crashFixture.js';

let f: ReturnType<typeof crashFixture>;
afterEach(() => f.dispose());

async function say(h: Host, text: string, permissionMode: 'plan' | 'auto', isNew = false) {
  const config: SessionConfig = { ...CONFIG, permissionMode };
  const mark = h.raw().length;
  h.manager['configs']!.set(SID, config);
  h.manager['sendInternal'](SID, h.cwd, text, config, { msgId: crypto.randomUUID(), mode: 'later', isNew });
  const users = () => h.raw().slice(mark).filter(t => t.user !== undefined);
  await until(() => users().length && h.manager['runners'].get(SID)?.status === 'idle', text);
  expect(users()).toHaveLength(1);
  expect(users()[0]!.user).toContain(text);
  return users()[0]!;
}

async function restart(h: Host) {
  const home = f.crash();
  await h.close();
  const next = f.boot(home);
  next.recover();
  return next;
}

it('Codex 计划首条、第二条和重启续聊都只读，切自动后放开沙箱', async () => {
  f = crashFixture('codex');
  const h = f.boot();
  const first = await say(h, '新会话首条', 'plan', true);
  const second = await say(h, '第二条', 'plan');
  const n = await restart(h);
  const resumed = await say(n, '重启后续聊', 'plan');
  const auto = await say(n, '切自动', 'auto');
  expect(f.starts().map(t => t.resume)).toEqual([false, true]);
  expect([first, second, resumed, auto].map(t => t.sandbox)).toEqual(['readOnly', 'readOnly', 'readOnly', 'dangerFullAccess']);
}, 60_000);

it('Claude 新建和重启都以 plan 启动，首条计划消息带交接说明', async () => {
  f = crashFixture();
  const h = f.boot();
  const first = await say(h, '新会话首条', 'plan', true);
  const resumed = await say(await restart(h), '重启后续聊', 'plan');
  expect(f.starts().map(t => [t.resume, t.mode])).toEqual([[false, 'plan'], [true, 'plan']]);
  expect([first.user, resumed.user]).toEqual([expect.stringContaining(HANDOFF_BLOCK), expect.stringContaining(HANDOFF_BLOCK)]);
}, 60_000);
