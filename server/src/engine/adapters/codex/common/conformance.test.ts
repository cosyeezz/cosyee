import { expect, it, vi } from 'vitest';
import { scripted } from './conformance.js';
import { mcp } from './fixture.js';

it.each(['codex', 'agy'] as const)('%s 外部 MCP 仅经桥调用，移除服务后当前轮旧地址立即拒绝', async type => {
  const f = await scripted(type);
  try {
    const engine = await f.registry.get(type);
    const session = await engine.open({ cwd: f.cwd });
    f.script([{ kind: 'gate', id: 'hold' }]);
    await session.send({ messageId: 'echo', content: [{ type: 'text', text: 'echo' }] });
    await vi.waitFor(async () => expect((await f.lastRequest())?.tools).toContain('echo'));
    const scope = { cwd: f.cwd, sessionId: session.sessionId };
    expect(await engine.mcp(scope)).toContainEqual(expect.objectContaining({
      name: 'demo', state: 'connected', toolIds: ['mcp__demo__echo'],
    }));
    // Agy 探测也会创建空会话，取实际发起本轮请求的最后一次启动。
    const { p } = f.wire.filter(r => r.method === (type === 'codex' ? 'thread/start' : 'session/new')).at(-1)!;
    expect(p.config?.['mcp_servers.demo']).toBeUndefined();
    expect(p.mcpServers ?? []).not.toContainEqual(expect.objectContaining({ name: 'demo' }));
    const url = p.config?.['mcp_servers.cosyee']?.url ?? p.mcpServers.find((s: { name: string }) => s.name === 'cosyee').url;
    const call = () => mcp(url, 'tools/call', { name: 'echo', arguments: { x: 1 } });
    expect(await call()).toMatchObject({ content: [{ text: '{"x":1}' }] });
    const result = await session.configure({ resources: { mcp: { remove: ['demo'] } } });
    expect(result.fields.mcp?.error).toBeUndefined();
    expect(session.state().turn).toBeTruthy();
    expect(await call()).toMatchObject({ isError: true });
  } finally {
    await f.release('hold');
    await f.dispose();
  }
});
