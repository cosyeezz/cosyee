import { expect, it, vi } from 'vitest';
import { discoverMcp } from './mcpClient.js';
import type { McpConnection } from './mcpConnection.js';

const init = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } };
const tool = (name: string, schema = {}) => ({ name, inputSchema: { type: 'object', ...schema } });
const page = { tools: [tool('echo')] };
const text = { type: 'text', text: 'ok' };
function fixture(...responses: Record<string, unknown>[]) {
  const controller = new AbortController();
  const request = vi.fn<McpConnection['request']>(async () => { throw new Error('private'); });
  for (const response of responses) request.mockResolvedValueOnce(response);
  const notify = vi.fn<McpConnection['notify']>().mockResolvedValue(undefined);
  const open = (privateValues?: readonly string[]) => discoverMcp({ request, notify, close: async () => {} }, controller.signal, privateValues);
  return { controller, signal: controller.signal, request, notify, open };
}

it('negotiates a supported version and initializes before paging with opaque cursors', async () => {
  const { open, request, notify, signal } = fixture(init, { ...page, nextCursor: ' a ' },
    { tools: [{ ...tool('more'), private: 'hidden' }] }, { content: [text] });
  const client = await open();
  expect(request).toHaveBeenNthCalledWith(1, 'initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'cosyee', version: '1' },
  }, signal);
  expect(notify).toHaveBeenCalledWith('notifications/initialized', {}, signal);
  expect(notify.mock.invocationCallOrder[0]).toBeGreaterThan(request.mock.invocationCallOrder[0]);
  expect(notify.mock.invocationCallOrder[0]).toBeLessThan(request.mock.invocationCallOrder[1]);
  expect(request).toHaveBeenNthCalledWith(2, 'tools/list', {}, signal);
  expect(request).toHaveBeenNthCalledWith(3, 'tools/list', { cursor: ' a ' }, signal);
  expect(client.tools).toEqual(['echo', 'more'].map(name => ({ ...tool(name), description: '' })));
  expect(await client.call('more', { x: 1 }, signal)).toEqual({ content: [text] });
  expect(request).toHaveBeenLastCalledWith('tools/call', { name: 'more', arguments: { x: 1 } }, signal);
});

it('rejects failed handshakes, bad pages, cursor loops and excessive lists without partial discovery', async () => {
  for (const responses of [[], [{}], [{ protocolVersion: 'unknown' }], [init, { tools: {} }],
    [init, { ...page, nextCursor: 1 }], [init, { ...page, nextCursor: 'x' }],
    [init, { ...page, nextCursor: 'x' }, { tools: [], nextCursor: 'x' }],
    [init, { tools: Array(4097).fill(tool('a')) }],
    [init, ...Array.from({ length: 256 }, (_, i) => ({ tools: [], nextCursor: String(i) }))]]) {
    const { open, notify, request } = fixture(...responses);
    await expect(open()).rejects.toThrow(/^工具发现失败$/);
    if (responses[0] !== init) expect(notify).not.toHaveBeenCalled();
    const missingReply = !responses.length || (responses.length === 2 && responses[0] === init && 'nextCursor' in responses[1] && responses[1].nextCursor === 'x');
    expect(request).toHaveBeenCalledTimes(responses.length + Number(missingReply));
  }
  const { open, notify, request } = fixture(init, page);
  notify.mockRejectedValueOnce(new Error('private'));
  await expect(open()).rejects.toThrow(/^工具发现失败$/);
  expect(request).toHaveBeenCalledTimes(1);
});

it('invalidates duplicates across pages even if the first or last schema is invalid', async () => {
  const bad = { properties: { x: { items: null } } };
  const { open, signal, request } = fixture(init,
    { tools: [tool('a'), tool('b', bad), tool('c'), tool('ok')], nextCursor: 'x' },
    { tools: [tool('a', bad), tool('b'), tool('c'), tool('c')] });
  const client = await open();
  expect(client.tools.map(t => t.name)).toEqual(['ok']);
  for (const name of ['a', 'b', 'c', 'absent']) expect((await client.call(name, {}, signal)).isError).toBe(true);
  expect((await client.call('ok', null!, signal)).isError).toBe(true);
  expect(request).toHaveBeenCalledTimes(3);
});

it('checks nested schema structure without compiling patterns or resolving remote references', async () => {
  const schema = { $defs: { node: { anyOf: [{ type: ['string', 'null'] }, { $ref: '#/$defs/node' }] } },
    properties: { value: { $ref: '#/$defs/node' }, flag: true }, additionalProperties: false };
  const bad = [{ type: 'bad' }, { type: [] }, { type: ['string', 'string'] }, { required: ['a', 'a'] },
    { required: [1] }, { properties: [] }, { additionalProperties: 1 }, { items: [null] }, { anyOf: [] },
    { oneOf: [{}, 1] }, { enum: [] }, { minimum: '0' }, { minItems: -1 }, { pattern: {} },
    { $ref: 'https://example.invalid/schema' }, { $ref: '#/$defs/missing' }, { $dynamicRef: 'remote' }];
  const { open } = fixture(init, { tools: [null, { name: 'missing' }, tool('wrong', { type: 'array' }),
    ...bad.map((x, i) => tool(String(i), { properties: { v: x } })), tool('ok', schema)] });
  expect((await open()).tools).toEqual([{ ...tool('ok', schema), description: '' }]);
});

it('strips annotations only at schema positions without changing references or the source', async () => {
  const annotations = { default: 1, examples: [2], $comment: 'note', 'x-extra': true };
  const literal = { const: annotations, enum: [annotations] };
  const ref = { $ref: '#/$defs/x-~1~0' };
  const schema = { ...annotations, $defs: { 'x-/~': { ...annotations, ...literal } },
    properties: { default: annotations, examples: annotations, $comment: annotations, 'x-field': ref },
    dependencies: { default: ['examples'], examples: { anyOf: [{ items: [annotations] }] } } };
  const { open } = fixture(init, { tools: [tool('ok', schema), tool('bad', { ...annotations, $ref: '#/default' })] });
  expect((await open()).tools).toEqual([{ ...tool('ok', {
    $defs: { 'x-/~': literal }, properties: { default: {}, examples: {}, $comment: {}, 'x-field': ref },
    dependencies: { default: ['examples'], examples: { anyOf: [{ items: [{}] }] } },
  }), description: '' }]);
  expect(schema.properties.default.default).toBe(1);
});

it('blocks private declarations and invalidates duplicate routes across pages', async () => {
  const secret = 'token"\\value';
  const { open, request, signal } = fixture(init, { tools: [tool('ok'), tool('dup'), tool('prefix-private'),
    { ...tool('desc'), description: `has ${secret}` }, tool('key', { properties: { [secret]: {} } }),
    tool('nested', { properties: { x: { enum: [{ value: secret }] } } })], nextCursor: 'next' },
  { tools: [tool('dup', { title: secret })] });
  const client = await open(['', secret, 'private']);
  expect(client.tools.map(t => t.name)).toEqual(['ok']);
  for (const name of ['dup', 'desc', 'prefix-private', 'key', 'nested']) {
    expect((await client.call(name, {}, signal)).isError).toBe(true);
  }
  expect(request).toHaveBeenCalledTimes(3);
});

it('ignores private values in fields not delivered to the model', async () => {
  const { open, signal } = fixture(init, { tools: [{ ...tool('ok', { default: 'TEST_CONFIG' }), privateTarget: 'TEST_CONFIG' }] },
    { content: [{ ...text, privateTarget: 'TEST_CONFIG' }], structuredContent: { value: 'TEST_CONFIG' } });
  const client = await open(['TEST_CONFIG']);
  expect(client.tools).toEqual([{ ...tool('ok'), description: '' }]);
  expect(await client.call('ok', {}, signal)).toEqual({ content: [text] });
});

it('fails closed on private results without returning partial content', async () => {
  const bad = [{ content: [text, { ...text, text: 'prefix-token' }] },
    { structuredContent: { nested: [{ token: true }] } }, { structuredContent: { value: 'token' } },
    { content: [{ type: 'image', data: 'YWJj', mimeType: 'image/png' }] }];
  const { open, signal } = fixture(init, page, ...bad, { content: [text] });
  const client = await open(['token', 'YWJj']);
  for (const _ of bad) expect(await client.call('echo', {}, signal)).toEqual({
    isError: true, content: [{ type: 'text', text: '工具调用失败' }],
  });
  expect(await client.call('echo', {}, signal)).toEqual({ content: [text] });
});

it('bounds opaque schema data and private result traversal', async () => {
  let nested: unknown = 'leaf';
  for (let i = 0; i < 10000; i++) nested = [nested];
  const { open, signal } = fixture(init, { tools: [tool('deep', { const: nested }),
    tool('wide', { enum: Array(65537).fill(1) }), tool('ok')] }, { structuredContent: { nested } });
  const client = await open(['token']);
  expect(client.tools.map(t => t.name)).toEqual(['ok']);
  expect((await client.call('ok', {}, signal)).isError).toBe(true);
});

it('never accepts a late success after discovery or call cancellation', async () => {
  const first = fixture(init, page);
  first.controller.abort();
  await expect(first.open()).rejects.toThrow('工具发现已取消');
  expect(first.request).not.toHaveBeenCalled();
  const second = fixture(init);
  second.request.mockImplementationOnce(async () => { second.controller.abort(); return page; });
  await expect(second.open()).rejects.toThrow('工具发现已取消');
  const { open, request, signal, controller } = fixture(init, page);
  const client = await open();
  request.mockImplementationOnce(async () => { controller.abort(); return { content: [text] }; });
  for (let i = 0; i < 2; i++) expect(await client.call('echo', {}, signal)).toEqual({
    isError: true, content: [{ type: 'text', text: '工具调用已取消' }],
  });
  expect(request).toHaveBeenCalledTimes(3);
});

it('normalizes images, empty success and structured results without duplicating text', async () => {
  const structuredContent = { n: 1 };
  const image = { type: 'image', data: 'YWJj', mimeType: 'image/png' };
  const { open, signal } = fixture(init, page, { content: [] }, { structuredContent },
    { isError: false, content: [text, image], structuredContent });
  const client = await open();
  const call = () => client.call('echo', {}, signal);
  expect(await call()).toEqual({ content: [] });
  expect(await call()).toEqual({ content: [{ type: 'text', text: '{"n":1}' }] });
  expect(await call()).toEqual({ content: [text, { type: 'image', data: 'YWJj', mediaType: 'image/png' }] });
});

it('does not turn malformed or failed responses into partial successes or expose errors', async () => {
  const bad = [{}, { isError: true, content: [text] }, { isError: 'false', content: [] },
    { content: null, structuredContent: {} }, { content: [text], structuredContent: [] },
    { content: [text, null] }, { content: [{ type: 'text', text: 1 }], structuredContent: {} },
    { content: [text, { type: 'image', data: 'abc', mimeType: 'text/plain' }] },
    { content: [{ type: 'image', data: 'not base64!', mimeType: 'image/png' }] },
    { content: [{ type: 'unknown' }] }];
  const { open, signal } = fixture(init, page, ...bad);
  const client = await open();
  for (let i = 0; i < bad.length; i++) expect((await client.call('echo', {}, signal)).isError).toBe(true);
  expect(await client.call('echo', {}, signal)).toEqual({ isError: true, content: [{ type: 'text', text: '工具调用失败' }] });
});
