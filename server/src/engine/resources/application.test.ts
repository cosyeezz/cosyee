import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ResourceRequest } from '../contract.js';
import { createResourceResolver } from './application.js';

let root: string, accountDir: string, pluginDir: string, cwd: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'cosyee-app-resources-'));
  [accountDir, pluginDir, cwd] = ['account', 'plugin', 'project'].map(n => path.join(root, n));
  for (const dir of [accountDir, pluginDir, cwd]) await mkdir(dir);
  const skill = path.join(pluginDir, 'skills', 'mine');
  await mkdir(skill, { recursive: true });
  await writeFile(path.join(skill, 'SKILL.md'), 'content');
  const local = { local: { command: 'C:\\tools\\mcp.exe', args: [] } };
  await writeFile(path.join(accountDir, '.claude.json'), JSON.stringify({ mcpServers: local,
    projects: { [cwd.replaceAll('\\', '/')]: { enabledMcpjsonServers: ['shared'] } } }));
  await writeFile(path.join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { shared: { command: 'node' } } }));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

const paths = { toGuest: (host: string) => '/shared/' + path.relative(root, host).replaceAll('\\', '/'), toHost: () => null };
const resolver = () => createResourceResolver(() => ({ configDir: accountDir, pluginDir, definitions: [], prompt: () => '',
  policy: { skills: { 'cosyee:mine': 'on' } } }));
const request = (o: Partial<ResourceRequest> = {}): ResourceRequest =>
  ({ type: 'claude', accountId: 'a', cwd, kind: 'chat', unattended: false, ephemeral: false, paths, ...o });

describe('虚拟机里的主会话资源', () => {
  it('Claude 能用内置 Skill，不带入本机账号和项目授权的 MCP', async () => {
    const { resources, mounts } = await resolver().resolve(request());
    const dir = path.join(pluginDir, 'skills', 'mine');
    expect(resources.skills).toEqual([expect.objectContaining({ id: 'cosyee:mine', dir: paths.toGuest(dir) })]);
    expect(mounts).toEqual([{ host: dir, guest: paths.toGuest(dir), mode: 'ro' }]);
    expect(resources.mcp).toEqual([]);
  });

  it('本机会话仍读账号自己的目录', async () => {
    const { resources } = await resolver().resolve(request({ paths: undefined }));
    expect(resources.mcp.map(m => m.name)).toContain('local');
  });

  it.each(['agy', 'kirocli'])('%s 主会话同样能用内置 Skill，不带入本机 MCP', async type => {
    const { resources, mounts } = await resolver().resolve(request({ type }));
    expect(resources.skills).toEqual([expect.objectContaining({ id: 'cosyee:mine' })]);
    expect(mounts).toHaveLength(1);
    expect(resources.mcp).toEqual([]);
  });

  it.each(['codebuddy', 'dsh', 'unknown'])('不能在虚拟机里运行的 %s 主会话仍拒绝', async type => {
    await expect(resolver().resolve(request({ type }))).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });
});
