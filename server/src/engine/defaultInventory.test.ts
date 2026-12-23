import path from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import { resolveDefaultInventory, type DefaultInventoryScope } from './defaultInventory.js';

const { json, shared, entries } = vi.hoisted(() => ({ json: vi.fn(), shared: vi.fn(), entries: vi.fn() }));
vi.mock('./resources/files.js', async importOriginal => ({
  ...await importOriginal<typeof import('./resources/files.js')>(), readJson: json,
}));
vi.mock('../capabilities/skills.js', () => ({ localShared: shared }));
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(), readdir: entries,
}));
const cwd = path.resolve('synthetic-workspace');
const file = path.resolve('configured-account', '.claude.json');
const base: DefaultInventoryScope = {
  type: 'claude', cwd, definitions: [], policy: {}, pluginDir: path.resolve('synthetic-plugin'),
};
const account = { id: 'configured', claudeJsonPath: file };

beforeEach(() => {
  entries.mockReset().mockResolvedValue([]);
  shared.mockReset().mockReturnValue([]);
  json.mockReset().mockImplementation(() => { throw Error('unexpected account read'); });
});

it('无会话、无账号只列允许的工具，保持可见性未知且不展开其他资源', async () => {
  const names = ['allowed', 'denied'];
  const scope: DefaultInventoryScope = { ...base,
    definitions: names.map(name => ({ name, category: 'read', description: name, inputSchema: {} })),
    policy: { tools: { only: names.map(n => `mcp__cosyee__${n}`), disable: ['mcp__cosyee__denied'] } },
  };
  const tools = await resolveDefaultInventory('tools', scope);
  expect(tools.map(t => [t.name, t.visible])).toEqual([['allowed', null]]);
  expect(await resolveDefaultInventory('tools', { ...scope, policy: { ...scope.policy, mcp: { remove: ['cosyee'] } } })).toEqual([]);
  expect(json).not.toHaveBeenCalled();
  expect(entries).not.toHaveBeenCalled();
});

it('无默认账号仍解析工作空间共享技能，隐藏禁用项，不读取账号', async () => {
  shared.mockImplementation((dir: string) => ['visible', 'hidden', 'global'].map(name => ({
    name, dir: path.join(dir, name), range: name === 'global' ? 'global' : 'project', version: '1', description: name,
  })));
  const skills = await resolveDefaultInventory('skills', { ...base, policy: { skills: { hidden: 'off' } } });
  expect(skills.map(s => [s.name, s.source])).toEqual([['visible', 'project']]);
  expect(shared).toHaveBeenCalledWith(cwd);
  expect(json).not.toHaveBeenCalled();
});

it('无明确账号、无配置文件或其他引擎都不读取 Claude 私有服务', async () => {
  for (const scope of [base, { ...base, defaultAccount: { id: 'configured' } },
    { ...base, defaultAccount: { id: '', claudeJsonPath: file } }, { ...base, type: 'pi', defaultAccount: account }]) {
    expect(await resolveDefaultInventory('mcp', scope)).toEqual([]);
  }
  expect(json).not.toHaveBeenCalled();
});

it('仅采纳明确账号批准的项目服务，过滤停用、移除和会话新增项，结果不含配置', async () => {
  const spec = { type: 'http', url: 'https://example.invalid' };
  json.mockImplementation((p: string) => {
    if (p === file) return { mcpServers: { user: spec, denied: spec, removed: spec },
      projects: { [cwd]: { enabledMcpjsonServers: ['approved'], disabledMcpServers: ['denied'] } } };
    if (p === path.join(cwd, '.mcp.json')) return { mcpServers: { approved: spec, unapproved: spec } };
    throw Error('wrong scope');
  });
  const result = await resolveDefaultInventory('mcp', { ...base, defaultAccount: account,
    policy: { mcp: { remove: ['removed'], add: [{ name: 'session', transport: 'http', url: spec.url }] } } });
  expect(result).toEqual([
    { name: 'user', source: 'user', state: 'unknown', toolIds: [] },
    { name: 'approved', source: 'project', state: 'unknown', toolIds: [] },
  ]);
  expect(json).toHaveBeenCalledTimes(2);
});

it('显式会话和无效目录均不能降级到默认查询', async () => {
  for (const sessionId of ['expired', '']) {
    const input = { ...base, sessionId };
    // @ts-expect-error 模拟宿主误把会话请求交给默认清单。
    await expect(resolveDefaultInventory('tools', input)).rejects.toMatchObject({ error: { code: 'SESSION_CLOSED' } });
  }
  await expect(resolveDefaultInventory('skills', { ...base, cwd: '' })).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
  expect(json).not.toHaveBeenCalled();
  expect(entries).not.toHaveBeenCalled();
});
