import { expect, it } from 'vitest';
import { runEngineConformance } from '../conformance/suite.js';
import { fixture } from './fake-adapter.js';

runEngineConformance('会话运行时 + 模拟驱动', () => fixture());
runEngineConformance('会话运行时 + 仅必备能力', () => fixture(false));

it.each([true, false])('外部 MCP 在真实请求中先可见再移除，活动清单恢复原 ID（可选能力 %s）', async (optional) => {
  const f = fixture(optional);
  try {
    const engine = await f.registry.get(f.type);
    for (const removed of [false, true]) {
      const session = await engine.open({ cwd: f.cwd, resources: removed ? { mcp: { remove: ['demo'] } } : {} });
      const scope = { sessionId: session.sessionId };
      const before = f.requests.length;
      await session.send({ messageId: 'probe-' + removed, content: [{ type: 'text', text: '工具清单' }] });
      await expect.poll(() => f.requests.length).toBe(before + 1);
      const names = f.requests[before].tools;
      const tools = await engine.tools(scope);
      const servers = await engine.mcp(scope);
      if (!removed) {
        expect(names).toContain('echo');
        expect(tools).toContainEqual(expect.objectContaining({ id: 'mcp__demo__echo', name: 'echo', visible: true }));
        expect(servers).toContainEqual(expect.objectContaining({ name: 'demo', state: 'connected', toolIds: ['mcp__demo__echo'] }));
      } else {
        expect(names).not.toContain('echo');
        expect(tools.some(t => t.id === 'mcp__demo__echo')).toBe(false);
        expect(servers.some(s => s.name === 'demo')).toBe(false);
      }
      await session.close();
    }
  } finally { await f.dispose(); }
});

