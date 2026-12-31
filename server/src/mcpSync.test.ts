import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  availableMcpNames,
  backendMcpTransports,
  mcpServersFor,
  readMainMcpServers,
  type SyncedMcp,
} from './delegate/mcpSync.js';
import { localDelegateMcpPolicy } from './capabilities/delegateSource.js';
import { resolveMcpCommand } from './engine/resources/command.js';

let tmp: string;
let configDir: string;
let cwd: string;
let prevConfigDir: string | undefined;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'test-mcp-sync-'));
  configDir = path.join(tmp, 'config');
  cwd = path.join(tmp, 'repo');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'no-base');
});

afterEach(() => {
  if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const write = (p: string, v: unknown) => fs.writeFileSync(p, JSON.stringify(v), 'utf8');

function makeExecutable(dir: string, name: string, mode = 0o755): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, process.platform === 'win32' ? `${name}.CMD` : name);
  fs.writeFileSync(file, '#!/bin/sh\n');
  fs.chmodSync(file, mode);
  return file;
}

describe('readMainMcpServers', () => {
  it('合并用户 / .mcp.json / 项目本地（后者优先），去掉停用的，解析 stdio 与 http / sse，展开 ${VAR}', () => {
    write(path.join(configDir, '.claude.json'), {
      mcpServers: {
        top: { command: 'node', args: ['${HOME_X}/s.js'], env: { TOKEN: '${TOK:-dflt}', N: 3 } },
        dup: { command: 'user-version' },
        off: { command: 'x' },
        bad: { type: 'ws', url: 'ws://x' },
      },
      projects: {
        [cwd.replace(/\\/g, '/')]: {
          mcpServers: { dup: { type: 'http', url: 'https://p/mcp', headers: { A: 'b' } } },
          disabledMcpServers: ['off'],
        },
      },
    });
    write(path.join(cwd, '.mcp.json'), { mcpServers: { filed: { type: 'sse', url: 'https://f/sse' }, dup: { command: 'json-version' } } });
    const got = readMainMcpServers({ cwd, accountDir: configDir, env: { HOME_X: '/h' } });
    expect(got).toEqual([
      { name: 'top', type: 'stdio', command: 'node', args: ['/h/s.js'], env: { TOKEN: 'dflt', N: '3' } },
      { name: 'dup', type: 'http', url: 'https://p/mcp', headers: { A: 'b' } },
      { name: 'filed', type: 'sse', url: 'https://f/sse', headers: {} },
    ]);
  });

  it('按字段回退默认账号，保留本机凭据但不授予工具权限，跨机不认领本机依赖', () => {
    const base = process.env.CLAUDE_CONFIG_DIR!;
    fs.mkdirSync(base);
    write(path.join(base, '.claude.json'), { mcpServers: {
      web: { transport: 'http', url: 'https://u:${KEY}@example.org/?sig=${KEY}', headers: { Authorization: 'Bearer ${KEY}' } },
      cli: { command: './tool', args: ['${KEY}'], env: { TOKEN: '${KEY}' } },
      hidden: { command: 'disabled' }, cosyee: { command: 'reserved' },
    } });
    write(path.join(configDir, '.claude.json'), { projects: { [cwd]: { disabledMcpjsonServers: ['hidden'] } } });
    const input = { cwd, accountDir: configDir, env: { KEY: 'local' } };
    const sources = readMainMcpServers(input);
    const policy = localDelegateMcpPolicy(mcpServersFor('codex', sources));
    expect(policy).toEqual({ mcp: { add: [
      { name: 'web', transport: 'http', url: 'https://u:local@example.org/?sig=local', headers: { Authorization: 'Bearer local' } },
      { name: 'cli', transport: 'stdio', command: path.join(cwd, 'tool'), args: ['local'], env: { TOKEN: 'local' } },
    ] } });
    expect(readMainMcpServers({ ...input, backendId: 'remote' })).toEqual([]);
    expect(availableMcpNames(sources, 'remote').size).toBe(0);
    expect(mcpServersFor('remote', sources)).toEqual([]);
    expect(localDelegateMcpPolicy([])).toBeUndefined();
  });

  it('配置不存在时返回空', () => {
    expect(readMainMcpServers({ cwd, accountDir: configDir })).toEqual([]);
  });

  it('.mcp.json 里的裸命令按 env.PATH 解析成绝对路径', () => {
    const bin = path.join(tmp, 'bin-flow');
    const tool = makeExecutable(bin, 'flow-tool');
    write(path.join(cwd, '.mcp.json'), { mcpServers: { bare: { command: 'flow-tool' } } });
    expect(readMainMcpServers({ cwd, accountDir: configDir, env: { PATH: bin } })).toEqual([
      { name: 'bare', type: 'stdio', command: tool, args: [], env: {} },
    ]);
  });
});

describe('resolveMcpCommand', () => {
  it('PATH 里的可执行文件解析为绝对路径', () => {
    const bin = path.join(tmp, 'bin');
    const tool = makeExecutable(bin, 'mytool');
    const env = { PATH: `${path.join(tmp, 'missing')}${path.delimiter}${bin}` };
    expect(resolveMcpCommand('mytool', cwd, env)).toBe(tool);
  });

  it('已是绝对路径的保持不变', () => {
    const abs = path.join(tmp, 'bin', 'node');
    expect(resolveMcpCommand(abs, cwd, { PATH: path.join(tmp, 'bin') })).toBe(abs);
  });

  it('./x 按 cwd 解析', () => {
    expect(resolveMcpCommand('./x', cwd, {})).toBe(path.join(cwd, 'x'));
  });

  it('找不到的命令保持原值', () => {
    expect(resolveMcpCommand('no-such-cmd', cwd, { PATH: tmp })).toBe('no-such-cmd');
    expect(resolveMcpCommand('no-such-cmd', cwd, {})).toBe('no-such-cmd');
  });

  it.skipIf(process.platform === 'win32')('没有执行权限的文件被跳过', () => {
    const bin = path.join(tmp, 'bin-noexec');
    makeExecutable(bin, 'plain', 0o644);
    expect(resolveMcpCommand('plain', cwd, { PATH: bin })).toBe('plain');
  });

  it('win32 按 PATHEXT 命中 .cmd', () => {
    const bin = path.join(tmp, 'winbin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'mytool.cmd'), '@echo off\r\n');
    const got = resolveMcpCommand('mytool', cwd, { PATH: bin, PATHEXT: '.EXE;.cmd' }, 'win32');
    expect(got).toBe(path.win32.join(bin, 'mytool.cmd'));
  });
});

const servers: SyncedMcp[] = [
  { name: 'loc.al', type: 'stdio', command: 'c', args: [], env: {} },
  { name: 'web', type: 'http', url: 'https://w', headers: {} },
  { name: 'old', type: 'sse', url: 'https://o', headers: {} },
];

describe('按后端过滤', () => {
  it('Claude 走配置空间同步不显式传；codex 不收 sse；agy / pi 不收', () => {
    expect(backendMcpTransports('claude')).toBe('native');
    expect(mcpServersFor('claude', servers)).toEqual([]);
    expect(mcpServersFor('codex', servers).map((s) => s.name)).toEqual(['loc.al', 'web']);
    expect(mcpServersFor('codebuddy', servers)).toHaveLength(3);
    expect(mcpServersFor('agy', servers)).toEqual([]);
    expect(mcpServersFor('pi', servers)).toEqual([]);
  });

  it('可用名单按工具名写法归一；不指定后端时全算', () => {
    expect([...availableMcpNames(servers)]).toEqual(['loc_al', 'web', 'old']);
    expect([...availableMcpNames(servers, 'claude')]).toEqual(['loc_al', 'web', 'old']);
    expect([...availableMcpNames(servers, 'codex')]).toEqual(['loc_al', 'web']);
    expect([...availableMcpNames(servers, 'agy')]).toEqual([]);
  });
});

describe('委派统一来源契约', () => {
  it('ACP 后端支持的三种来源都只形成能力增量，不再拼接 session/new 参数', () => {
    expect(localDelegateMcpPolicy(mcpServersFor('codebuddy', servers))).toEqual({mcp:{add:[
      {name:'loc.al', transport:'stdio', command:'c', args:[], env:{}},
      {name:'web', transport:'http', url:'https://w', headers:{}},
      {name:'old', transport:'sse', url:'https://o', headers:{}},
    ]}});
  });

  it('Codex 授权范围不扩大，不再拼接 CLI 配置，跨机不生成本机增量', () => {
    const policy = localDelegateMcpPolicy(mcpServersFor('codex', servers));
    expect(policy?.mcp?.add?.map(s => s.name)).toEqual(['loc.al','web']);
    expect(JSON.stringify(policy)).not.toContain('mcp_servers.');
    expect(localDelegateMcpPolicy(mcpServersFor('remote', servers))).toBeUndefined();
  });
});
