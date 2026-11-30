// gh（GitHub CLI）程序位置：组件管理、2FA 同步与桌面客户端（Rust）共用的约定。
// 解析顺序：COSYEE_GH（你指定的程序）→ 托管安装 <cosyee 目录>/gh/bin/gh[.exe] → PATH 里的 gh（系统安装）。
// 只有托管安装能由本程序更新，另外两种都算 custom。这个模块只依赖 paths.ts，方便各处引用。
import fs from 'node:fs';
import path from 'node:path';
import { cosyeeHome } from '../paths.js';

export type GhSource = 'env' | 'managed' | 'path';

export interface GhLocation {
  path: string;
  source: GhSource;
  /** 不归本程序管理（COSYEE_GH 指定或系统安装），不安装也不更新 */
  custom: boolean;
}

export interface ResolveGhOptions {
  /** 默认 process.env */
  env?: NodeJS.ProcessEnv;
  /** 托管安装目录，默认 <cosyee 目录>/gh */
  rootDir?: string;
  platform?: NodeJS.Platform;
}

export function ghExeName(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'gh.exe' : 'gh';
}

export function ghRootDir(): string {
  return path.join(cosyeeHome(), 'gh');
}

export function managedGhPath(rootDir: string, platform: NodeJS.Platform): string {
  return path.join(rootDir, 'bin', ghExeName(platform));
}

export function isRegularFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isRunnable(p: string, platform: NodeJS.Platform): boolean {
  if (!isRegularFile(p)) return false;
  if (platform === 'win32') return true;
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 在 PATH 里找 gh；忽略相对目录（避免把当前目录里的同名文件当成系统程序） */
function findOnPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  const exe = ghExeName(platform);
  for (const raw of (env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    const dir = platform === 'win32' ? raw.trim().replace(/^"|"$/g, '') : raw;
    if (!dir || !path.isAbsolute(dir)) continue;
    const p = path.join(dir, exe);
    if (isRunnable(p, platform)) return p;
  }
  return null;
}

/**
 * 按约定顺序解析 gh；哪里都没有返回 null。
 * 设了 COSYEE_GH 就只认它（即使文件不存在，也不回退到别处），调用方自己确认能否运行。
 */
export function resolveGh(opts: ResolveGhOptions = {}): GhLocation | null {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const custom = env.COSYEE_GH?.trim();
  if (custom) return { path: custom, source: 'env', custom: true };
  const managed = managedGhPath(opts.rootDir ?? ghRootDir(), platform);
  if (isRegularFile(managed)) return { path: managed, source: 'managed', custom: false };
  const system = findOnPath(env, platform);
  return system ? { path: system, source: 'path', custom: true } : null;
}
