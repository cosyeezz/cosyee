import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ResourceRequest } from '../contract.js';
import { resolveMcpCommand } from './command.js';
import { externalServers, mcpInventory, validateMcp } from './external.js';
import { ResourceWatch } from './files.js';
import { renderer } from './render.js';

const tool = 'sample tool';
let cwd: string;
let bin: string;
let installed: string;

beforeAll(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), 'cosyee-mcp-command-'));
  bin = path.join(cwd, 'MCP tools');
  await mkdir(bin);
  // 空文件只供解析器检查，绝不执行。
  for (const name of ['sample tool.BAT', 'sample tool.CMD', 'sample tool.CMD.CMD', 'direct.exe']) {
    await writeFile(path.join(bin, name), '', { flag: 'wx' });
  }
  await writeFile(path.join(cwd, 'sample tool.EXE'), '', { flag: 'wx' });
  installed = path.join(bin, process.platform === 'win32' ? 'sample tool.CMD' : tool);
  if (process.platform !== 'win32') {
    await writeFile(path.join(cwd, tool), '', { flag: 'wx', mode: 0o600 });
    await writeFile(installed, '', { flag: 'wx', mode: 0o755 });
  }
  await writeFile(path.join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: {
    file: { command: tool, args: ['file'] },
    project: { command: 'shadowed-file' },
    blockedFile: { command: tool },
  } }), { flag: 'wx' });
});

afterAll(async () => {
  await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
});

describe('MCP 命令查找', () => {
  it('Windows 去掉 PATH 项外层空白和引号，识别混合大小写的环境键', () => {
    const env = { Path: ` ;  "${bin}"  ;${cwd}`, PathExt: '.CMD;.BAT' };
    expect(resolveMcpCommand(tool, cwd, env, 'win32')).toBe(path.win32.join(bin, 'sample tool.CMD'));
  });

  it('Windows 默认扩展按目录逐项查找，未加引号的空格不拆分', () => {
    const env = { PATH: `${bin};${cwd}` };
    expect(resolveMcpCommand(tool, cwd, env, 'win32')).toBe(path.win32.join(bin, 'sample tool.BAT'));
    expect(resolveMcpCommand(tool, cwd, { PATH: cwd }, 'win32')).toBe(path.win32.join(cwd, 'sample tool.EXE'));
  });

  it('Windows 已带扩展时原文件优先，即使扩展不在 PATHEXT 内', () => {
    const env = { PATH: bin, PATHEXT: '.CMD' };
    for (const name of ['sample tool.CMD', 'direct.exe']) {
      expect(resolveMcpCommand(name, cwd, env, 'win32')).toBe(path.win32.join(bin, name));
    }
  });

  it('绝对路径保持原样，相对路径按 cwd 解析，未命中保留裸名', () => {
    const env = { PATH: bin, PATHEXT: '.CMD' };
    const absolute = installed.replaceAll('\\', '/');
    expect(resolveMcpCommand(absolute, cwd, {})).toBe(absolute);
    expect(resolveMcpCommand('./MCP tools/direct.exe', cwd, env)).toBe(path.join(bin, 'direct.exe'));
    expect(resolveMcpCommand('MCP tools\\direct.exe', cwd, env, 'win32')).toBe(path.win32.join(bin, 'direct.exe'));
    expect(resolveMcpCommand('missing tool', cwd, env)).toBe('missing tool');
    expect(resolveMcpCommand(tool, cwd, {})).toBe(tool);
  });

  it.skipIf(process.platform === 'win32')('POSIX 跳过不可执行的同名文件', () => {
    expect(resolveMcpCommand(tool, cwd, { PATH: `${cwd}:${bin}` })).toBe(installed);
  });
});

describe('外部 MCP 配置与宿主路径', () => {
  const session = { name: 'session', transport: 'stdio' as const, command: tool, args: ['session'] };
  const env = { TOOL: tool, LABEL: 'two words', PATH: 'expansion only' };

  function sources(paths?: ResourceRequest['paths']) {
    const request: ResourceRequest = {
      type: 'pi', accountId: 'test', kind: 'chat', cwd, unattended: false, ephemeral: false, paths,
    };
    const json = {
      mcpServers: {
        user: {
          command: '${TOOL}', args: ['--label', '${LABEL}', '${HOST_ONLY:-offline}'], env: { KeyName: '${PATH}' },
        },
        file: { command: 'shadowed-user' },
        blockedUser: { command: tool },
        removed: { command: tool },
        blank: { command: '  \t' },
        missing: {},
      },
      projects: {
        [cwd]: {
          mcpServers: { project: { command: tool, args: ['project'] }, session: { command: 'shadowed-project' } },
          disabledMcpServers: ['blockedUser', 'session'],
          disabledMcpjsonServers: ['blockedFile'],
        },
      },
    };
    return { request, json };
  }

  it.each(['pi', 'codex'] as const)('%s 应用模式不继承 Claude 用户或项目 MCP', async type => {
    const { request, json } = sources();
    const result = await externalServers({ ...request, type }, json, { add: [session] },
      env, new ResourceWatch(), { PATH: bin, PATHEXT: '.CMD' });
    expect(result.specs).toEqual([{ ...session, command: installed }]);
    expect([...result.servers.keys()]).toEqual(['session']);
  });

  it('Claude 应用模式只接受已批准的项目文件项', async () => {
    const { request, json } = sources();
    const project = json.projects[cwd]!;
    const config = { ...json, projects: { [cwd]: { ...project, enabledMcpjsonServers: ['file'] } } };
    const result = await externalServers({ ...request, type: 'claude' }, config, {}, env,
      new ResourceWatch(), { PATH: bin, PATHEXT: '.CMD' });
    expect(result.servers.get('file')?.spec).toMatchObject({ args: ['file'] });
    expect(result.servers.has('blockedFile')).toBe(false);
  });

  it('旧配置四类来源逐级覆盖，策略恢复禁用项，插值环境和命令查找环境互不借用', async () => {
    const { request, json } = sources();
    const pathEnv = { PATH: bin, PATHEXT: '.CMD', TOOL: 'wrong', HOST_ONLY: 'private' };
    const policy = { add: [session], remove: ['removed'] };
    validateMcp(policy);
    const result = await externalServers(request, json, policy, env, new ResourceWatch(), pathEnv, 'legacy');
    expect(result.specs).toHaveLength(4);
    expect(result.specs).toEqual(expect.arrayContaining([
      {
        name: 'user', transport: 'stdio', command: installed,
        args: ['--label', 'two words', 'offline'], env: { KeyName: 'expansion only' },
      },
      { name: 'file', transport: 'stdio', command: installed, args: ['file'], env: {} },
      { name: 'project', transport: 'stdio', command: installed, args: ['project'], env: {} },
      { ...session, command: installed },
    ]));
    expect(mcpInventory(result, [], null)).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'blockedUser', source: 'user', state: 'disabled' }),
      expect.objectContaining({ name: 'blockedFile', source: 'project', state: 'disabled' }),
      expect.objectContaining({ name: 'session', source: 'session' }),
    ]));
  });

  it('会话策略拒绝纯空白命令', () => {
    expect(() => validateMcp({ add: [{ ...session, command: ' \t ' }] }))
      .toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  });

  it('Guest 不读取宿主 PATH，保留裸名，映射绝对命令、参数和环境值', async () => {
    const { request, json } = sources({
      toGuest: host => '/guest/' + path.relative(cwd, host).replaceAll('\\', '/'),
      toHost: () => null,
    });
    const pathEnv = { get PATH(): string { throw new Error('Guest 不能读取宿主 PATH'); } };
    const absolute = {
      name: 'absolute', transport: 'stdio' as const, command: path.join(bin, 'direct.exe'),
      args: ['--dir', bin], env: { MixedKey: bin },
    };
    const policy = { add: [session, absolute], remove: ['removed'] };
    const result = await externalServers(request, json, policy, env, new ResourceWatch(), pathEnv, 'legacy');
    const render = renderer(request, { pluginDir: bin, configDir: cwd });
    const specs = result.specs.map(render.server);
    expect(specs).toHaveLength(5);
    for (const name of ['user', 'file', 'project', 'session']) {
      expect(specs.find(s => s.name === name)).toMatchObject({ transport: 'stdio', command: tool });
    }
    expect(specs.find(s => s.name === 'absolute')).toEqual({
      name: 'absolute', transport: 'stdio', command: '/guest/MCP tools/direct.exe',
      args: ['--dir', '/guest/MCP tools'], env: { MixedKey: '/guest/MCP tools' },
    });
  });
});
