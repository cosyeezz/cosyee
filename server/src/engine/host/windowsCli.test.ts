import { win32 as path } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { windowsCommand } from '../runtime/windowsCommand.js';
import { prepareWindowsCli } from './windowsCli.js';

interface File {
  text?: string;
  bytes?: Buffer;
  real?: string;
  directory?: boolean;
  denied?: boolean;
  size?: number;
  replaced?: 'inode' | 'device' | 'directory';
}

const files = new Map<string, File>();
const lookups: string[] = [];
const opened: string[] = [];
const closed: string[] = [];

function fileAt(file: string) {
  const item = files.get(file);
  if (!item) throw Object.assign(new Error('private: ' + file), { code: 'ENOENT' });
  return item;
}

function stat(item: File) {
  return { isFile: () => !item.directory, size: item.size ?? item.bytes?.length ?? Buffer.byteLength(item.text ?? ''), dev: 7, ino: 1 };
}

// 只在内存中模拟 Windows 目录、文件类型和 realpath 重定向，不创建链接或访问已安装的 CLI。
vi.mock('node:fs/promises', () => ({
  default: {
    async lstat(file: string) {
      lookups.push(file);
      const item = fileAt(file);
      if (item.denied) throw Object.assign(new Error('private: ' + file), { code: 'EACCES' });
      return stat(item);
    },
    async realpath(file: string) { return fileAt(file).real ?? file; },
    async open(file: string, mode: string) {
      const item = fileAt(file);
      opened.push(file);
      expect(mode).toBe('r');
      return {
        async stat() {
          return { ...stat(item), isFile: () => item.replaced !== 'directory',
            ino: item.replaced === 'inode' ? 2 : 1, dev: item.replaced === 'device' ? 8 : 7 };
        },
        async read(buf: Buffer, offset: number, length: number, position: number) {
          const text = item.bytes ?? Buffer.from(item.text ?? '');
          return { bytesRead: text.copy(buf, offset, position, position + length) };
        },
        async close() { closed.push(file); },
      };
    },
  },
}));

const prefix = 'X:\\工具 目录 (甲)';
const node = 'Y:\\宿主 (运行时)\\node.exe';
const modules = path.join(prefix, 'node_modules');
const host = { placement: 'host', node, arch: 'x64' } as const;
const args = ['-c', 'cli_auth_credentials_store="file"', '--settings', '{"a":"b"}',
  '--append-system-prompt', '两行\n"a b" & %PATH% ! ^ | <>()', '尾\\', ''];
const unsupported = { code: 'UNSUPPORTED' };
const unavailable = { code: 'ENGINE_UNAVAILABLE' };

beforeEach(() => {
  files.clear();
  lookups.length = opened.length = closed.length = 0;
  files.set(node, {});
});
afterEach(() => { expect(closed).toEqual(opened); });

const layouts = {
  claude: ['@anthropic-ai/claude-code', 'cli.js'],
  pi: ['@earendil-works/pi-coding-agent', 'dist/bundle/cli.js'],
  dsh: ['@deepseek-ai/dsh', 'lib/bin.js'],
  codebuddy: ['@tencent-ai/codebuddy-code', 'bin/codebuddy'],
  codex: ['@openai/codex', 'bin/codex.js'],
};

function install(type: keyof typeof layouts, local = false, ext = 'cmd', bin: string = type) {
  const [name, relative] = layouts[type];
  const root = path.join(modules, name);
  const entry = path.join(root, relative);
  const manifest = path.join(root, 'package.json');
  const shim = path.join(local ? path.join(modules, '.bin') : prefix, bin + '.' + ext);
  const target = (local ? '../' : 'node_modules/') + name + '/' + relative;
  const cmd = '@node "%~dp0\\' + target.replace(/\//g, '\\') + '" %*';
  const ps = '& "$basedir/node$exe" "$basedir/' + target + '" $args';
  files.set(shim, { text: ext === 'ps1' ? ps : cmd });
  files.set(manifest, { text: JSON.stringify({ name, bin: { [bin]: './' + relative } }) });
  files.set(entry, {});
  return { root, entry, manifest, shim, name, relative, target, cmd, ps };
}

function platform(root: string, place: 'nested' | 'hoisted' | 'bundled', arch = 'x64') {
  const name = '@openai/codex-win32-' + arch;
  const dir = place === 'nested' ? path.join(root, 'node_modules', name) :
    place === 'hoisted' ? path.join(modules, name) : root;
  const triple = (arch === 'x64' ? 'x86_64' : 'aarch64') + '-pc-windows-msvc';
  const exe = path.join(dir, 'vendor', triple, 'bin', 'codex.exe');
  const manifest = path.join(dir, 'package.json');
  if (place !== 'bundled') files.set(manifest, { text: JSON.stringify({ name }) });
  files.set(exe, {});
  return { exe, manifest };
}

describe('Windows 宿主 CLI 入口', () => {
  it('Kiro 使用官方原生名，Agy 固定垫片只解析同目录原生入口', async () => {
    const kiro = path.join(prefix, 'kiro-cli.exe');
    const native = path.join(prefix, 'agy.exe');
    files.set(kiro, {});
    files.set(native, {});
    expect(await prepareWindowsCli('kirocli', { command: kiro, args }, host)).toEqual({ command: kiro, args });
    for (const ext of ['cmd', 'bat']) {
      const command = path.join(prefix, 'agy.' + ext);
      const text = '@echo off\r\n"%~dp0agy.exe" %*';
      files.set(command, { text });
      expect(await prepareWindowsCli('agy', { command, args }, host)).toEqual({ command: native, args });
      for (const bad of ['echo bad', text + ' & bad', text.replace('agy.exe', '../agy.exe')]) {
        files.set(command, { text: bad });
        await expect(prepareWindowsCli('agy', { command, args }, host)).rejects.toMatchObject(unsupported);
      }
    }
  });

  it('VM 原样使用内置入口，不访问宿主文件', async () => {
    const cli = { command: '/opt/bin/pi', args, version: 'vm' };
    expect(await prepareWindowsCli('pi', cli, { ...host, placement: 'vm' })).toBe(cli);
    expect(lookups).toEqual([]);
  });

  it.each(['agy', 'claude', 'codex', 'pi', 'codebuddy'])('%s 原生 EXE 不经脚本或 Node，保留宿主选择', async type => {
    const command = path.join(prefix, type + '.EXE');
    const cli = { command, version: 'v1', args: ['--log-file', path.join(prefix, '一.log')] };
    files.set(command, {});
    const result = await prepareWindowsCli(type, cli, host);
    expect(result).toEqual(cli);
    expect(windowsCommand(result.command, result.args!, { cwd: prefix }, 'X:\\System32').file).toBe(command);
    expect(lookups).toEqual([command]);
    expect(opened).toEqual([]);
  });

  it.each([
    ['claude', false, 'cmd', 'claude'],
    ['pi', true, 'bat', 'pi'],
    ['dsh', false, 'ps1', 'dsh'],
    ['codebuddy', true, 'ps1', 'codebuddy'],
    ['codebuddy', false, 'cmd', 'cbc'],
    ['codex', true, 'cmd', 'codex'],
  ] as const)('%s 垫片 local=%s .%s %s 保留前置参数、引号和整段提示', async (type, local, ext, bin) => {
    const { entry, shim, manifest } = install(type, local, ext, bin);
    const cli = { command: shim.replace(/\\/g, '/'), args: [...args], version: '1.2.3' };
    const result = await prepareWindowsCli(type, cli, host);
    expect(result).toEqual({ command: node, args: [entry, ...args], version: cli.version });
    expect(cli.args).toEqual(args);
    const prepared = windowsCommand(result.command, result.args!, { cwd: prefix }, 'X:\\System32');
    expect(prepared.argv).toEqual([node, entry, ...args]);
    expect(prepared.line).toContain('cli_auth_credentials_store=\\"file\\"');
    expect(opened).toEqual([shim, manifest]);
    expect(lookups).toHaveLength(type === 'codex' ? 7 : 4);
  });

  it('识别 npm 的 cmd 转发末行、反斜线清单和 Pi 字符串 bin', async () => {
    const { name, entry, manifest, shim, target } = install('pi', true);
    files.set(manifest, { text: JSON.stringify({ name, bin: '.\\dist\\bundle\\cli.js' }) });
    files.set(shim, { text: [
      '\uFEFF@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL',
      'CALL :find_dp0', 'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (',
      '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\' + target + '" %*',
    ].join('\r\n') });
    expect(await prepareWindowsCli('pi', { command: shim }, host)).toEqual({ command: node, args: [entry] });
  });

  it('PowerShell 多处分支必须指向同一入口', async () => {
    const { shim, ps, target, entry } = install('dsh', true, 'ps1');
    const text = ['#!/usr/bin/env pwsh', '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent',
      'if ($MyInvocation.ExpectingInput) {', '  $input | ' + ps, '} else {', '  & "node$exe" "$PSScriptRoot/' + target + '" $args',
      '}', '$ret=$LASTEXITCODE', 'exit $ret'].join('\n');
    files.set(shim, { text });
    expect((await prepareWindowsCli('dsh', { command: shim }, host)).args).toEqual([entry]);
    files.set(shim, { text: text.replace(target, '../@other/dsh/lib/bin.js') });
    await expect(prepareWindowsCli('dsh', { command: shim }, host)).rejects.toMatchObject(unsupported);
  });

  it('已定位到全局包根、脚本或 Node + 脚本时只加入一次入口', async () => {
    const { root, entry, manifest } = install('dsh');
    files.set(path.join(prefix, 'node.exe'), {});
    const expected = { command: node, args: [entry, ...args] };
    for (const cli of [{ command: root, args }, { command: entry, args }, expected]) {
      expect(await prepareWindowsCli('dsh', cli, host)).toEqual(expected);
    }
    expect(opened).toEqual([manifest, manifest, manifest]);
    expect(lookups).not.toContain(path.join(prefix, 'node.exe'));
  });

  it('CodeBuddy 的 24000 字符提示保持为单个参数，最终长度仍由 W2 限制', async () => {
    const { entry, shim } = install('codebuddy', true);
    const cli = await prepareWindowsCli('codebuddy', { command: shim, args: ['--acp'] }, host);
    const prompt = '换行\n"带引号" & (一)'.padEnd(24000, '文');
    const prepare = (text: string) => windowsCommand(cli.command,
      [...cli.args!, '--append-system-prompt', text], { cwd: prefix }, 'X:\\System32');
    expect(prepare(prompt).argv).toEqual([node, entry, '--acp', '--append-system-prompt', prompt]);
    expect(() => prepare(prompt + prompt)).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  });

  it('显式覆盖无效不能改用同目录另一个候选或改搜 PATH', async () => {
    const { shim, cmd } = install('pi');
    const other = shim.replace('.cmd', '.bat');
    files.set(other, { text: cmd });
    files.delete(shim);
    await expect(prepareWindowsCli('pi', { command: shim }, host)).rejects.toMatchObject(unavailable);
    expect(lookups).toEqual([shim]);
  });
});

describe('Codex 平台入口', () => {
  it.each([['nested', 'x64'], ['hoisted', 'arm64'], ['bundled', 'x64']] as const)(
    '%s %s 优先用匹配的原生程序，配置不丢失', async (place, arch) => {
      const { shim, root } = install('codex', true);
      const { exe } = platform(root, place, arch);
      if (place === 'hoisted') platform(root, 'nested', 'x64');
      const result = await prepareWindowsCli('codex', { command: shim, args }, { ...host, arch });
      expect(result).toEqual({ command: exe, args });
      expect(windowsCommand(result.command, result.args!, { cwd: prefix }, 'X:\\System32').argv).toEqual([exe, ...args]);
      expect(lookups).not.toContain(node);
      expect(opened).not.toContain(exe);
    });

  it('平台包按内嵌、同层提升、包内 vendor 顺序，命中后不继续找', async () => {
    const { root, entry } = install('codex');
    const nested = platform(root, 'nested');
    const hoisted = platform(root, 'hoisted');
    const bundled = platform(root, 'bundled');
    const cli = { command: node, args: [entry, ...args] };
    expect(await prepareWindowsCli('codex', cli, host)).toEqual({ command: nested.exe, args });
    expect(lookups).not.toContain(hoisted.exe);
    files.delete(nested.exe);
    expect((await prepareWindowsCli('codex', { command: root }, { placement: 'host', arch: 'x64' })).command)
      .toBe(hoisted.exe);
    expect(lookups).not.toContain(bundled.exe);
  });

  it('已指定 Node 的 Codex 覆盖失效时不悄悄换成原生程序', async () => {
    const { root, entry } = install('codex');
    platform(root, 'nested');
    files.delete(node);
    await expect(prepareWindowsCli('codex', { command: node, args: [entry] }, host)).rejects.toMatchObject(unavailable);
  });

  it('平台清单缺失或原生文件访问失败不能当作未安装', async () => {
    const { root, shim } = install('codex');
    const { manifest, exe } = platform(root, 'nested');
    platform(root, 'hoisted');
    files.delete(manifest);
    await expect(prepareWindowsCli('codex', { command: shim }, host)).rejects.toMatchObject(unavailable);
    files.set(exe, { denied: true });
    await expect(prepareWindowsCli('codex', { command: shim }, host)).rejects.toMatchObject(unavailable);
  });

  it('同名假平台包、伪目录、重定向不得被后备 EXE 或 Node 遮盖', async () => {
    const { root, shim } = install('codex');
    const { exe, manifest } = platform(root, 'nested');
    platform(root, 'hoisted');
    files.set(manifest, { text: '{"name":"@openai/codex-win32-arm64"}' });
    await expect(prepareWindowsCli('codex', { command: shim }, host)).rejects.toMatchObject(unsupported);
    for (const item of [{ directory: true }, { real: path.join(prefix, 'codex.exe') }]) {
      platform(root, 'nested');
      files.set(exe, item);
      await expect(prepareWindowsCli('codex', { command: shim }, host)).rejects.toMatchObject(unsupported);
    }
  });

  it('显式选中 npm EXE 仍查对应清单和架构，不按文件名冒充独立安装', async () => {
    const { root } = install('codex');
    const nested = platform(root, 'nested');
    const bundled = platform(root, 'bundled');
    for (const { exe, manifest } of [nested, bundled]) {
      const cli = { command: exe, args };
      expect(await prepareWindowsCli('codex', cli, host)).toEqual(cli);
      await expect(prepareWindowsCli('codex', cli, { ...host, arch: 'arm64' })).rejects.toMatchObject(unsupported);
      files.set(manifest, { text: '{"name":"other"}' });
      await expect(prepareWindowsCli('codex', cli, host)).rejects.toMatchObject(unsupported);
    }
    for (const type of ['pi', 'agy', 'codex']) {
      const command = path.join(modules, 'other', type + '.exe');
      files.set(command, {});
      await expect(prepareWindowsCli(type, { command }, host)).rejects.toMatchObject(unsupported);
    }
  });

  it('未知架构不用于拼包名，不探测额外目录', async () => {
    const { root } = install('codex');
    await expect(prepareWindowsCli('codex', { command: root }, { ...host, arch: '../x64' }))
      .rejects.toMatchObject(unsupported);
    expect(lookups).toHaveLength(2);
  });
});

describe('拒绝不可信或不完整的 Windows CLI', () => {
  it('不猜引擎，不执行未知脚本、系统外壳或 Agy 垫片', async () => {
    for (const [type, name] of [
      ['agy', 'powershell.exe'], ['pi', 'cmd.exe'], ['pi', 'other.cmd'], ['pi', 'pi'],
      ['pi', 'cli.js'], ['pi', 'pi.sh'], ['pi', 'codex.exe'], ['dsh', 'dsh.exe'], ['kirocli', 'kirocli.exe'],
      ['unknown', 'unknown.exe'], ['constructor', 'constructor.cmd'], ['claude', 'pi.cmd'],
    ]) {
      const command = path.join(prefix, name);
      files.set(command, { text: 'echo bad' });
      await expect(prepareWindowsCli(type, { command }, host)).rejects.toMatchObject(unsupported);
    }
    expect(lookups).toEqual([]);
  });

  it('相对路径、设备、ADS、点段和含混别名在访问文件前失败', async () => {
    for (const command of ['pi.cmd', 'X:pi.cmd', '\\pi.cmd', '\\\\host\\share\\pi.cmd', '\\\\?\\X:\\pi.cmd',
      'X:\\nul\\pi.cmd', 'X:\\a:stream\\pi.cmd', 'X:\\x.\\pi.cmd', 'X:\\x \\pi.cmd', 'X:\\x\\..\\pi.cmd',
      'X:\\.\\pi.cmd', 'X:\\a"b\\pi.cmd', 'X:\\a\0b\\pi.cmd', 'X:\\a\nb\\pi.cmd', 'X:\\\\pi.cmd']) {
      await expect(prepareWindowsCli('pi', { command }, host)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    expect(lookups).toEqual([]);
  });

  it('非标准 .bin、伪包根或伪脚本路径不得借用附近包', async () => {
    const { root, entry, cmd } = install('pi', true);
    for (const command of [path.join(prefix, '.bin', 'pi.cmd'), root + '-other', entry.replace('node_modules', 'not_node_modules'),
      entry.replace('cli.js', 'run.js'), entry.replace('@earendil-works', '@wrong')]) {
      files.set(command, { text: cmd });
      await expect(prepareWindowsCli('pi', { command }, host)).rejects.toMatchObject(unsupported);
    }
    expect(lookups).toEqual([]);
  });

  it('同目录存在其它引擎和嵌套全局包时，.bin 不能改指这些入口', async () => {
    const { shim, cmd } = install('pi', true);
    const other = install('dsh', true);
    const global = install('pi');
    for (const text of [other.cmd, global.cmd, cmd.replace('..\\', '..\\..\\node_modules\\')]) {
      files.set(shim, { text });
      await expect(prepareWindowsCli('pi', { command: shim }, host)).rejects.toMatchObject(unsupported);
    }
    expect(new Set(lookups)).toEqual(new Set([shim]));
  });

  it('Node 只能来自明确选择的绝对路径，拒绝任意参数、重选和嵌套垫片', async () => {
    const { entry, root, shim } = install('pi');
    const other = path.join(prefix, 'node.exe');
    const fake = path.join(prefix, 'not-node.exe');
    files.set(other, {});
    files.set(fake, {});
    await expect(prepareWindowsCli('pi', { command: shim }, { placement: 'host' })).rejects.toMatchObject(unavailable);
    await expect(prepareWindowsCli('pi', { command: shim }, { ...host, node: fake })).rejects.toMatchObject(unsupported);
    await expect(prepareWindowsCli('pi', { command: shim }, { ...host, node: 'node.exe' }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(prepareWindowsCli('pi', { command: other, args: [entry] }, host)).rejects.toMatchObject(unsupported);
    await expect(prepareWindowsCli('pi', { command: node, args: ['-e', 'bad'] }, host))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    for (const arg of [root, shim, path.join(prefix, 'unknown.js')]) {
      await expect(prepareWindowsCli('pi', { command: node, args: [arg] }, host)).rejects.toMatchObject(unsupported);
    }
    await expect(prepareWindowsCli('pi', { command: node }, host)).rejects.toMatchObject(unsupported);
  });

  it('只识别固定转发脚本，拒绝额外语句、转义、错误包或多目标', async () => {
    const { shim, cmd, target } = install('claude');
    for (const text of ['@echo off', 'echo ' + cmd, cmd + ' & echo bad', 'echo bad\n' + cmd,
      cmd + '\n@node "%~dp0\\node_modules\\other\\cli.js" %*', cmd.replace('%*', '--exec %*'),
      cmd.replace('cli.js', '../cli.js'), cmd.replace('cli.js', 'other.js'), cmd.replace('node_modules', '%ENV%'),
      cmd.replace('node_modules', '..\\node_modules'), '@node "' + target + '" %*']) {
      files.set(shim, { text });
      await expect(prepareWindowsCli('claude', { command: shim }, host)).rejects.toMatchObject(unsupported);
    }
    expect(new Set(opened)).toEqual(new Set([shim]));
  });

  it('同名目录不能代替清单包名或正确的 bin，清单只作数据', async () => {
    const { manifest, name, relative, root } = install('pi');
    for (const pkg of [{ name: name + '-other', bin: relative }, { name }, { name, bin: { other: relative } },
      { name, bin: 1 }, { name, bin: 'dist/fake.js' }, { name, bin: { pi: '../' + relative } },
      { name, bin: { pi: relative, PI: 'dist/foreign.js' } },
      { name, bin: { pi: 'dist/../' + relative } }, { name, bin: { pi: 'X:\\' + relative } },
      { name, bin: { pi: '$(echo bad)' } }]) {
      files.set(manifest, { text: JSON.stringify(pkg) });
      await expect(prepareWindowsCli('pi', { command: root }, host)).rejects.toMatchObject(unsupported);
    }
    expect(new Set(lookups)).toEqual(new Set([manifest]));
  });

  it('清单拒绝重复键和等价转义，不把字符串或不同对象里的同名键当冲突', async () => {
    const { name, root, entry, manifest } = install('pi');
    const valid = JSON.stringify({ name, bin: { pi: 'dist/bundle/cli.js' },
      scripts: { pi: 'echo "bin": {' }, data: [{ name: 'a' }, { name: 'b' }] });
    for (const text of [valid.replace('{', '{"name":"other",'), valid.replace('{', '{"b\\u0069n":"bad",'),
      valid.replace('"pi":', '"pi":"bad","p\\u0069":')]) {
      files.set(manifest, { text });
      await expect(prepareWindowsCli('pi', { command: root }, host)).rejects.toMatchObject(unsupported);
    }
    files.set(manifest, { text: valid });
    expect((await prepareWindowsCli('pi', { command: root }, host)).args).toEqual([entry]);
  });

  it('CodeBuddy 别名不可与主入口冲突，Claude 不能用错名的字符串 bin', async () => {
    const cb = install('codebuddy', false, 'cmd', 'cbc');
    files.set(cb.manifest, { text: JSON.stringify({ name: cb.name, bin: { cbc: cb.relative, codebuddy: 'bad' } }) });
    await expect(prepareWindowsCli('codebuddy', { command: cb.shim }, host)).rejects.toMatchObject(unsupported);
    const claude = install('claude');
    files.set(claude.manifest, { text: JSON.stringify({ name: claude.name, bin: claude.relative }) });
    await expect(prepareWindowsCli('claude', { command: claude.shim }, host)).rejects.toMatchObject(unsupported);
  });

  it.each(['shim', 'manifest', 'entry', 'node', 'exe'] as const)('%s 必须存在、是普通文件且真实路径一致', async key => {
    const pkg = install('pi');
    const exe = path.join(prefix, 'pi.exe');
    const command = key === 'exe' ? exe : pkg.shim;
    const file = key === 'node' ? node : key === 'exe' ? exe : pkg[key];
    const original = files.get(file);
    files.delete(file);
    await expect(prepareWindowsCli('pi', { command }, host)).rejects.toMatchObject(unavailable);
    files.set(file, { ...original, directory: true });
    await expect(prepareWindowsCli('pi', { command }, host)).rejects.toMatchObject(unsupported);
    for (const real of [file.replace(':\\', ':\\escape\\'), file.replace('目录', '目录外').replace('宿主', '宿主外'),
      file.slice(0, 3) + file.slice(3).toUpperCase()]) {
      files.set(file, { ...original, real });
      await expect(prepareWindowsCli('pi', { command }, host)).rejects.toMatchObject(unsupported);
    }
    expect(opened).not.toContain(file);
  });

  it('大文件在打开前拒绝，打开后替换或增长也拒绝且关闭句柄', async () => {
    const { shim, manifest, cmd } = install('pi');
    const valid = fileAt(manifest).text!;
    for (const [file, text] of [[shim, cmd], [manifest, valid]]) {
      files.set(file, { text: text.padEnd(65537) });
      await expect(prepareWindowsCli('pi', { command: shim }, host)).rejects.toMatchObject(unsupported);
      expect(opened).not.toContain(file);
      for (const replaced of ['inode', 'device', 'directory'] as const) {
        files.set(file, { text, replaced });
        await expect(prepareWindowsCli('pi', { command: shim }, host)).rejects.toMatchObject(unsupported);
      }
      files.set(file, { text: text + ' ', size: Buffer.byteLength(text) });
      await expect(prepareWindowsCli('pi', { command: shim }, host)).rejects.toMatchObject(unsupported);
      files.set(file, { text });
    }
  });

  it('拒绝空垫片和无效 UTF-8，大小上限本身仍可读取', async () => {
    const { shim, cmd, entry, manifest } = install('pi');
    files.set(shim, { text: '' });
    await expect(prepareWindowsCli('pi', { command: shim }, host)).rejects.toMatchObject(unsupported);
    expect(opened).toEqual([]);
    files.set(shim, { text: cmd.padEnd(65536) });
    expect((await prepareWindowsCli('pi', { command: shim }, host)).args).toEqual([entry]);
    const json = fileAt(manifest).text!;
    files.set(manifest, { bytes: Buffer.concat([Buffer.from('{"other":"'), Buffer.from([255]), Buffer.from('",' + json.slice(1))]) });
    await expect(prepareWindowsCli('pi', { command: shim }, host)).rejects.toMatchObject(unavailable);
  });

  it('无效 JSON 或 I/O 失败不会把本地路径与原文带出', async () => {
    const { manifest, root } = install('dsh');
    files.set(manifest, { text: 'private' });
    for (let i = 0; i < 2; i++) {
      await expect(prepareWindowsCli('dsh', { command: root }, host)).rejects.toMatchObject({
        ...unavailable, message: '无法读取 Windows CLI 入口或安装清单',
      });
      files.delete(manifest);
    }
  });
});
