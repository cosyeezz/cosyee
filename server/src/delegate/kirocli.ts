// 定位 Kiro CLI（kiro-cli，官方安装包放的原生可执行文件）。
// 优先级：COSYEE_KIROCLI > PATH > 默认安装位置。
// - Windows：官方安装包装到 %LOCALAPPDATA%\Kiro-Cli\kiro-cli.exe（3.7.1 实测）；
// - macOS / Linux：~/.local/bin/kiro-cli（官方脚本默认），以及 Kiro CLI.app 里的可执行文件。
// 版本：`kiro-cli --version` 输出 "kiro-cli 3.7.1"。
import { proxyPending, waitProxyReady, assertProxyReady } from '../proxy/runtime.js';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { cachedBinLookup, isFile } from '../claude/bin.js';

export type KiroCliInstallKind = 'standalone' | 'custom';

export interface KiroCliInfo {
  execPath: string;
  installKind: KiroCliInstallKind;
}

export interface KiroCliResolveOptions {
  platform?: NodeJS.Platform;
  homedir?: string;
}

function searchDirs(dirs: string[], platform: NodeJS.Platform): string | null {
  const names = platform === 'win32' ? ['kiro-cli.exe'] : ['kiro-cli'];
  for (const d of dirs) {
    for (const n of names) {
      const p = path.join(d, n);
      if (isFile(p)) return p;
    }
  }
  return null;
}

/** 官方安装包的默认位置（PATH 里没有时再找） */
export function kiroCliDefaultDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): string[] {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [path.join(local, 'Kiro-Cli'), path.join(local, 'Programs', 'Kiro-Cli')];
  }
  if (platform === 'darwin') {
    return [path.join(home, '.local', 'bin'), '/Applications/Kiro CLI.app/Contents/MacOS', '/opt/homebrew/bin', '/usr/local/bin'];
  }
  return [path.join(home, '.local', 'bin'), '/usr/local/bin', '/usr/bin'];
}

/**
 * 找 Kiro CLI。找不到返回 null。
 * COSYEE_KIROCLI 指向的文件不存在也返回 null（显式配置错了不静默回退）。
 */
export function resolveKiroCliInfo(env: NodeJS.ProcessEnv = process.env, o: KiroCliResolveOptions = {}): KiroCliInfo | null {
  const platform = o.platform ?? process.platform;
  const home = o.homedir ?? os.homedir();
  const override = env.COSYEE_KIROCLI?.trim();
  if (override) return isFile(override) ? { execPath: override, installKind: 'custom' } : null;
  const key = `${platform}\0${home}\0${env.LOCALAPPDATA ?? ''}\0${env.PATH ?? env.Path ?? ''}`;
  return cachedBinLookup('kirocli', key, (i) => i.execPath, () => {
    const pathDirs = (env.PATH ?? env.Path ?? '')
      .split(path.delimiter)
      .map((d) => (platform === 'win32' ? d.trim().replace(/^"|"$/g, '') : d.trim()))
      .filter(Boolean);
    const hit = searchDirs(pathDirs, platform) ?? searchDirs(kiroCliDefaultDirs(env, platform, home), platform);
    return hit ? { execPath: hit, installKind: 'standalone' } : null;
  });
}

/** 只要启动路径（AcpFlavor.resolveBin 用） */
export function resolveKiroCli(env: NodeJS.ProcessEnv = process.env): string | null {
  return resolveKiroCliInfo(env)?.execPath ?? null;
}

/** `kiro-cli --version` 的输出（"kiro-cli 3.7.1"）里取版本号 */
export function parseKiroCliVersion(out: string): string | null {
  const m = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(out);
  return m ? m[1]! : null;
}

/** 同步读版本；失败 / 超时返回 null */
export async function probeKiroCliVersion(execPath: string, env: NodeJS.ProcessEnv = process.env, timeoutMs = 8000): Promise<string | null> {
  if (proxyPending()) await waitProxyReady();
  try {
    assertProxyReady();
    const r = spawnSync(execPath, ['--version'], { env, encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
    if (r.error || r.status !== 0) return null;
    return parseKiroCliVersion(String(r.stdout ?? ''));
  } catch {
    return null;
  }
}
