import { chmod, mkdir, mkdtemp, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResourcePolicy } from '@cosyee/shared';
import type { DriverInventory, ResourceRequest } from '../contract.js';
import { createResourceResolver, toolAllowed, toolCategory, type ResourceOptions } from './index.js';
import { createCosyeeMcp } from './mcp.js';

let root: string;
let configDir: string;
let pluginDir: string;
let cwd: string;
let request: ResourceRequest;
const resolver = (o: ResourceOptions = {}) => createResourceResolver({ configDir, pluginDir, ...o });

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'engine-resources-'));
  configDir = path.join(root, 'account');
  pluginDir = path.join(root, 'plugin');
  cwd = path.join(root, 'my project');
  await Promise.all([configDir, pluginDir, cwd].map(dir => mkdir(dir)));
  request = { type: 'pi', accountId: 'test', cwd, kind: 'chat', unattended: false, ephemeral: false };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

async function skill(dir: string, name: string, body = 'content') {
  const target = path.join(dir, 'skills', name);
  await mkdir(target, { recursive: true });
  await writeFile(path.join(target, 'SKILL.md'), body);
  return target;
}

async function json(file: string, data: unknown) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data));
}

describe('Skill 发现与模式', () => {
  it('项目优先，隐藏、缺 SKILL.md 的目录跳过，插件安装去重', async () => {
    await skill(configDir, 'review');
    await skill(configDir, '.trash');
    await mkdir(path.join(configDir, 'skills', 'empty'));
    const project = await skill(path.join(cwd, '.claude'), 'review', '---\ndescription: >\n  code\n  review\n---\nBody');
    const installPath = path.join(root, 'extension');
    await skill(installPath, 'review');
    await json(path.join(configDir, 'plugins', 'installed_plugins.json'), {
      plugins: { 'team@local': [{ installPath }, { installPath }] },
    });
    const rr = resolver();
    expect((await rr.resolve(request)).resources.skills).toEqual([
      expect.objectContaining({ id: 'review', description: 'code review', dir: project, source: 'project' }),
      expect.objectContaining({ id: 'team:review', source: 'plugin' }),
    ]);
  });

  it('插件同名项按安装顺序先到先得，后续安装不覆盖', async () => {
    const first = path.join(root, 'extension-first');
    const second = path.join(root, 'extension-second');
    const firstDir = await skill(first, 'review', 'first');
    await skill(second, 'review', 'second');
    await json(path.join(configDir, 'plugins', 'installed_plugins.json'), {
      plugins: { 'team@local': [{ installPath: first }, { installPath: second }] },
    });
    const rr = resolver();
    expect((await rr.resolve(request)).resources.skills.find(s => s.id === 'team:review'))
      .toMatchObject({ dir: firstDir, source: 'plugin' });
    expect((await rr.skillContent(request, 'team:review', 'user'))?.body).toBe('first');
  });

  it('首次基线保留已有外部项，之后新装默认仅手动，内置沿用默认名单', async () => {
    await skill(configDir, 'first');
    await skill(pluginDir, 'hello');
    await skill(pluginDir, '2fa');
    const seedSeen = vi.fn();
    const rr = resolver({ skillSettings: () => ({ seedSeen }) });
    await rr.skills(request);
    await skill(configDir, 'new');
    const result = await rr.skills(request);
    expect(seedSeen).toHaveBeenCalledTimes(1);
    expect(seedSeen).toHaveBeenCalledWith(['first']);
    expect(result.map(s => [s.id, s.mode])).toEqual([
      ['cosyee:2fa', 'user-invocable-only'], ['cosyee:hello', 'on'], ['first', 'on'], ['new', 'user-invocable-only'],
    ]);
  });

  it('仅 BUILTIN_SKILLS 默认开启，未列入的 cosyee:evolve 可显式开启', async () => {
    await skill(pluginDir, 'hello');
    await skill(pluginDir, 'evolve');
    await skill(pluginDir, '2fa');
    const rr = resolver();
    expect((await rr.skills(request)).map(s => [s.id, s.mode])).toEqual([
      ['cosyee:2fa', 'user-invocable-only'], ['cosyee:evolve', 'off'], ['cosyee:hello', 'on'],
    ]);
    expect((await rr.resolve(request)).resources.skills.map(s => s.id)).toEqual(['cosyee:2fa', 'cosyee:hello']);
    expect(await rr.skillContent(request, 'cosyee:evolve', 'model')).toBeNull();
    request.policy = { skills: { 'cosyee:evolve': 'on' } };
    expect((await rr.skillContent(request, 'cosyee:evolve', 'model'))?.body).toBe('content');
  });

  it('管理包子项只允许用户点名，遵循父入口的有效模式', async () => {
    await skill(pluginDir, 'offices');
    const dir = path.join(pluginDir, 'packs', 'offices', 'xlsx');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'SKILL.md'), '---\ndescription: sheet\n---\nUse ${CLAUDE_SKILL_DIR}');
    const rr = resolver({ skillSettings: () => ({ overrides: { 'cosyee:offices': 'off' } }) });
    expect(await rr.skillContent(request, 'offices:xlsx', 'user')).toBeNull();
    await rr.setPolicy('pi', { skills: { offices: 'user-invocable-only' } });
    const local = dir.replaceAll('\\', '/');
    expect(await rr.skillContent(request, '/offices:xlsx', 'user')).toEqual({ dir: local, body: 'Use ' + local });
    expect(await rr.skillContent(request, 'offices:xlsx', 'model')).toBeNull();
    request.policy = { skills: { 'cosyee:offices': 'on' } };
    expect((await rr.skills(request)).map(s => s.id)).toEqual(['cosyee:offices']);
    expect((await rr.skillContent(request, 'offices:xlsx', 'user'))?.body).toBe('Use ' + local);
    expect(await rr.skillContent(request, 'offices:xlsx', 'model')).toBeNull();
    request.policy.skills!['cosyee:offices'] = 'off';
    expect(await rr.skillContent(request, 'offices:xlsx', 'user')).toBeNull();
    request.policy = { skills: {} };
    request.ephemeral = true;
    expect(await rr.skillContent(request, 'offices:xlsx', 'user')).toBeNull();
  });

  it('管理包按名读取已下载快照，拒绝未知包、越界和未下载项', async () => {
    for (const pack of ['toolkit', 'other']) {
      const dir = path.join(pluginDir, 'packs', pack, 'find-docs');
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'SKILL.md'), pack);
    }
    const rr = resolver();
    expect((await rr.skillContent(request, 'toolkit:find-docs', 'user'))?.body).toBe('toolkit');
    for (const name of ['other:find-docs', 'toolkit:../other/find-docs', 'toolkit:missing']) {
      expect(await rr.skillContent(request, name, 'user')).toBeNull();
    }
  });

  it('沙箱只读挂载已启用管理包，子项正文使用映射目录', async () => {
    await skill(pluginDir, 'offices');
    const pack = path.join(pluginDir, 'packs', 'offices');
    const dir = path.join(pack, 'xlsx');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'SKILL.md'), 'Use ${CLAUDE_SKILL_DIR}');
    const toGuest = (host: string) => '/shared/' + path.relative(root, host).replaceAll('\\', '/');
    const vm = { ...request, paths: { toGuest, toHost: () => null } };
    const rr = resolver();
    const resolved = await rr.resolve(vm);
    expect(resolved.mounts).toContainEqual({ host: pack, guest: toGuest(pack), mode: 'ro' });
    expect(resolved.resources.skills.map(s => s.id)).toEqual(['cosyee:offices']);
    expect(await rr.skillContent(vm, 'offices:xlsx', 'user')).toEqual({ dir: toGuest(dir), body: 'Use ' + toGuest(dir) });
    vm.policy = { skills: { 'cosyee:offices': 'off' } };
    expect((await rr.resolve(vm)).mounts).toEqual([]);
  });

  it('引擎默认、短名与会话覆盖逐层生效，手动只接受用户点名，关闭拒绝点名', async () => {
    await skill(pluginDir, 'hello', '---\ndescription: "Guide"\n---\nUse ${CLAUDE_SKILL_DIR}');
    const rr = resolver({ skillSettings: () => ({ overrides: { 'cosyee:hello': 'off' } }) });
    await rr.setPolicy('pi', { skills: { hello: 'on' } });
    expect((await rr.skillContent(request, 'cosyee:hello', 'model'))?.body).toContain('Use ');
    request.policy = { skills: { 'cosyee:hello': 'user-invocable-only' } };
    expect((await rr.resolve(request)).resources.skills[0].mode).toBe('user-invocable-only');
    expect(await rr.skillContent(request, 'cosyee:hello', 'model')).toBeNull();
    expect((await rr.skillContent(request, 'cosyee:hello', 'user'))?.body).not.toContain('description');
    request.policy = { skills: { 'cosyee:hello': 'off' } };
    const closed = (await rr.resolve(request)).resources;
    expect(closed.skills).toEqual([]);
    expect(closed.disabledSkills).toContainEqual({ id: 'cosyee:hello', name: 'cosyee:hello' });
    expect((await rr.skills(request))[0].mode).toBe('off');
    expect(await rr.skillContent(request, 'cosyee:hello', 'user')).toBeNull();
  });

  it('内置重复项、官方浏览器、不可用云端项按旧规则关闭', async () => {
    await skill(configDir, 'agent-browser');
    await skill(configDir, 'pdf');
    const uuid = '00000000-0000-4000-8000-000000000001';
    await json(path.join(configDir, '.claude.json'), { oauthAccount: { organizationUuid: uuid, accountUuid: uuid } });
    await skill(configDir, 'docs');
    const synced = path.join(configDir, 'skills', 'synced', uuid + '_' + uuid, 'docs');
    await mkdir(synced, { recursive: true });
    await writeFile(path.join(synced, 'SKILL.md'), 'cloud');
    const rr = resolver();
    request.policy = { skills: { pdf: 'on', 'anthropic-skills:docs': 'on' } };
    const modes = await rr.skills(request);
    expect(modes.filter(s => s.mode === 'off').map(s => s.id)).toEqual(['agent-browser', 'anthropic-skills:docs', 'pdf']);
    request.policy.skills!['cosyee:offices'] = 'off';
    request.policy.skills!['cosyee:browser'] = 'off';
    expect((await rr.resolve(request)).resources.skills.map(s => s.id)).toEqual(['docs', 'pdf']);
  });

  it('账号目录由请求决定，切换后不沿用上个账号的目录', async () => {
    await skill(configDir, 'a');
    const other = path.join(root, 'other');
    await skill(other, 'b');
    const rr = resolver({ configDir: r => r.accountId === 'test' ? configDir : other });
    expect((await rr.skills(request)).map(s => s.name)).toEqual(['a']);
    expect((await rr.skills({ ...request, accountId: 'next' })).map(s => s.name)).toEqual(['b']);
  });

  it('沙箱跳过指向项目外的 Skill 目录链接，也不允许通过点名读取', async () => {
    const target = await skill(path.join(root, 'outside'), 'external');
    const parent = path.join(cwd, '.claude', 'skills');
    await mkdir(parent, { recursive: true });
    const link = path.join(parent, 'linked');
    await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      const rr = resolver();
      expect((await rr.skills(request)).map(s => s.id)).toEqual(['linked']);
      const vm = { ...request, paths: { toGuest: () => '/project/linked', toHost: () => null } };
      expect(await rr.resolve(vm)).toMatchObject({ resources: { skills: [] }, mounts: [] });
      expect(await rr.skillContent(vm, 'linked', 'user')).toBeNull();
    } finally {
      if (process.platform === 'win32') await rmdir(link);
      else await unlink(link);
    }
  });
});

describe('策略与目录', () => {
  it('先白名单，再按名和 edit 类别禁用，冷目录不捏造可见性', async () => {
    const rr = resolver();
    request.type = 'claude';
    request.policy = { tools: { only: ['Read', 'Agent', 'NotebookEdit', 'mcp__cosyee__delegate'],
      disable: ['Agent'], disableCategories: ['edit'] } };
    const tools = await rr.tools(request, null);
    expect(tools.filter(t => t.enabled).map(t => t.id)).toEqual(['Read', 'mcp__cosyee__delegate']);
    expect(tools.every(t => t.visible === null)).toBe(true);
    expect((await rr.resolve(request)).resources.cosyeeTools.map(t => t.name)).toEqual(['delegate']);
    expect(toolAllowed({ only: [] }, 'Read')).toBe(false);
    expect(toolAllowed({ only: ['delegate'] }, 'mcp__cosyee__delegate_send')).toBe(false);
  });

  it('按名禁用不能关闭锁定工具，保留驱动可见性和锁定原因', async () => {
    request.policy = { tools: { disable: ['write'] }, mcp: { remove: ['ext'] } };
    const seen: DriverInventory = { mcp: [], tools: [
      { id: 'write', name: 'write', category: 'edit', source: 'builtin', visible: true, locked: 'fixed' },
      { id: 'mcp__ext__find', name: 'find', category: 'read', source: 'mcp', server: 'ext', visible: true },
    ] };
    const tools = await resolver().tools(request, seen);
    expect(tools.find(t => t.id === 'write')).toMatchObject({ locked: 'fixed', enabled: true, visible: true });
    expect(tools.find(t => t.id === 'mcp__ext__find')).toMatchObject({ enabled: false, visible: true });
    expect(tools.find(t => t.id === 'read')).toMatchObject({ enabled: true, visible: false });
  });

  it('禁用 edit 保留锁定的 write 和驱动锁定项，only 仍可排除', async () => {
    const rr = resolver();
    const seen: DriverInventory = { mcp: [], tools: [
      { id: 'fixed_edit', name: 'fixed_edit', category: 'edit', source: 'builtin', visible: true, locked: 'fixed' },
      { id: 'free_edit', name: 'free_edit', category: 'edit', source: 'builtin', visible: true },
    ] };
    request.policy = { tools: { disableCategories: ['edit'] } };
    const entries = await rr.tools(request, seen);
    expect(entries.find(t => t.id === 'write')).toMatchObject({ enabled: true, locked: '核心工具' });
    expect(entries.find(t => t.id === 'fixed_edit')?.enabled).toBe(true);
    expect(entries.find(t => t.id === 'free_edit')?.enabled).toBe(false);
    expect(toolAllowed((await rr.resolve(request)).resources.tools, 'write')).toBe(true);
    request.policy.tools!.only = ['read'];
    expect((await rr.tools(request, seen)).filter(t => t.enabled).map(t => t.id)).toEqual(['read']);
  });

  it('锁定项从有效禁用名单剔除，桥清单一致，Agy 宿主封禁优先', async () => {
    const rr = resolver();
    const id = 'mcp__cosyee__delegate';
    request.policy = { tools: { disable: ['write', 'ls', 'mcp_cosyee_delegate'], disableCategories: ['agent'] } };
    const { resources } = await rr.resolve(request);
    expect(resources.tools.disable).toEqual(['ls']);
    expect(resources.cosyeeTools.map(t => t.name)).toContain('delegate');
    expect((await rr.mcp(request)).find(s => s.name === 'cosyee')?.toolIds).toContain(id);
    expect(toolAllowed({ disable: ['write'] }, 'write')).toBe(true);
    expect(toolAllowed({ disable: ['delegate'] }, 'mcp__cosyee__delegate_send')).toBe(true);
    const agy = { ...request, type: 'agy', policy: { tools: { only: ['invoke_subagent', 'ask_question'] } } };
    const tools = await rr.tools(agy, null);
    expect(tools.find(t => t.id === 'invoke_subagent')).toMatchObject({ enabled: false, locked: '宿主已禁用' });
    expect(tools.find(t => t.id === 'ask_question')?.enabled).toBe(true);
  });

  it('按完整 id 修改策略后，目录和 MCP 裸名调用同步收紧，重建后清单移除', async () => {
    const rr = resolver();
    const id = 'mcp__cosyee__AskUserQuestion';
    await rr.setPolicy('pi', { tools: { only: [id] } });
    const { resources } = await rr.resolve(request);
    expect(resources.cosyeeTools.map(t => t.name)).toEqual(['AskUserQuestion']);
    expect(await rr.mcp(request)).toMatchObject([{ name: 'cosyee', toolIds: [id] }]);
    const host = { callTool: vi.fn().mockResolvedValue({ content: [] }) };
    const bridge = createCosyeeMcp(host, 'session', resources.cosyeeTools);
    const list = { method: 'tools/list', id: 1 };
    const call = { method: 'tools/call', id: 2, params: { name: 'AskUserQuestion' } };
    expect(await bridge.handle(call)).toMatchObject({ result: { content: [] } });
    await rr.setPolicy('pi', { tools: { only: [id], disableCategories: ['ask'] } });
    const next = await rr.resolve(request);
    expect(next.resources.revision).not.toBe(resources.revision);
    expect((await rr.tools(request, null)).find(t => t.id === id)?.enabled).toBe(false);
    expect(await rr.mcp(request)).toEqual([]);
    bridge.update(next.resources.cosyeeTools);
    expect(await bridge.handle(list)).toMatchObject({ result: { tools: [{ name: 'AskUserQuestion' }] } });
    expect(await bridge.handle(call)).toMatchObject({ result: { isError: true } });
    expect(host.callTool).toHaveBeenCalledTimes(1);
    bridge.close();
    const restarted = createCosyeeMcp(host, 'session', next.resources.cosyeeTools);
    expect(await restarted.handle(list)).toMatchObject({ result: { tools: [] } });
    restarted.close();
  });

  it.each(['claude', 'codex', 'agy', 'pi', 'codebuddy', 'dsh', 'kirocli'])('%s unattended 强制移除提问和计划', async type => {
    const rr = resolver();
    const r = { ...request, type, unattended: true };
    const resolved = await rr.resolve(r);
    expect(resolved.resources.tools.unattended).toBe(true);
    expect(resolved.resources.tools.disableCategories).toEqual(['ask', 'plan']);
    expect(toolAllowed(structuredClone(resolved.resources.tools), 'ExitPlanMode')).toBe(false);
    expect(resolved.resources.cosyeeTools.some(t => ['ask', 'plan'].includes(t.category))).toBe(false);
    const tools = await rr.tools(r, null);
    expect(tools.some(t => t.category === 'plan')).toBe(true);
    expect(tools.some(t => t.enabled && ['ask', 'plan'].includes(t.category))).toBe(false);
  });

  it('unattended 在锁定判断前移除提问和计划，locked 不能豁免', () => {
    expect(toolAllowed({ unattended: true }, 'AskUserQuestion', 'ask', true)).toBe(false);
    expect(toolAllowed({ unattended: true }, 'ExitPlanMode', 'plan', true)).toBe(false);
    expect(toolAllowed({ only: ['Read'], unattended: true }, 'Read', 'read', true)).toBe(true);
    expect(toolAllowed({ only: ['Read'], unattended: true }, 'Edit', 'edit', true)).toBe(false);
  });

  it('edit 类别覆盖各命名，外部同名工具不会得到内置白名单权限', () => {
    for (const id of ['Edit', 'Write', 'NotebookEdit', 'apply_patch', 'edit_file', 'fs_write', 'tool-fs']) {
      expect(toolCategory(id)).toBe('edit');
    }
    expect(toolAllowed({ only: ['delegate'] }, 'mcp__other__delegate')).toBe(false);
    expect(toolAllowed({ disable: ['mcp_cosyee_confirm_intent'] }, 'mcp__cosyee__confirm_intent')).toBe(false);
  });

  it('ephemeral 忽略引擎默认值和磁盘配置，只打开会话点名的资源', async () => {
    const rr = resolver();
    await skill(pluginDir, 'hello');
    await skill(configDir, 'extra');
    await json(path.join(cwd, '.mcp.json'), { mcpServers: { files: { command: 'unused' } } });
    await rr.setPolicy('pi', { tools: { only: ['read'] }, skills: { extra: 'on' },
      mcp: { add: [{ name: 'default', transport: 'stdio', command: 'unused' }] } });
    request.ephemeral = true;
    expect((await rr.resolve(request)).resources).toMatchObject({ tools: { only: [] }, cosyeeTools: [], skills: [], mcp: [] });
    expect(await rr.mcp(request)).toEqual([]);
    const r = await rr.resolve({ ...request, policy: { skills: { extra: 'on' }, tools: { only: ['bash'] } } });
    expect(r.resources.skills.map(s => s.name)).toEqual(['extra']);
    expect(r.resources.tools.only).toEqual(['bash']);
    expect(r.resources.mcp).toEqual([]);
  });

  it('ephemeral 传空对象或只传禁用项时工具、Skill 和 MCP 仍全关', async () => {
    const rr = resolver();
    await skill(pluginDir, 'hello');
    await skill(configDir, 'extra');
    await json(path.join(configDir, '.claude.json'), { mcpServers: { account: { command: 'unused' } } });
    await json(path.join(cwd, '.mcp.json'), { mcpServers: { project: { command: 'unused' } } });
    await rr.setPolicy('pi', { tools: { only: ['write'] }, skills: { extra: 'on' },
      mcp: { add: [{ name: 'default', transport: 'stdio', command: 'unused' }] } });
    request.ephemeral = true;
    for (const tools of [{}, { disable: ['ls'] }, { disableCategories: ['edit'] }]) {
      request.policy = { tools, skills: {}, mcp: {} };
      expect((await rr.resolve(request)).resources).toMatchObject({ tools: { only: [] }, cosyeeTools: [], skills: [], mcp: [] });
      expect((await rr.tools(request, null)).filter(t => t.enabled)).toEqual([]);
      expect((await rr.skills(request)).every(s => s.mode === 'off')).toBe(true);
      expect(await rr.skillContent(request, 'cosyee:hello', 'user')).toBeNull();
      expect(await rr.mcp(request)).toEqual([]);
    }
    request.policy = { tools: { only: ['write'] }, skills: { extra: 'on' },
      mcp: { add: [{ name: 'explicit', transport: 'stdio', command: 'unused' }] } };
    const { resources } = await rr.resolve(request);
    expect((await rr.tools(request, null)).filter(t => t.enabled).map(t => t.id)).toEqual(['write']);
    expect(resources.skills.map(s => s.id)).toEqual(['extra']);
    expect(resources.mcp.map(s => s.name)).toEqual(['explicit']);
  });

  it('默认值按引擎隔离，深拷贝，实际变化才通知，可退订', async () => {
    const rr = resolver();
    const callback = vi.fn();
    const stop = rr.watch(callback);
    const p: ResourcePolicy = { tools: { only: ['read'] } };
    await rr.setPolicy('pi', p);
    await rr.setPolicy('pi', p);
    p.tools!.only!.push('write');
    const copy = await rr.policy('pi');
    copy.tools!.only!.push('bash');
    expect((await rr.policy('pi')).tools?.only).toEqual(['read']);
    expect(await rr.policy('codex')).toEqual({});
    stop();
    await rr.setPolicy('pi', {});
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith({ type: 'pi' });
  });
});

describe('外部 MCP 与位置', () => {
  it('用户、项目文件、本地项目、会话增删依次合并，列表只显示元数据和实际状态', async () => {
    const rr = resolver({ env: { BIN: 'local' } });
    await json(path.join(configDir, '.claude.json'), {
      mcpServers: { u: { command: '${BIN}', args: ['${MISSING:-arg}'] }, drop: { command: 'unused' } },
      projects: { [cwd]: { mcpServers: { p: { type: 'sse', url: 'https://invalid.local' } }, disabledMcpServers: ['skip'] } },
    });
    await json(path.join(cwd, '.mcp.json'), {
      mcpServers: { p: { command: 'file' }, skip: { command: 'unused' }, cosyee: { command: 'shadow' } },
    });
    request.policy = { mcp: { add: [{ name: 's', transport: 'http', url: 'https://invalid.local/session' }], remove: ['drop'] } };
    const result = (await rr.resolve(request)).resources;
    expect(result.mcp).toEqual([
      { name: 'u', transport: 'stdio', command: 'local', args: ['arg'], env: {} },
      { name: 'p', transport: 'sse', url: 'https://invalid.local', headers: {} },
      { name: 's', transport: 'http', url: 'https://invalid.local/session' },
    ]);
    const list = await rr.mcp(request, { tools: [], mcp: [
      { name: 'p', source: 'session', state: 'connected', toolIds: ['mcp__p__read'] },
    ] });
    expect(list.map(m => [m.name, m.source, m.state])).toEqual([
      ['u', 'user', 'unknown'], ['p', 'project', 'connected'], ['skip', 'project', 'disabled'],
      ['s', 'session', 'unknown'], ['cosyee', 'cosyee', 'unknown'],
    ]);
    expect(list.find(m => m.name === 'p')?.toolIds).toEqual(['mcp__p__read']);
    expect(JSON.stringify(list)).not.toContain('invalid.local');
  });

  it('拒绝覆盖内置 MCP，显式移除内置服务时不再注册桥', async () => {
    const rr = resolver();
    await expect(rr.setPolicy('pi', { mcp: { add: [{ name: 'cosyee', transport: 'stdio', command: 'fake' }] } }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    request.policy = { mcp: { remove: ['cosyee'] } };
    expect((await rr.resolve(request)).resources.cosyeeTools).toEqual([]);
  });

  it('会话和引擎策略均拒绝结构错误的 MCP 配置，错误不进入有效策略', async () => {
    const rr = resolver();
    for (const add of [
      {}, [{ name: 1, transport: 'http', url: 'https://invalid.local' }],
      [{ name: 'sample', transport: 'stdio', command: 'node', args: [42] }],
      [{ name: 'sample', transport: 'sse', url: 'https://invalid.local', headers: { invalid: [] } }],
    ]) {
      const policy = { mcp: { add } } as ResourcePolicy;
      await expect(rr.setPolicy('pi', policy)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      await expect(rr.resolve({ ...request, policy })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    expect(await rr.policy('pi')).toEqual({});
  });

  it('沙箱只读挂载启用的 Skill 和插件命令，映射提示、正文和 stdio 参数，保持 URL', async () => {
    const bin = path.join(pluginDir, 'bin');
    await mkdir(bin);
    const script = path.join(bin, 'hello.mjs');
    const dir = await skill(pluginDir, 'hello', 'node "' + script + '" ${CLAUDE_SKILL_DIR}');
    await skill(configDir, 'unused');
    const rr = resolver({ basePrompt: () => 'base ' + cwd });
    request.policy = { skills: { unused: 'off' }, mcp: { add: [
      { name: 'p', transport: 'stdio', command: 'C:/Program Files/nodejs/node.exe', args: [script], env: { ROOT: cwd } },
    ] } };
    request.systemPrompt = '"C:/Program Files/nodejs/node.exe" "' + script.replaceAll('\\', '/') + '" https://invalid.local';
    const toGuest = (host: string) => '/shared/' + path.relative(root, host).replaceAll('\\', '/');
    const vm = { ...request, paths: { toGuest, toHost: () => null } };
    const out = await rr.resolve(vm);
    expect(out.systemPrompt).toBe('base /shared/my project\n\nnode "/shared/plugin/bin/hello.mjs" https://invalid.local');
    expect(out.resources.skills[0].dir).toBe(toGuest(dir));
    expect(out.resources.mcp[0]).toMatchObject({ command: 'node', args: [toGuest(script)], env: { ROOT: toGuest(cwd) } });
    expect(out.mounts).toEqual([dir, bin].map(host => ({ host, guest: toGuest(host), mode: 'ro' })));
    expect((await rr.skillContent(vm, 'cosyee:hello', 'user'))?.body).toBe('node "' + toGuest(script) + '" ' + toGuest(dir));
    const direct = await rr.resolve(request);
    expect(direct.mounts).toEqual([]);
    expect(direct.systemPrompt).toContain(request.systemPrompt);
    expect(direct.resources.revision).not.toBe(out.resources.revision);
  });

  it('相同内容续接只追加一次，正文同长度更新和提示变化均改变 revision', async () => {
    await skill(configDir, 'a', 'one');
    const rr = resolver({ basePrompt: () => 'base' });
    request.systemPrompt = 'extra';
    const first = await rr.resolve(request);
    const next = await rr.resolve({ ...request, sessionId: 'resume' });
    expect(next.systemPrompt).toBe('base\n\nextra');
    expect(next.resources.revision).toBe(first.resources.revision);
    await skill(configDir, 'a', 'two');
    const changed = await rr.resolve(request);
    expect(changed.resources.revision).not.toBe(first.resources.revision);
    request.systemPrompt = 'other';
    expect((await rr.resolve(request)).resources.revision).not.toBe(changed.resources.revision);
  });

  it('只通过 stdio MCP 使用插件命令时也挂载 bin，忽略未引用目录', async () => {
    const bin = path.join(pluginDir, 'bin');
    await mkdir(bin);
    const rr = resolver();
    const toGuest = (host: string) => '/shared/' + path.relative(root, host).replaceAll('\\', '/');
    const vm = { ...request, paths: { toGuest, toHost: () => null } };
    expect((await rr.resolve(vm)).mounts).toEqual([]);
    const script = path.join(bin, 'helper.mjs');
    const result = await rr.resolve({ ...vm, policy: { mcp: { add: [
      { name: 'helper', transport: 'stdio', command: 'node', args: [script] },
    ] } } });
    expect(result.resources.mcp[0]).toMatchObject({ args: [toGuest(script)] });
    expect(result.mounts).toEqual([{ host: bin, guest: toGuest(bin), mode: 'ro' }]);
  });

  it('沙箱拒绝相对路径，多个目录映射到同一位置时报冲突', async () => {
    await skill(configDir, 'first');
    await skill(configDir, 'second');
    const rr = resolver();
    const mapped = (guest: string) => rr.resolve({ ...request, paths: { toGuest: () => guest, toHost: () => null } });
    await expect(mapped('relative')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(mapped('/same')).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('监听已观察的项目 Skill，最后退订释放文件监听', async () => {
    const dir = await skill(path.join(cwd, '.claude'), 'project');
    const rr = resolver();
    const changed = vi.fn();
    const stop = rr.watch(changed);
    try {
      await rr.resolve(request);
      await writeFile(path.join(dir, 'SKILL.md'), 'new');
      await vi.waitFor(() => expect(changed).toHaveBeenCalledWith({ cwd }));
    } finally {
      stop();
    }
  });
});

describe('外部 MCP 命令解析', () => {
  const tool = 'engine-mcp-test-tool';

  async function installTool() {
    const bin = path.join(root, 'bin');
    await mkdir(bin, { recursive: true });
    const file = path.join(bin, process.platform === 'win32' ? `${tool}.cmd` : tool);
    await writeFile(file, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n');
    if (process.platform !== 'win32') await chmod(file, 0o755);
    const pathEnv: NodeJS.ProcessEnv = process.platform === 'win32'
      ? { PATH: bin, PATHEXT: '.cmd' }
      : { PATH: bin };
    return { file, pathEnv };
  }

  it('宿主放置时解析用户、项目、.mcp.json 与会话策略的裸命令，VM 放置保持裸命令', async () => {
    const { file, pathEnv } = await installTool();
    const rr = resolver({ env: { TOOL: tool }, pathEnv });
    await json(path.join(configDir, '.claude.json'), {
      mcpServers: {
        user: { command: '${TOOL}', args: ['--x'] },
        userBare: { command: tool },
      },
      projects: {
        [cwd]: { mcpServers: { local: { command: tool } } },
      },
    });
    await json(path.join(cwd, '.mcp.json'), {
      mcpServers: { file: { command: tool } },
    });
    request.policy = { mcp: { add: [
      { name: 'session', transport: 'stdio', command: tool },
      { name: 'web', transport: 'http', url: 'https://invalid.local/mcp' },
    ] } };
    const host = (await rr.resolve(request)).resources.mcp;
    expect(host.map(spec => spec.name)).toEqual(['user', 'userBare', 'file', 'local', 'session', 'web']);
    for (const spec of host) {
      if (spec.transport === 'stdio') expect(spec.command).toBe(file);
    }
    expect(host.find(spec => spec.name === 'user')).toMatchObject({ args: ['--x'] });
    expect(host.find(spec => spec.name === 'web')).toEqual({
      name: 'web', transport: 'http', url: 'https://invalid.local/mcp',
    });

    const vm = { ...request, paths: { toGuest: () => '/shared', toHost: () => null } };
    const guest = (await rr.resolve(vm)).resources.mcp;
    expect(guest.map(spec => spec.name)).toEqual(host.map(spec => spec.name));
    for (const spec of guest) {
      if (spec.transport === 'stdio') expect(spec.command).toBe(tool);
    }
  });

  it('含 / 的相对命令按 cwd 解析，找不到的命令原样返回，会话策略同样处理', async () => {
    const rr = resolver({ pathEnv: { PATH: path.join(root, 'empty-bin') } });
    request.policy = { mcp: { add: [
      { name: 'relative', transport: 'stdio', command: './tools/server' },
      { name: 'missing', transport: 'stdio', command: 'no-such-engine-mcp-command' },
    ] } };
    const mcp = (await rr.resolve(request)).resources.mcp;
    expect(mcp.find(spec => spec.name === 'relative')).toMatchObject({
      transport: 'stdio', command: path.resolve(cwd, 'tools/server'),
    });
    expect(mcp.find(spec => spec.name === 'missing')).toMatchObject({
      transport: 'stdio', command: 'no-such-engine-mcp-command',
    });
  });

  it('未传 pathEnv 时默认使用 process.env 解析且不抛错', async () => {
    const rr = resolver();
    request.policy = { mcp: { add: [
      { name: 'unknown', transport: 'stdio', command: 'cosyee-missing-mcp-command-for-default-env' },
    ] } };
    const mcp = (await rr.resolve(request)).resources.mcp;
    expect(mcp).toEqual([
      { name: 'unknown', transport: 'stdio', command: 'cosyee-missing-mcp-command-for-default-env' },
    ]);
  });
});
