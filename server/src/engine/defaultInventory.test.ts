import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import { resolveDefaultInventory, type DefaultInventoryScope } from './defaultInventory.js';

// 账号与项目 JSON 只能经受保护读取。技能正文也用同一函数，交给原实现。
const { json, entries } = vi.hoisted(() => ({ json: vi.fn(), entries: vi.fn() }));
vi.mock('../capabilities/files.js', async importOriginal => {
  const real = await importOriginal<typeof import('../capabilities/files.js')>();
  return { ...real, guardedBytes: (file: string, limit: number) =>
    file.endsWith('.json') ? Buffer.from(JSON.stringify(json(file))) : real.guardedBytes(file, limit) };
});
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

it('未授权同名用户、其他账号及工作空间不参与扫描或去重，无插件仍列项目技能', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-default-skills-'));
  const home = path.join(tmp, 'user');
  const project = path.join(tmp, 'project');
  const pluginDir = path.join(tmp, 'plugin');
  const roots = [home, path.join(tmp, 'other-account'), path.join(tmp, 'other-workspace')];
  const install = (root: string, name: string, description: string) => {
    const dir = path.join(root, 'skills', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\ndescription: ${description}\n---\nbody`);
  };
  for (const root of roots) install(path.join(root, '.agents'), 'visible', 'unauthorized');
  install(path.join(project, '.agents'), 'visible', 'project-only');
  install(path.join(project, '.agents'), 'hidden', 'disabled');
  install(pluginDir, 'toolkit', 'trusted');
  const original = fs.readdirSync;
  entries.mockImplementation(async (dir: string) => original(dir));
  const sync = vi.spyOn(fs, 'readdirSync');
  const reads = vi.spyOn(fs, 'lstatSync');
  const user = vi.spyOn(os, 'homedir').mockReturnValue(home);
  try {
    const scope = { ...base, cwd: project, pluginDir, policy: { skills: { hidden: 'off' as const, 'cosyee:toolkit': 'on' as const } } };
    const skills = await resolveDefaultInventory('skills', scope);
    expect(skills.map(s => [s.name, s.description])).toEqual([['cosyee:toolkit', 'trusted'], ['visible', 'project-only']]);
    expect(await resolveDefaultInventory('skills', { ...scope, pluginDir: null })).toEqual([skills[1]]);
    expect(await resolveDefaultInventory('skills', { ...scope, cwd: home, pluginDir: null })).toEqual([]);
    expect(entries.mock.calls.map(([dir]) => dir)).toEqual([
      path.join(project, '.agents', 'skills'), path.join(pluginDir, 'skills'), path.join(project, '.agents', 'skills'),
    ]);
    expect(sync).not.toHaveBeenCalled();
    expect(reads.mock.calls.some(([file]) => roots.some(root => String(file).startsWith(root)))).toBe(false);
    expect(json).not.toHaveBeenCalled();
  } finally {
    user.mockRestore();
    reads.mockRestore();
    sync.mockRestore();
  }
});

it('无默认账号不跟随项目根、技能子目录或插件链接，不回退用户全局配置', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-default-links-'));
  const home = path.join(tmp, 'user');
  const project = path.join(tmp, 'project');
  const other = path.join(tmp, 'other');
  const pluginDir = path.join(tmp, 'plugin');
  const global = path.join(home, '.agents', 'skills');
  const local = path.join(project, '.agents', 'skills');
  const target = path.join(global, 'foreign');
  for (const dir of [target, local, other, pluginDir]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(target, 'SKILL.md'), 'not authorized');
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { private: { command: 'unused' } } }));
  const link = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(target, path.join(local, 'alias'), link);
  const fileAlias = path.join(local, 'file-alias');
  fs.mkdirSync(fileAlias);
  fs.symlinkSync(path.join(target, 'SKILL.md'), path.join(fileAlias, 'SKILL.md'), 'file');
  fs.symlinkSync(path.join(home, '.agents'), path.join(other, '.agents'), link);
  fs.symlinkSync(global, path.join(pluginDir, 'skills'), link);
  const original = fs.readdirSync;
  entries.mockImplementation(async (dir: string) => original(dir));
  const user = vi.spyOn(os, 'homedir').mockReturnValue(home);
  const sync = vi.spyOn(fs, 'readdirSync');
  const opened = vi.spyOn(fs, 'openSync');
  try {
    for (const cwd of [project, other]) {
      const scope = { ...base, cwd, pluginDir };
      expect(await resolveDefaultInventory('skills', scope)).toEqual([]);
      expect(await resolveDefaultInventory('skills', { ...scope, pluginDir: undefined })).toEqual([]);
      expect(await resolveDefaultInventory('mcp', scope)).toEqual([]);
    }
    expect(entries.mock.calls).toEqual([[local], [local]]);
    expect(sync).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
    expect(json).not.toHaveBeenCalled();
  } finally {
    opened.mockRestore();
    sync.mockRestore();
    user.mockRestore();
  }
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
