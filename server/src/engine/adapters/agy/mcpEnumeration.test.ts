import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DriverContext, ResolvedResources } from '../../contract.js';
import { testDriverStart } from '../../testing/specFixture.js';
import { Bridge } from '../codex/common/resources.js';
import * as agents from './agents.js';
import * as compact from './compact.js';
import { createAgyDriver } from './driver.js';
import * as hooks from './hooks.js';
import * as protocol from './protocol.js';

const read = { name: 'read' };
const write = { name: 'write' };

function resources(...names: string[]): ResolvedResources {
  return {
    revision: '1', skills: [], cosyeeTools: [],
    mcp: [{ name: 'demo', transport: 'http', url: 'https://demo.invalid/mcp', headers: { 'X-Example': 'fixture-header' } }],
    tools: { only: names.map(name => 'mcp__demo__' + name) },
  };
}

function mcp(pages: unknown[], sessionId = 'sid') {
  const cancel = vi.fn();
  const calls: [string, string | null, unknown?][] = [];
  let page = 0;
  const fetch: DriverContext['fetch'] = async (_url, init) => {
    const session = new Headers(init?.headers).get('Mcp-Session-Id');
    if (init?.method === 'DELETE') {
      calls.push(['DELETE', session]);
      return new Response(new ReadableStream({ cancel }));
    }
    const { id, method, params } = JSON.parse(String(init?.body));
    calls.push([method, session, method === 'tools/list' ? params : undefined]);
    if (method === 'initialize') {
      const headers = sessionId ? { 'Mcp-Session-Id': sessionId } : undefined;
      return Response.json({ id, result: { protocolVersion: '2025-03-26' } }, { headers });
    }
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    const result = pages[page++];
    if (result instanceof Error) throw result;
    return result instanceof Response ? result : Response.json({ id, result });
  };
  function check(...cursors: string[]) {
    expect(calls).toStrictEqual([
      ['initialize', null, undefined], ['notifications/initialized', sessionId || null, undefined],
      ['tools/list', sessionId || null, {}],
      ...cursors.map(cursor => ['tools/list', sessionId || null, { cursor }]),
      ...(sessionId ? [['DELETE', sessionId]] : []),
    ]);
    expect(cancel).toHaveBeenCalledTimes(sessionId ? 1 : 0);
  }
  return { fetch, check };
}

const first = { tools: [read], nextCursor: 'a' };
const last = { tools: [write] };
const emptyCursor = { ...first, nextCursor: '' };
const blankCursor = { ...first, nextCursor: '  ' };
const unverified = 'Agy 外部 MCP 仅支持按服务移除；无法验证 only 覆盖整服，拒绝启动';
const cursors = Array.from({ length: 19 }, (_, i) => 'p' + (i + 1));
const prefix = cursors.map(nextCursor => ({ tools: [read], nextCursor }));
const repeated = { title: '直接重复游标', pages: [first, first], cursors: ['a'] };
const incomplete = [
  repeated,
  { title: '空串游标重复', pages: [emptyCursor, emptyCursor], cursors: [''] },
  { title: '纯空白游标经空串回环', pages: [blankCursor, emptyCursor, blankCursor], cursors: ['  ', ''] },
  { title: '两值回环', pages: [first, { ...first, nextCursor: 'b' }, first], cursors: ['a', 'b'] },
  { title: '第 20 页仍有后续', pages: [...prefix, { ...first, nextCursor: 'p20' }], cursors },
  { title: '正常工具中夹有无名项', pages: [{ tools: [read, {}, write] }], cursors: [] },
  { title: '后页缺少 tools', pages: [first, {}], cursors: ['a'] },
];
const invalid: { title: string; pages: unknown[]; cursors?: string[] }[] = [
  ...incomplete,
  { title: '第 20 页仍有空串游标', pages: [...prefix, emptyCursor], cursors },
  { title: '空串游标后出现 null 游标', pages: [emptyCursor, { ...first, nextCursor: null }], cursors: [''] },
  { title: '后页 tools 不是数组', pages: [first, { tools: '' }], cursors: ['a'] },
  { title: '后页 tools 为 null', pages: [first, { tools: null }], cursors: ['a'] },
  { title: '工具项为 null', pages: [{ tools: [read, null] }] },
  { title: '工具名为空串', pages: [{ tools: [read, { name: '' }] }] },
  { title: '工具名为纯空白', pages: [{ tools: [read, { name: '  ' }] }] },
  { title: '工具名为数字', pages: [{ tools: [read, { name: 42 }] }] },
  ...[null, false, 0, {}].map(nextCursor => ({
    title: '畸形游标 ' + JSON.stringify(nextCursor), pages: [{ tools: [read], nextCursor }],
  })),
];

describe('Agy HTTP MCP 整服枚举', () => {
  for (const { title, pages, cursors = [] } of invalid) {
    it(title + '时立即拒绝并关闭枚举会话', async () => {
      const ctx = mcp(pages);
      // 只要跳过无名项或把异常名转成字符串，后续整服匹配就会放行。
      await expect(agents.agyMcpServers(ctx, resources('read', 'write', '', '  ', '42'))).rejects.toMatchObject({
        code: 'UNSUPPORTED', message: unverified,
      });
      ctx.check(...cursors);
    });
  }

  it('空串游标原样传递，首次请求不带 cursor', async () => {
    const ctx = mcp([emptyCursor, last]);
    const all = resources('read', 'write');
    await expect(agents.agyMcpServers(ctx, all)).resolves.toEqual(all.mcp);
    ctx.check('');
  });

  it('不同纯空白游标逐字传递，空页仍继续读取', async () => {
    const ctx = mcp([blankCursor, { tools: [], nextCursor: '\t ' }, last]);
    const all = resources('read', 'write');
    await expect(agents.agyMcpServers(ctx, all)).resolves.toEqual(all.mcp);
    ctx.check('  ', '\t ');
  });

  it('重复工具名不影响完整覆盖，空串和纯空白游标都须跟进', async () => {
    const ctx = mcp([emptyCursor, blankCursor, { tools: [read] }]);
    const all = resources('read');
    await expect(agents.agyMcpServers(ctx, all)).resolves.toEqual(all.mcp);
    ctx.check('', '  ');
  });

  it('空串游标后重复工具名不能掩盖未选中的工具', async () => {
    const ctx = mcp([emptyCursor, blankCursor, { tools: [read, write] }]);
    await expect(agents.agyMcpServers(ctx, resources('read'))).rejects.toMatchObject({
      code: 'UNSUPPORTED', message: 'Agy 外部 MCP 仅支持按服务移除；按名裁剪只能走全局配置，会影响所有账号会话',
    });
    ctx.check('', '  ');
  });

  it('空串续页请求失败时不透出工具名、请求头或原始异常', async () => {
    const ctx = mcp([emptyCursor, Error('read fixture-header')]);
    const request = agents.agyMcpServers(ctx, resources('read'));
    await expect(request).rejects.toMatchObject({ code: 'UNSUPPORTED', message: unverified });
    await expect(request).rejects.toHaveProperty('error', { code: 'UNSUPPORTED', message: unverified, retryable: false });
    await expect(request).rejects.not.toHaveProperty('cause');
    ctx.check('');
  });

  it('两页完整覆盖时保留整服，原样传递游标', async () => {
    const ctx = mcp([{ ...first, nextCursor: ' a+/= ' }, last]);
    const all = resources('read', 'write');
    await expect(agents.agyMcpServers(ctx, all)).resolves.toEqual(all.mcp);
    ctx.check(' a+/= ');
  });

  it('恰好 20 页无续页时保留整服', async () => {
    const ctx = mcp([...prefix, last]);
    const all = resources('read', 'write');
    await expect(agents.agyMcpServers(ctx, all)).resolves.toEqual(all.mcp);
    ctx.check(...cursors);
  });

  it('首页工具不在 only 内时拒绝，后页不能覆盖首页', async () => {
    const ctx = mcp([first, last]);
    await expect(agents.agyMcpServers(ctx, resources('write'))).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    ctx.check('a');
  });

  it('工具名按原值匹配，不去掉首尾空白扩大 only', async () => {
    const ctx = mcp([{ tools: [{ name: ' read ' }] }]);
    await expect(agents.agyMcpServers(ctx, resources('read'))).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    ctx.check();
  });

  it('第 20 页有未选中工具时拒绝部分覆盖', async () => {
    const ctx = mcp([...prefix, last]);
    await expect(agents.agyMcpServers(ctx, resources('read'))).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    ctx.check(...cursors);
  });

  it('空页有游标继续读，末页为空也保留前页匹配', async () => {
    const ctx = mcp([{ tools: [], nextCursor: 'b' }, first, { tools: [] }]);
    const all = resources('read');
    await expect(agents.agyMcpServers(ctx, all)).resolves.toEqual(all.mcp);
    ctx.check('b', 'a');
  });

  it('整服空列表枚举完整，仍不满足 only 的非空覆盖条件', async () => {
    const ctx = mcp([{ tools: [] }]);
    await expect(agents.agyMcpServers(ctx, resources('read'))).rejects.toMatchObject({
      code: 'UNSUPPORTED', message: expect.stringContaining('按名裁剪'),
    });
    ctx.check();
  });

  it('无会话头时不发 DELETE', async () => {
    const ctx = mcp([last], '');
    const all = resources('write');
    await expect(agents.agyMcpServers(ctx, all)).resolves.toEqual(all.mcp);
    ctx.check();
  });

  it('后页响应异常时取消响应体、关闭会话且不透出远端内容', async () => {
    const response = new Response('fixture-header read', { status: 503 });
    const ctx = mcp([first, response]);
    await expect(agents.agyMcpServers(ctx, resources('read'))).rejects.toMatchObject({
      code: 'UNSUPPORTED', message: unverified,
    });
    expect(response.bodyUsed).toBe(true);
    ctx.check('a');
  });

  it('后页响应编号不符时丢弃已读工具并关闭会话', async () => {
    const ctx = mcp([first, Response.json({ id: 2, result: last })]);
    await expect(agents.agyMcpServers(ctx, resources('read', 'write'))).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    ctx.check('a');
  });

  it('出口拦截原样抛出并关闭会话', async () => {
    const blocked = Object.assign(Error('blocked'), { code: 'EGRESS_BLOCKED' });
    const ctx = mcp([blocked]);
    await expect(agents.agyMcpServers(ctx, resources('read'))).rejects.toBe(blocked);
    ctx.check();
  });
});

describe('Agy HTTP MCP 启动门禁', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  for (const { title, pages, cursors, native } of [
    { ...repeated, native: undefined },
    ...incomplete.map(item => ({ ...item, native: { kind: 'session', id: 'legacy' } })),
  ]) {
    it((native ? '旧会话迁移' : '新会话') + '遇到' + title + '时不创建 ACP、不回放或摘要', async () => {
      const ctx = mcp(pages);
      const root = tmpdir();
      const unexpected = () => { throw Error('unexpected host call'); };
      vi.spyOn(hooks, 'prepare').mockResolvedValue(undefined);
      vi.spyOn(Bridge.prototype, 'listen').mockResolvedValue(undefined);
      const close = vi.spyOn(Bridge.prototype, 'close');
      vi.spyOn(agents, 'ensureAgentFile').mockResolvedValue('fake-agent');
      const peer = vi.spyOn(protocol, 'spawnAgy').mockRejectedValue(Error('unexpected ACP'));
      const replay = vi.spyOn(compact, 'replayOldSession').mockResolvedValue('history');
      const summary = vi.spyOn(compact, 'summarizeText').mockResolvedValue('summary');
      const driver = createAgyDriver({
        machine: 'local', platform: process.platform, workDir: root, spawn: unexpected, fetch: ctx.fetch,
        host: { api: unexpected, callTool: unexpected, call: unexpected }, log: vi.fn(),
      });
      const events: string[] = [];
      try {
        await expect(driver.start(testDriverStart('agy', {
          sessionId: 'test', account: { accountId: 'test', home: path.join(root, 'account'), env: {} },
          cwd: root, systemPrompt: '', kind: 'chat', unattended: false, ephemeral: false, native,
          resources: resources('read', 'write'),
        }), event => events.push(event.kind))).rejects.toMatchObject({ code: 'UNSUPPORTED' });
        ctx.check(...cursors);
        expect(peer).not.toHaveBeenCalled();
        expect(replay).not.toHaveBeenCalled();
        expect(summary).not.toHaveBeenCalled();
        expect(events).not.toContain('compaction');
        expect(close).toHaveBeenCalledOnce();
      } finally { await driver.dispose(); }
    });
  }
});
