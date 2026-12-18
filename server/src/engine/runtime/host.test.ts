import { expect, it, vi } from 'vitest';
import type { CosyeeToolSpec, EngineAdapter, HostServices } from '../contract.js';
import { fixture } from './fake-adapter.js';
import { memoryPair } from './fake-link.js';
import { exposeHost } from './sandbox.js';

const cosyeeTools: CosyeeToolSpec[] = ['read', 'ask', 'plan'].map((category) => ({
  category, name: category, description: category, inputSchema: {},
}));

it('工具、API 和适配器回调绑定账号与会话，工具白名单及取消立即生效', async () => {
  const callTool = vi.fn<HostServices['callTool']>(async () => ({ content: [{ type: 'text', text: 'ok' }] }));
  const api = vi.fn<HostServices['api']>(async () => ({ url: 'http://fake.invalid', token: '' }));
  const f = fixture(true, { callTool, api, cosyeeTools });
  const create = vi.spyOn(f.adapter, 'createDriver');
  f.adapter.hostCall = vi.fn<NonNullable<EngineAdapter['hostCall']>>(async (_, payload, ctx) => ({ payload, ...ctx }));
  const engine = await f.registry.get(f.type);
  const s = await engine.open({ cwd: f.cwd, unattended: true });
  const other = await engine.open({ cwd: f.cwd, account: (await engine.accounts())[1].ref });
  const { host } = create.mock.calls[0][0];
  const sessionId = s.sessionId;
  const call = { name: 'read', args: {}, sessionId };
  const [link, guest] = memoryPair();
  const off = exposeHost(link, host);
  try {
    await expect(host.callTool(call)).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    await Promise.all([s.warm(), other.warm()]);
    await expect(guest.call('host.callTool', call)).resolves.toEqual({ content: [{ type: 'text', text: 'ok' }] });
    expect(callTool.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
    await guest.call('host.api', { sessionId });
    expect(api).toHaveBeenCalledWith(sessionId);
    await expect(guest.call('host.call', { op: 'test', payload: { accountId: 'b' }, sessionId }))
      .resolves.toEqual({ payload: { accountId: 'b' }, accountId: 'a', sessionId });
    for (const name of ['ask', 'plan', 'other']) {
      await expect(host.callTool({ ...call, name })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    }
    await expect(host.api(other.sessionId)).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    await expect(host.call('test', {}, { sessionId: other.sessionId })).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    await expect(host.callTool(call, { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'CANCELLED' });
    await s.configure({ resources: { tools: { only: ['mcp__cosyee__read'] } } });
    await host.callTool(call);
    await s.configure({ resources: { tools: { disable: ['mcp__cosyee__read'] } } });
    await expect(host.callTool(call)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await s.close();
    await expect(host.api(sessionId)).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    expect(callTool).toHaveBeenCalledTimes(2);
    expect(api).toHaveBeenCalledOnce();
    off();
    await expect(guest.call('host.api', { sessionId })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  } finally { off(); link.close(); await f.dispose(); }
});
