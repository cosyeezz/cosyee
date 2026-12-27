import { testSessionStore } from './engine/testing/testDual.js';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionConfig } from '@cosyee/shared';
import { expect, it, vi } from 'vitest';
import { TestStores } from '../test-setup/state-stores.js';
import { Manager } from './claude/manager.js';
import { fakeMainHost } from './engine/testing/fakeMain.js';
import { testSessionPorts } from './session/sessionFixture.js';
import { DotState } from './state.js';
import { StateStore } from './workspaces.js';

const CFG: SessionConfig = { model: 'sonnet', effort: 'low' };

it('忘记会话、停止账号、全部重置时，清掉对应会话的提醒、工具公告与压缩状态', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'cosyee-compact-flow-'));
  const host = fakeMainHost();
  const stores = new TestStores();
  const dots = new DotState(stores.track(new StateStore(join(cwd, 'state.json'))));
  const manager = new Manager({ sessionStore: testSessionStore(), dots, ...testSessionPorts(dots), dual: host.dual });
  try {
    const client = { id: 'c1', send: vi.fn() };
    manager.addClient(client);
    const { advisors, announced, compactFlows } = manager as unknown as
      { advisors: Map<string, unknown>; announced: Map<string, unknown>; compactFlows: Set<string> };
    const [sid1, sid2] = [randomUUID(), randomUUID()] as [string, string];
    const has = (id: string) => [advisors, announced, compactFlows].map(map => map.has(id));
    for (const id of [sid1, sid2]) {
      manager.handle(client, { t: 'send', sessionId: id, cwd, isNew: true, text: '你好', config: CFG, id: randomUUID() });
      await vi.waitFor(() => expect(host.last(id).sends).toHaveLength(1));
      await host.dual.local.mailbox.whenIdle(id);
      manager['advisorFor'](id);
      announced.set(id, { deny: [], disabledAgents: [] });
      const runner = host.last(id);
      runner.finish();
      runner.progress = { origin: 'manual', phase: 'check', startedAt: 1 };
      runner.compress('compact');
      expect(has(id)).toEqual([true, true, true]);
    }

    manager.forgetSession(sid1);
    expect(has(sid1)).toEqual([false, false, false]);
    expect(has(sid2)).toEqual([true, true, true]);

    await manager.stopAccounts(() => true, 2000);
    expect(has(sid2)).toEqual([false, false, false]);

    manager['advisorFor'](sid1);
    announced.set(sid1, { deny: [], disabledAgents: [] });
    await manager.resetAll(2000);
    expect([advisors.size, announced.size, compactFlows.size]).toEqual([0, 0, 0]);
  } finally {
    await manager.shutdown();
    await stores.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});
