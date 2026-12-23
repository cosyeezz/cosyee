import fs from 'node:fs/promises';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { win32 as path } from 'node:path';
import { EngineFault, fault, type DriverContext } from '../contract.js';

type Cli = NonNullable<DriverContext['cli']>;
export interface WindowsCliOptions {
  placement: 'host' | 'vm';
  /** 宿主按引擎版本要求选好的 node.exe。这里不探测、不替换。 */
  node?: string;
  arch?: string;
}

interface NpmEntry {
  name: string;
  bin: string;
  entry: string;
  alias?: string;
  stringBin?: boolean;
  codexNative?: boolean;
}

// 只登记有安装布局依据的命令。不能按文件名猜引擎，或把任意 bin 当作脚本路径。
const packages = new Map<string, NpmEntry>([
  ['claude', { name: '@anthropic-ai/claude-code', bin: 'claude', entry: 'cli.js' }],
  ['pi', { name: '@earendil-works/pi-coding-agent', bin: 'pi', entry: 'dist/bundle/cli.js', stringBin: true }],
  ['dsh', { name: '@deepseek-ai/dsh', bin: 'dsh', entry: 'lib/bin.js', stringBin: true }],
  ['codebuddy', { name: '@tencent-ai/codebuddy-code', bin: 'codebuddy', alias: 'cbc', entry: 'bin/codebuddy' }],
  ['codex', { name: '@openai/codex', bin: 'codex', entry: 'bin/codex.js', stringBin: true, codexNative: true }],
]);
const executables = new Set(['claude', 'pi', 'codebuddy', 'codex', 'agy']);

function unsupported(): never {
  throw fault('UNSUPPORTED', '无法确认 Windows CLI 入口，请指定受支持的原生程序或标准 npm 安装');
}

function absolute(value: string) {
  // 拒绝设备、UNC、数据流和 Win32 会隐式折叠的路径，绝不按进程 cwd 补全。
  if (!/^[a-z]:[\\/]/i.test(value) || value.length > 32766 ||
      value.slice(3).split(/[\\/]/).some(s => !s || /[<>:"|?*\x00-\x1f]|[. ]$/.test(s) ||
        /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$) *(?:\.|$)/i.test(s))) {
    throw fault('INVALID_ARGUMENT', 'Windows CLI 需要明确的本地绝对路径');
  }
  return path.normalize(value[0].toUpperCase() + value.slice(1));
}

async function checkedFile(file: string) {
  const stat = await fs.lstat(file);
  // 逐个核对完整真实路径，连包根、scope、node_modules 目录重定向也不接受。
  if (!stat.isFile() || await fs.realpath(file) !== file) unsupported();
  return stat;
}

async function smallText(file: string) {
  const stat = await checkedFile(file);
  if (!stat.size || stat.size > 64 * 1024) unsupported();
  const handle = await fs.open(file, 'r');
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) unsupported();
    const data = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    if (bytesRead !== stat.size) unsupported();
    return new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

// npm cmd-shim 的转发行之外只允许固定的 Node 选择和参数转发样板。
// 不展开变量，不求值，不用脚本中的字符串拼出候选路径。
const cmdSetup = new Set([
  '@echo off', 'goto start', ':find_dp0', 'set dp0=%~dp0', 'exit /b', ':start', 'setlocal', 'call :find_dp0',
  'if exist "%dp0%\\node.exe" (', 'set "_prog=%dp0%\\node.exe"', ') else (', 'set "_prog=node"',
  'set pathext=%pathext:;.js;=;%', ')', '@if exist "%~dp0\\node.exe" (', '@setlocal', '@set pathext=%pathext:;.js;=;%',
]);
const psSetup = new Set([
  '$basedir=split-path $myinvocation.mycommand.definition -parent', '$exe=""',
  'if ($psversiontable.psversion -lt "6.0" -or $iswindows) {', '$exe=".exe"', '}', '$ret=0',
  'if (test-path "$basedir/node$exe") {', 'if ($myinvocation.expectinginput) {', '} else {',
  '$ret=$lastexitcode', 'exit $ret',
]);
const cmdForward = /^(?:endlocal & goto #_undefined_# 2>nul \|\| title %comspec% & )?@?(?:node(?:\.exe)?|"(?:%_prog%|%~dp0[\\/]?node\.exe|node(?:\.exe)?)") "(%dp0%[\\/]|%~dp0[\\/]?)([^"]+)" %\*$/i;
const psForward = /^(?:\$input \| )?& (?:node(?:\.exe)?|"(?:\$basedir\/)?node(?:\$exe|\.exe)?") "(\$basedir|\$\{basedir\}|\$psscriptroot)[\\/]([^"]+)" \$args$/i;

function verifyShim(text: string, ps: boolean, expected: string) {
  let found = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/[ \t]+/g, ' ');
    if (!line || ps && line.startsWith('#') || (ps ? psSetup : cmdSetup).has(line.toLowerCase())) continue;
    const target = (ps ? psForward : cmdForward).exec(line)?.[2];
    if (target?.replace(/\\/g, '/') !== expected) unsupported();
    found = true;
  }
  if (!found) unsupported();
}

async function packageRoot(spec: NpmEntry, command: string, scriptOnly: boolean) {
  const suffix = path.join('node_modules', spec.name);
  const tail = path.join(suffix, spec.entry);
  if (command.endsWith('\\' + tail)) {
    return { root: command.slice(0, -spec.entry.length - 1), bin: spec.bin };
  }
  if (scriptOnly) unsupported();
  if (command.endsWith('\\' + suffix)) return { root: command, bin: spec.bin };

  const ext = path.extname(command).toLowerCase();
  const bin = path.basename(command).slice(0, -ext.length).toLowerCase();
  if (!['.cmd', '.bat', '.ps1'].includes(ext) || bin !== spec.bin && bin !== spec.alias) unsupported();
  const dir = path.dirname(command);
  const local = path.basename(dir).toLowerCase() === '.bin';
  if (local && path.basename(path.dirname(dir)).toLowerCase() !== 'node_modules') unsupported();
  const expected = (local ? '../' : 'node_modules/') + spec.name + '/' + spec.entry;
  verifyShim(await smallText(command), ext === '.ps1', expected);
  return { root: local ? path.join(path.dirname(dir), spec.name) : path.join(dir, suffix), bin };
}

async function manifest(root: string, name: string) {
  const text = await smallText(path.join(root, 'package.json'));
  const pkg = JSON.parse(text);
  if (pkg?.name !== name) unsupported();
  // JSON.parse 会静默覆盖重名键。只对已通过语法检查的文本核对对象键，包含转义写法。
  const keys: Set<string>[] = [];
  for (const [token, quoted, colon] of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/g)) {
    if (token === '{') keys.push(new Set());
    else if (token === '}') keys.pop();
    else if (colon) {
      const key = quoted.includes('\\') ? JSON.parse(quoted) : quoted.slice(1, -1);
      const current = keys[keys.length - 1];
      if (current.has(key)) unsupported();
      current.add(key);
    }
  }
  return pkg;
}

async function verifyBin(root: string, spec: NpmEntry, bin: string) {
  const { bin: bins } = await manifest(root, spec.name);
  const matches = (target: unknown) => typeof target === 'string' &&
    target.replace(/\\/g, '/').replace(/^\.\//, '') === spec.entry;
  if (typeof bins === 'string') {
    if (!spec.stringBin || !matches(bins)) unsupported();
    return;
  }
  if (!bins || !Object.hasOwn(bins, bin)) unsupported();
  for (const key of Object.keys(bins)) {
    const lower = key.toLowerCase();
    if (lower !== spec.bin && lower !== spec.alias) continue;
    if (key !== lower || !matches(bins[key])) unsupported();
  }
}

function codexTarget(arch: string) {
  const triple = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'aarch64' : unsupported();
  const name = '@openai/codex-win32-' + arch;
  return { name, tail: path.join('vendor', triple + '-pc-windows-msvc', 'bin', 'codex.exe') };
}

async function codexNative(root: string, arch: string) {
  const { name, tail } = codexTarget(arch);
  const modules = path.dirname(path.dirname(root));
  // 沿用内嵌依赖、同层提升、包内 vendor 顺序。只跳过缺失，不跨安装根向上搜。
  for (const dir of [path.join(root, 'node_modules', name), path.join(modules, name), root]) {
    const file = path.join(dir, tail);
    try {
      await checkedFile(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (dir !== root) await manifest(dir, name);
    return file;
  }
}

// 定位结果若已是 npm 里的 EXE，仍需核对平台和包身份，不能仅凭同名文件放行。
async function verifyNative(command: string, spec: NpmEntry | undefined, arch: string) {
  if (/\\node_modules\\/i.test(command)) {
    if (!spec?.codexNative) unsupported();
    const { name, tail } = codexTarget(arch);
    const root = command.slice(0, -tail.length - 1);
    if (command.endsWith('\\' + path.join('node_modules', name, tail))) await manifest(root, name);
    else if (command.endsWith('\\' + path.join('node_modules', spec.name, tail))) await verifyBin(root, spec, spec.bin);
    else unsupported();
  }
  await checkedFile(command);
}

function agyTarget(command: string, text: string) {
  if (!/^(?:@echo off\r?\n)?@?"%~dp0agy\.exe" %\*$/i.test(text.trim())) unsupported();
  return path.join(path.dirname(command), 'agy.exe');
}

/** 同步的 DriverContext.spawn 不执行批处理文件。仅在定位器返回 Agy 垫片时读取。 */
export function agyNativeCommand(input: string) {
  if (!/\.(cmd|bat|ps1)$/i.test(input)) return input;
  const command = absolute(input);
  if (!/^agy\.(cmd|bat)$/i.test(path.basename(command))) unsupported();
  try {
    const stat = lstatSync(command);
    if (!stat.isFile() || stat.size > 1024 || realpathSync(command) !== command) unsupported();
    const native = agyTarget(command, readFileSync(command, 'utf8'));
    if (!lstatSync(native).isFile() || realpathSync(native) !== native) unsupported();
    return native;
  } catch (e) {
    if (e instanceof EngineFault) throw e;
    throw fault('ENGINE_UNAVAILABLE', '无法读取 Agy 入口');
  }
}

/** 仅消费定位器已选中的入口。结果供 DriverContext.cli 使用，不搜索 PATH 或启动进程。 */
export async function prepareWindowsCli(type: string, cli: Cli, options: WindowsCliOptions): Promise<Cli> {
  if (options.placement === 'vm') return cli;
  const command = absolute(cli.command);
  const base = path.basename(command).toLowerCase();
  const spec = packages.get(type);
  const arch = options.arch ?? process.arch;
  try {
    if (type === 'agy' && (base === 'agy.cmd' || base === 'agy.bat')) {
      // 只认转发给同目录原生程序的固定样板，不执行脚本，也不展开其中的路径。
      const native = agyTarget(command, await smallText(command));
      await checkedFile(native);
      return { ...cli, command: native };
    }
    if ((executables.has(type) && base === type + '.exe') || (type === 'kirocli' && base === 'kiro-cli.exe')) {
      await verifyNative(command, spec, arch);
      return { ...cli, command };
    }
    if (!spec) unsupported();
    const prepared = base === 'node.exe';
    let source = command;
    let args = cli.args ?? [];
    if (prepared) {
      if (!args.length || !options.node || command !== absolute(options.node)) unsupported();
      source = absolute(args[0]);
      args = args.slice(1);
      await checkedFile(command);
    }
    const { root, bin } = await packageRoot(spec, source, prepared);
    await verifyBin(root, spec, bin);
    const entry = path.join(root, spec.entry);
    await checkedFile(entry);
    if (spec.codexNative) {
      const exe = await codexNative(root, arch);
      if (exe) return { ...cli, command: exe, args };
    }
    if (!options.node) throw fault('ENGINE_UNAVAILABLE', '宿主尚未选择兼容的 Node.js 运行时');
    const node = absolute(options.node);
    if (path.basename(node).toLowerCase() !== 'node.exe') unsupported();
    if (!prepared) await checkedFile(node);
    return { ...cli, command: node, args: [entry, ...args] };
  } catch (error) {
    if (error instanceof EngineFault) throw error;
    throw fault('ENGINE_UNAVAILABLE', '无法读取 Windows CLI 入口或安装清单');
  }
}
