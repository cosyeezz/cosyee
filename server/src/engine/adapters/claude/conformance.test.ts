import { fileAccountSites } from '../../host/claudeAccounts.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { AccountEntry } from '@cosyee/shared';
import type { EngineRegistry } from '../../contract.js';
import type { ConformanceFixture } from '../../conformance/fixture.js';
import { demoMcp } from '../../runtime/fake-adapter.js';
import { runEngineConformance } from '../../conformance/suite.js';
import { createHostTestRegistry } from '../../runtime/testing.js';
import { FakeClaude } from './fake.js';
import { createClaudeAdapter } from './index.js';

beforeAll(() => { vi.stubEnv('COSYEE_CLAUDE', 'fake-claude'); });
afterAll(() => { vi.unstubAllEnvs(); });

async function conforming(): Promise<ConformanceFixture & { cli: FakeClaude }> {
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
  const options = demoMcp({
    machine, workRoot: root, spawn: cli.spawn,
    skills: [{ name: 'demo', id: 'demo', source: 'project', mode: 'on', dir: root }],
  });
  // 空闲探测只返回外部服务占位项，不能让它遮住 demoMcp 的项目目录。会话清单原样传递。
  const resources = options.resources!;
  const registry = createHostTestRegistry([adapter], { ...options, resources: { ...resources,
    mcp: (r, seen) => resources.mcp!(r, r.sessionId || !seen ? seen : {
      ...seen, mcp: seen.mcp.filter(m => m.state !== 'unknown' || m.name !== 'demo'),
    }),
  } });
  sessions = registry;
  let unregister = registry.registrations.get(adapter.type)!;
  return {
    cli, registry, type: adapter.type, machine, cwd: root,
    unavailableAccount: { machine, type: adapter.type, accountId: 'disabled' },
    script(steps) { cli.scripts.push(steps); },
    release(id) { cli.wait(id).release(); },
    lastRequest() {
      const request = cli.requests.at(-1);
      // 共用套件按公开名比较，保留 fake 记录的原始 SDK 工具名供下方验证。
      return request ? { ...request, tools: request.tools.map(t => t.replace(/^mcp__cosyee__/, '')) } : null;
    },
    holdClose: id => cli.hold(id),
    setEgress: registry.setEgress,
    disposeEngine: () => unregister(),
    registerEngine() { unregister = registry.register(adapter); },
    async dispose() {
      try { await registry.dispose(); }
      finally { await fs.rm(root, { recursive: true, force: true }); }
    },
  };
}

runEngineConformance('Claude stream-json', conforming);

it('Claude 会话通过 SDK 枚举 demo MCP，撤权后不再投影', async () => {
  const f = await conforming();
  try {
    const engine = await f.registry.get(f.type, f.machine);
    const session = await engine.open({ cwd: f.cwd });
    const scope = { sessionId: session.sessionId };
    async function run() {
      for await (const event of session.events()) {
        if (event.kind === 'snapshot') {
          expect((await session.send({ messageId: crypto.randomUUID(), content: [{ type: 'text', text: '开始' }] })).state).toBe('started');
        }
        if (event.kind === 'turn.end') {
          expect(event.data.outcome).toBe('ok');
          return f.cli.requests.at(-1)!.tools;
        }
      }
      throw Error('未收到 turn.end');
    }
    expect(await run()).toContain('mcp__cosyee__echo');
    expect(await engine.mcp(scope)).toContainEqual(expect.objectContaining({ name: 'demo', state: 'connected', toolIds: ['mcp__demo__echo'] }));
    expect((await session.configure({ resources: { mcp: { remove: ['demo'] } } })).fields.mcp?.error).toBeUndefined();
    expect(await run()).not.toContain('mcp__cosyee__echo');
    expect((await engine.tools(scope)).map(t => t.id)).not.toContain('mcp__demo__echo');
  } finally { await f.dispose(); }
});
