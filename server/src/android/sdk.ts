// 安卓 SDK 定位：与 Android Studio 共用标准目录，已有的手工安装直接识别。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface SdkEnv {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  home: string;
}

export function defaultSdkEnv(): SdkEnv {
  return { platform: process.platform, env: process.env, home: os.homedir() };
}

/** SDK 根目录：ANDROID_HOME → ANDROID_SDK_ROOT → 平台默认位置（不要求已存在） */
export function sdkRoot(e: SdkEnv): string {
  const fromEnv = e.env.ANDROID_HOME?.trim() || e.env.ANDROID_SDK_ROOT?.trim();
  if (fromEnv) return fromEnv;
  if (e.platform === 'win32') {
    const local = e.env.LOCALAPPDATA?.trim() || path.join(e.home, 'AppData', 'Local');
    return path.win32.join(local, 'Android', 'Sdk');
  }
  if (e.platform === 'darwin') return path.join(e.home, 'Library', 'Android', 'sdk');
  return path.join(e.home, 'Android', 'Sdk');
}

/** AVD 目录：ANDROID_AVD_HOME → ANDROID_USER_HOME/avd → ~/.android/avd */
export function avdHome(e: SdkEnv): string {
  const direct = e.env.ANDROID_AVD_HOME?.trim();
  if (direct) return direct;
  const user = e.env.ANDROID_USER_HOME?.trim();
  if (user) return path.join(user, 'avd');
  return path.join(e.home, '.android', 'avd');
}

export function exeName(name: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? `${name}.exe` : name;
}

export function adbPath(root: string, platform: NodeJS.Platform): string {
  return path.join(root, 'platform-tools', exeName('adb', platform));
}

export function emulatorPath(root: string, platform: NodeJS.Platform): string {
  return path.join(root, 'emulator', exeName('emulator', platform));
}

/** SDK 包路径（`a;b;c`）对应的安装目录 */
export function packageDir(root: string, pkgPath: string): string {
  return path.join(root, ...pkgPath.split(';'));
}

/** 读 package.xml 的 revision（major.minor.micro，缺的段省略）；没有或读不出返回 null */
export function readPackageRevision(dir: string): string | null {
  let xml: string;
  try {
    xml = fs.readFileSync(path.join(dir, 'package.xml'), 'utf8');
  } catch {
    return null;
  }
  return revisionFromXml(xml);
}

export function revisionFromXml(xml: string): string | null {
  const m = /<revision>([\s\S]*?)<\/revision>/.exec(xml);
  if (!m) return null;
  const part = (tag: string) => new RegExp(`<${tag}>\\s*(\\d+)\\s*</${tag}>`).exec(m[1]!)?.[1];
  const major = part('major');
  if (major === undefined) return null;
  return [major, part('minor'), part('micro')].filter((x) => x !== undefined).join('.');
}

/** 版本比较：按点分数字逐段比，缺的段当 0 */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split('.').map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** 在 PATH 里找可执行文件（按当前系统的分隔符拆：Windows 盘符里的冒号不能当分隔符） */
export function findOnPath(name: string, e: SdkEnv): string | null {
  const raw = e.env.PATH ?? e.env.Path ?? '';
  const sep = e.platform === 'win32' || process.platform === 'win32' ? ';' : ':';
  const file = exeName(name, e.platform);
  const extra = e.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : [];
  for (const dir of [...raw.split(sep), ...extra]) {
    if (!dir) continue;
    const p = path.join(dir, file);
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch { /* 下一个 */ }
  }
  return null;
}

/** 已装的 google_apis_playstore 系统镜像（sdk 相对路径，带结尾斜杠，与 config.ini image.sysdir.1 同格式） */
export function installedSystemImages(root: string): string[] {
  const out: string[] = [];
  const base = path.join(root, 'system-images');
  let apis: string[];
  try {
    apis = fs.readdirSync(base);
  } catch {
    return out;
  }
  for (const api of apis) {
    let abis: string[];
    try {
      abis = fs.readdirSync(path.join(base, api, 'google_apis_playstore'));
    } catch {
      continue;
    }
    for (const abi of abis) {
      if (fs.existsSync(path.join(base, api, 'google_apis_playstore', abi, 'system.img'))) {
        out.push(`system-images/${api}/google_apis_playstore/${abi}/`);
      }
    }
  }
  return out.sort(compareSysImage).reverse();
}

function compareSysImage(a: string, b: string): number {
  const va = /android-([\d.]+)/.exec(a)?.[1] ?? '0';
  const vb = /android-([\d.]+)/.exec(b)?.[1] ?? '0';
  return compareVersions(va, vb);
}

/** 本机应使用的镜像 ABI */
export function hostAbi(platform: NodeJS.Platform, arch: string): string {
  if (platform === 'darwin' && arch === 'arm64') return 'arm64-v8a';
  if (arch === 'arm64') return 'arm64-v8a';
  return 'x86_64';
}
