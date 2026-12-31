// 实机 WSL2 测试共用环境门控、缓存资产与测试发行版清理。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { assets } from './assets.ts';

export const TEST_DISTRO_RE = /^cosyee-engine-test-[a-z0-9-]{1,48}$/;

export interface WslTestTarget {
  name: string;
  disk: string;
  root: string;
}

/** 只有显式设置 COSYEE_ENGINE_WSL=1、COSYEE_ENGINE_VM_DIR 与合法 COSYEE_ENGINE_WSL_DISTRO 才开启。 */
export function wslTestTarget(): WslTestTarget | null {
  if (process.platform !== 'win32' || process.env.COSYEE_ENGINE_WSL !== '1') return null;
  const root = process.env.COSYEE_ENGINE_VM_DIR ?? '';
  const name = process.env.COSYEE_ENGINE_WSL_DISTRO ?? '';
  if (!root || !TEST_DISTRO_RE.test(name)) return null;
  return { name, disk: path.join(root, name), root: path.resolve(root) };
}

export const wslExe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wsl.exe');
const powershellExe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

export function registeredBasePath(name: string): string {
  const quote = (value: string) => value.replaceAll("'", "''");
  if (!TEST_DISTRO_RE.test(name)) throw new Error('只能查询测试发行版');
  const query = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new(); $root='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss'; if (!(Test-Path $root)) {exit 0}; Get-ChildItem $root | Get-ItemProperty | Where-Object DistributionName -eq '${quote(name)}' | ForEach-Object { if ($_.Version -ne 2 -or !$_.BasePath) {exit 2}; $_.BasePath }`;
  return execFileSync(powershellExe, ['-NoProfile', '-NonInteractive', '-Command', query], {
    encoding: 'utf8', windowsHide: true,
  }).trim();
}

export function runningDistros(): string {
  return execFileSync(wslExe, ['--list', '--running', '--quiet'], {
    encoding: 'utf16le', windowsHide: true,
  }).replaceAll('\0', '');
}

/** 可选缓存目录（COSYEE_ENGINE_VM_ASSET_CACHE/<sha256>/asset）；未设置时返回 false，由真实 ensure 下载。 */
export function copyCachedAssets(disk: string): boolean {
  const cache = process.env.COSYEE_ENGINE_VM_ASSET_CACHE;
  if (!cache) return false;
  for (const spec of [assets.rootfs, assets.node, assets.mihomo]) {
    const src = path.join(cache, spec.sha256, 'asset');
    const st = fs.statSync(src);
    if (!st.isFile() || st.size !== spec.size) throw new Error(`缓存资产不完整: ${spec.label}`);
    const dir = path.join(disk, spec.sha256);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(src, path.join(dir, 'asset'));
  }
  return true;
}

/** 核对注册表 BasePath 与 engine-owner 后注销测试发行版，并清理其测试磁盘。 */
export function cleanupTestVm(target: WslTestTarget): void {
  const absDisk = path.resolve(target.disk);
  if (!TEST_DISTRO_RE.test(target.name) || path.basename(absDisk) !== target.name
      || path.dirname(absDisk).toLowerCase() !== path.resolve(target.root).toLowerCase()) {
    throw new Error('拒绝清理非测试发行版路径');
  }
  const registered = registeredBasePath(target.name).replace(/^\\\\\?\\/, '');
  if (!registered && !fs.existsSync(absDisk)) return;
  if (!fs.lstatSync(absDisk).isDirectory() || fs.realpathSync(absDisk).toLowerCase() !== absDisk.toLowerCase()) {
    throw new Error('测试磁盘不是独立目录');
  }
  const marker = path.join(absDisk, 'engine-owner');
  if (!fs.lstatSync(marker).isFile() || fs.readFileSync(marker, 'utf8') !== target.name) throw new Error('测试磁盘归属不匹配');
  if (!registered && fs.existsSync(path.join(absDisk, 'ext4.vhdx'))) throw new Error('拒绝清理未登记磁盘');
  if (registered) {
    if (path.resolve(registered).toLowerCase() !== absDisk.toLowerCase()) {
      throw new Error('注册表 BasePath 与测试磁盘不一致');
    }
    execFileSync(wslExe, ['--terminate', target.name], { windowsHide: true });
    execFileSync(wslExe, ['--unregister', target.name], { windowsHide: true });
    if (registeredBasePath(target.name)) throw new Error('测试发行版注销失败');
  }
  if (fs.existsSync(absDisk)) fs.rmSync(absDisk, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  if (fs.existsSync(absDisk)) throw new Error('测试磁盘清理失败');
}
