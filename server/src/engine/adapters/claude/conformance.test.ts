import { fileAccountSites } from '../../host/claudeAccounts.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, vi } from 'vitest';
import type { AccountEntry } from '@cosyee/shared';
import type { EngineRegistry } from '../../contract.js';
import { runEngineConformance } from '../../conformance/suite.js';
import { createHostTestRegistry } from '../../runtime/testing.js';
import { FakeClaude } from './fake.js';
import { createClaudeAdapter } from './index.js';

beforeAll(() => { vi.stubEnv('COSYEE_CLAUDE', 'fake-claude'); });
afterAll(() => { vi.unstubAllEnvs(); });

runEngineConformance('Claude stream-json', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-contract-'));
  const cli = new FakeClaude(root);
  const machine = 'local';
  const list: AccountEntry[] = ['default', 'extra', 'disabled'].map(id => ({
    id, label: id, name: null, plan: null, loggedIn: true, disabled: id === 'disabled',
    isDefault: id === 'default', active: id === 'default',
  }));
  await fs.writeFile(path.join(root, 'SKILL.md'), '用模拟工具查询');
  let sessions: EngineRegistry;
  const adapter = createClaudeAdapter({ ...fileAccountSites(),
    machine, baseHome: root, version: async () => '2.1.351',
    // 测试宿主用公开的用户帧作元数据源，不从脚本或模型请求推测。
    async messageMeta(native, ids) {
      const found = new Map<string, Record<string, unknown>>();
      const wanted = new Set(ids);
      const session = await sessions.session(native.id);
      const { epoch, lastSeq } = await session.info();
      if (!lastSeq) return found;
      for await (const event of session.events({ epoch, seq: 0 })) {
        if (event.kind === 'message') {
          const msg = event.data as { type: string; id: string; meta?: Record<string, unknown> };
          if (msg.type === 'cosyee_user' && wanted.has(msg.id) && msg.meta) found.set(msg.id, msg.meta);
        }
        if (event.seq >= lastSeq || event.kind === 'snapshot') break;
      }
      return found;
    },
    accounts: {
      listAsync: async () => ({ list }), dirFor: id => list.some(a => a.id === id) ? null : undefined,
      activeId: () => 'default', subagentClaudeId: () => 'extra',
      sessionAccountState: () => ({ id: 'default', missing: false }),
    },
  });
  const registry = createHostTestRegistry([adapter], {
    machine, workRoot: root, spawn: cli.spawn,
    skills: [{ name: 'demo', id: 'demo', source: 'project', mode: 'on', dir: root }],
  });
  sessions = registry;
  let unregister = registry.registrations.get(adapter.type)!;
  return {
    registry, type: adapter.type, machine, cwd: root,
    unavailableAccount: { machine, type: adapter.type, accountId: 'disabled' },
    script(steps) { cli.scripts.push(steps); },
    release(id) { cli.wait(id).release(); },
    lastRequest: () => cli.requests.at(-1) ?? null,
    holdClose: id => cli.hold(id),
    setEgress: registry.setEgress,
    disposeEngine: () => unregister(),
    registerEngine() { unregister = registry.register(adapter); },
    async dispose() {
      try { await registry.dispose(); }
      finally { await fs.rm(root, { recursive: true, force: true }); }
    },
  };
});
