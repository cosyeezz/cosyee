// 构建 Windows 安全管道组件 secure-pipe.node（x64），开发机与发版流水线共用。
// 需要带 C++ 工具的 Visual Studio 或 Build Tools；Node SDK 用 npm 自带的 node-gyp 下载并校验。
// 用法：node server/scripts/build-acp-pipe.mjs
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32') throw new Error('只能在 Windows 上构建 secure-pipe.node');

const scripts = path.dirname(fileURLToPath(import.meta.url));
const output = path.resolve(scripts, '../src/engine/adapters/acp/secure-pipe.node');
const nodeGyp = path.join(path.dirname(process.execPath), 'node_modules/npm/node_modules/node-gyp/bin/node-gyp.js');
const vswhere = path.join(process.env['ProgramFiles(x86)'] ?? '', 'Microsoft Visual Studio/Installer/vswhere.exe');

const visualStudio = execFileSync(vswhere, [
  '-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
  '-property', 'installationPath', '-utf8',
], { encoding: 'utf8' }).trim();
if (!visualStudio) throw new Error('没有找到带 C++ x64 工具的 Visual Studio');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-pipe-'));
try {
  execFileSync(process.execPath, [nodeGyp, 'install', '--devdir=' + work, '--target=' + process.versions.node], { stdio: 'inherit' });
  const sdk = path.join(work, process.versions.node);
  const vcvars = path.join(visualStudio, 'VC/Auxiliary/Build/vcvars64.bat');
  // cl 的中间文件写在当前目录，放进临时目录一起清掉
  execFileSync('cmd.exe', ['/d', '/s', '/c', `"call "${vcvars}" && call "${path.join(scripts, 'build-acp-pipe.cmd')}" "${sdk}""`],
    { cwd: work, stdio: 'inherit', windowsVerbatimArguments: true });
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
createRequire(import.meta.url)(output);
console.log('已构建并能加载：' + output);
