import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { CapabilityToolSpec, HostServices } from '../contract.js';
import { createCosyeeMcp, listenCosyeeMcp } from './mcp.js';

const spec: CapabilityToolSpec = {
  name: 'lookup', description: 'lookup', category: 'read', inputSchema: { type: 'object' },
};
const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
const call = {
  jsonrpc: '2.0', id: 'request', method: 'tools/call',
  params: { name: 'lookup', arguments: { q: 'test' }, sessionId: 'wrong', _meta: { 'cosyee/toolUseId': 'wrong' } },
};

function fixture() {
  const callTool = vi.fn<HostServices['callTool']>().mockResolvedValue({
    content: [{ type: 'text', text: 'ok' }, { type: 'image', data: 'sample', mediaType: 'image/png' }],
  });
  const mcp = createCosyeeMcp({ callTool }, 'session', [spec]);
  return { mcp, callTool };
}

async function httpFixture() {
  const { mcp, callTool } = fixture();
  const endpoint = await listenCosyeeMcp(mcp);
  onTestFinished(async () => {
    mcp.close();
    await endpoint.close();
  });
  const post = (message: unknown, signal?: AbortSignal) => fetch(endpoint.url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(message), signal,
  });
  return { mcp, callTool, endpoint, post };
}

describe('Cosyee MCP 入口', () => {
  it('SDK 握手和清单只带 MCP 定义，通知不返回响应', async () => {
    const { mcp } = fixture();
    expect(await mcp.handle({ method: 'initialize', id: 0, params: { protocolVersion: '2024-11-05' } }))
      .toMatchObject({
        id: 0,
        result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'cosyee', version: '1.0.0' } },
      });
    expect(await mcp.handle({ method: 'notifications/initialized' })).toBeUndefined();
    expect(await mcp.handle(list)).toEqual({
      jsonrpc: '2.0', id: 1,
      result: { tools: [{ name: 'lookup', description: 'lookup', inputSchema: { type: 'object' } }] },
    });
    expect(await mcp.handle({ method: 'other', id: 2 })).toMatchObject({ error: { code: -32601 } });
  });

  it('绑定会话、回合和工具调用，图片类型转为 MCP mimeType', async () => {
    const { mcp, callTool } = fixture();
    const result = await mcp.handle(call, { turnId: 'turn', toolUseId: 'id' });
    expect(callTool).toHaveBeenCalledWith({
      sessionId: 'session', turnId: 'turn', toolUseId: 'id', name: 'lookup', args: { q: 'test' },
    }, { signal: expect.any(AbortSignal) });
    expect(result).toEqual({
      jsonrpc: '2.0', id: 'request',
      result: { content: [{ type: 'text', text: 'ok' }, { type: 'image', data: 'sample', mimeType: 'image/png' }] },
    });
  });

  it('清单不受入参和上次回应的修改影响，恢复启动时的权限后可再次调用', async () => {
    const input = structuredClone(spec);
    const callTool = vi.fn<HostServices['callTool']>().mockResolvedValue({ content: [] });
    const mcp = createCosyeeMcp({ callTool }, 'session', [input]);
    input.inputSchema.type = 'string';
    const response = await mcp.handle(list);
    if (!response || !('result' in response)) throw new Error('缺少工具清单');
    (response.result.tools as Pick<CapabilityToolSpec, 'inputSchema'>[])[0].inputSchema.type = 'number';
    expect(await mcp.handle(list)).toMatchObject({ result: { tools: [{ inputSchema: { type: 'object' } }] } });
    mcp.update([]);
    expect(await mcp.handle(call)).toMatchObject({ result: { isError: true } });
    mcp.update([spec]);
    expect(await mcp.handle({ ...call, params: { name: 'lookup' } })).toMatchObject({ result: { content: [] } });
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(callTool.mock.calls[0][0].args).toEqual({});
  });

  it('拒绝错误版本、非法 id、缺少名称和已取消请求，不触发宿主调用', async () => {
    const { mcp, callTool } = fixture();
    for (const invalid of [null, [], { ...call, jsonrpc: '1.0' }, { ...call, id: {} }]) {
      expect(await mcp.handle(invalid)).toMatchObject({ error: { code: -32600 } });
    }
    expect(await mcp.handle({ ...call, params: {} })).toMatchObject({ error: { code: -32602 } });
    expect(await mcp.handle(call, { signal: AbortSignal.abort() })).toMatchObject({ error: { code: -32800 } });
    expect(callTool).not.toHaveBeenCalled();
  });

  it('调用权限实时收紧，新增项直到重启前不开放，拒绝未知工具和畸形调用', async () => {
    const { mcp, callTool } = fixture();
    mcp.update([{ ...spec, name: 'other' }]);
    expect(await mcp.handle(list)).toMatchObject({ result: { tools: [] } });
    expect(await mcp.handle(call)).toMatchObject({ result: { isError: true } });
    expect(await mcp.handle({ ...call, params: { name: 'other' } })).toMatchObject({ result: { isError: true } });
    expect(await mcp.handle({ ...call, params: { name: 'lookup', arguments: [] } })).toMatchObject({ error: { code: -32602 } });
    expect(await mcp.handle({ ...call, id: undefined })).toBeUndefined();
    expect(callTool).not.toHaveBeenCalled();
  });

  it('拒绝重名和同名更换定义，恢复原定义后仅调用一次', async () => {
    const { mcp, callTool } = fixture();
    for (const next of [[spec,spec], [{...spec, description:'changed'}], [{...spec,inputSchema:{ type:'string' }}]]) {
      mcp.update(next);
      expect(await mcp.handle(list)).toMatchObject({result:{tools:[]}});
      expect(await mcp.handle(call)).toMatchObject({result:{isError:true}});
    }
    expect(callTool).not.toHaveBeenCalled();
    mcp.update([spec]);
    await mcp.handle(call);
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it.each(['cancel', 'close', 'signal'])('%s 中止在途调用，拒绝并发重复 id', async kind => {
    const { mcp, callTool } = fixture();
    const controller = new AbortController();
    callTool.mockImplementationOnce(async (_, opts) => new Promise((_, reject) => {
      opts?.signal?.addEventListener('abort', () => reject(new Error('stop')));
    }));
    const pending = mcp.handle(call, { signal: controller.signal });
    expect(await mcp.handle(call)).toMatchObject({ error: { code: -32600 } });
    if (kind === 'close') mcp.close();
    if (kind === 'signal') controller.abort();
    if (kind === 'cancel') await mcp.handle({ method: 'notifications/cancelled', params: { requestId: 'request' } });
    expect(await pending).toMatchObject({ error: { code: -32800 } });
    expect(callTool).toHaveBeenCalledTimes(1);
    if (kind === 'close') expect(await mcp.handle(call)).toMatchObject({ error: { code: -32000 } });
    else expect(await mcp.handle(call)).toMatchObject({ result: { content: expect.any(Array) } });
  });

  it('不回显宿主异常中的私有数据，透传显式工具错误', async () => {
    const { mcp, callTool } = fixture();
    callTool.mockRejectedValueOnce(new Error('internal details'));
    const failure = await mcp.handle(call);
    expect(failure).toMatchObject({ result: { isError: true } });
    expect(JSON.stringify(failure)).not.toContain('internal details');
    callTool.mockResolvedValueOnce({ isError: true, content: [{ type: 'text', text: 'disabled' }] });
    expect(await mcp.handle(call)).toMatchObject({ result: { isError: true, content: [{ text: 'disabled' }] } });
  });

  it('宿主未响应取消时释放请求 id，取消不波及其他调用', async () => {
    const { mcp, callTool } = fixture();
    callTool.mockImplementation(() => new Promise(() => {}));
    const first = mcp.handle(call);
    const second = mcp.handle({ ...call, id: 0 });
    await mcp.handle({ method: 'notifications/cancelled', params: { requestId: 'request' } });
    expect(callTool.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(callTool.mock.calls[1][1]?.signal?.aborted).toBe(false);
    expect(await first).toMatchObject({ id: 'request', error: { code: -32800 } });
    callTool.mockResolvedValueOnce({ content: [] });
    expect(await mcp.handle(call)).toMatchObject({ result: { content: [] } });
    mcp.close();
    expect(await second).toMatchObject({ id: 0, error: { code: -32800 } });
  });

  it('close 同时中止全部并发在途调用（等价于旧 abortAll）', async () => {
    const { mcp, callTool } = fixture();
    callTool.mockImplementation(() => new Promise(() => {}));
    const p1 = mcp.handle({ ...call, id: 'c1' });
    const p2 = mcp.handle({ ...call, id: 'c2' });
    await vi.waitFor(() => expect(callTool).toHaveBeenCalledTimes(2));
    const s1 = callTool.mock.calls[0][1]?.signal;
    const s2 = callTool.mock.calls[1][1]?.signal;
    expect(s1?.aborted).toBe(false);
    expect(s2?.aborted).toBe(false);
    mcp.close();
    expect(s1?.aborted).toBe(true);
    expect(s2?.aborted).toBe(true);
    expect(await p1).toMatchObject({ id: 'c1', error: { code: -32800 } });
    expect(await p2).toMatchObject({ id: 'c2', error: { code: -32800 } });
    expect(await mcp.handle({ ...call, id: 'c3' })).toMatchObject({ id: 'c3', error: { code: -32000 } });
  });

  it('独立回环 HTTP 入口拒绝错误路径和浏览器来源，POST 转发', async () => {
    const { endpoint, callTool, post } = await httpFixture();
    expect(new URL(endpoint.url).hostname).toBe('127.0.0.1');
    expect((await fetch(new URL('/', endpoint.url))).status).toBe(404);
    expect((await fetch(endpoint.url)).status).toBe(405);
    const browser = await fetch(endpoint.url, {
      method: 'POST', headers: { Origin: 'https://invalid.local' }, body: JSON.stringify(call),
    });
    expect(browser.status).toBe(404);
    expect((await post({ method: 'notifications/initialized' })).status).toBe(202);
    expect(await (await post(list)).json()).toMatchObject({ result: { tools: [{ name: 'lookup' }] } });
    expect(await (await post(call)).json()).toMatchObject({ id: 'request', result: { content: expect.any(Array) } });
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it('HTTP 热禁用即时收窄清单，拒绝新工具并向宿主隐藏客户端伪造的归属', async () => {
    const { mcp, callTool, post } = await httpFixture();
    mcp.update([{ ...spec, name: 'new' }]);
    expect(await (await post(list)).json()).toMatchObject({ result: { tools: [] } });
    for (const name of ['lookup', 'new']) {
      expect(await (await post({ ...call, params: { name } })).json()).toMatchObject({ result: { isError: true } });
    }
    expect(callTool).not.toHaveBeenCalled();
    mcp.update([spec]);
    callTool.mockRejectedValueOnce(new Error('internal details'));
    const failed = await (await post(call)).json();
    expect(failed).toMatchObject({ result: { isError: true } });
    expect(JSON.stringify(failed)).not.toContain('internal details');
    expect(callTool.mock.calls[0][0]).toStrictEqual({
      sessionId: 'session', name: 'lookup', args: { q: 'test' }, turnId: undefined, toolUseId: undefined,
    });
  });

  it('HTTP 拒绝畸形和超限报文，协议错误返回 JSON-RPC，入口仍可用', async () => {
    const { endpoint, post, callTool } = await httpFixture();
    const raw = (body: string) => fetch(endpoint.url, { method: 'POST', body });
    expect((await raw('{')).status).toBe(400);
    expect((await raw(' '.repeat(8 * 1024 * 1024 + 1))).status).toBe(413);
    const invalid = await post({ ...call, params: { name: 'lookup', arguments: null } });
    expect(invalid.status).toBe(200);
    expect(await invalid.json()).toMatchObject({ id: 'request', error: { code: -32602 } });
    expect(await (await post({ id: 0, method: 'ping' })).json()).toEqual({ jsonrpc: '2.0', id: 0, result: {} });
    expect(callTool).not.toHaveBeenCalled();
  });

  it.each(['notification', 'disconnect', 'close'])('HTTP %s 取消在途请求并释放调用', async kind => {
    const { endpoint, callTool, post } = await httpFixture();
    callTool.mockImplementationOnce(() => new Promise(() => {}));
    const client = new AbortController();
    const pending = post(call, client.signal).catch(() => null);
    await vi.waitFor(() => expect(callTool).toHaveBeenCalledTimes(1));
    const signal = callTool.mock.calls[0][1]?.signal;
    if (kind === 'notification') {
      const cancel = await post({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: call.id } });
      expect(cancel.status).toBe(202);
      expect(await (await pending)?.json()).toMatchObject({ id: call.id, error: { code: -32800 } });
    } else {
      if (kind === 'disconnect') client.abort();
      else await endpoint.close();
      expect(await pending).toBeNull();
    }
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    if (kind === 'close') await expect(post(list)).rejects.toThrow();
    else expect(await (await post(call)).json()).toMatchObject({ id: call.id, result: { content: expect.any(Array) } });
  });
});
