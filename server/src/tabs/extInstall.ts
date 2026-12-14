// 工具箱「Chrome 扩展」：把随服务端包分发的扩展（包内 chrome-extension/，源码模式 chrome-extension/dist）
// 装到 <COSYEE_HOME>/chrome-extension，供 Chrome「加载已解压的扩展程序」选择；并能在本机文件管理器里打开这个目录。
// 版本靠内容 hash 判断（不依赖 manifest 版本号）：安装时在目标目录写 .cosyee-ext.json 记下 hash。
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { TabsExtStatus } from '@cosyee/shared';

export const EXT_MARKER = '.cosyee-ext.json';

export interface TabsExtLocation {
  /** 随包扩展目录；缺失时 null */
  src: string | null;
  /** 安装目录 */
  dir: string;
}

/** 递归列出目录下的普通文件（相对路径、正斜杠、排序），跳过安装标记 */
function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else if (e.isFile() && r !== EXT_MARKER) out.push(r);
    }
  };
  walk('');
  return out.sort();
}

/** 随包扩展是否可用：目录里要有 manifest.json */
function validSrc(src: string | null): src is string {
  return !!src && fs.existsSync(path.join(src, 'manifest.json'));
}

export function hashDir(root: string): string {
  const h = createHash('sha256');
  for (const rel of listFiles(root)) {
    h.update(rel).update('\0').update(fs.readFileSync(path.join(root, rel))).update('\0');
  }
  return h.digest('hex').slice(0, 12);
}

function readInstalled(dir: string): TabsExtStatus['installed'] {
  try {
    if (!fs.existsSync(path.join(dir, 'manifest.json'))) return null;
    const m = JSON.parse(fs.readFileSync(path.join(dir, EXT_MARKER), 'utf8')) as { hash?: unknown; installedAt?: unknown };
    if (typeof m.hash !== 'string' || typeof m.installedAt !== 'number') return null;
    return { hash: m.hash, installedAt: m.installedAt };
  } catch {
    return null;
  }
}

export function extStatus(loc: TabsExtLocation, local: boolean): TabsExtStatus {
  let bundled: TabsExtStatus['bundled'] = null;
  if (validSrc(loc.src)) {
    let version = '';
    try {
      const v = (JSON.parse(fs.readFileSync(path.join(loc.src, 'manifest.json'), 'utf8')) as { version?: unknown }).version;
      if (typeof v === 'string') version = v;
    } catch { /* manifest 坏了也照样给 hash */ }
    bundled = { hash: hashDir(loc.src), version };
  }
  const installed = readInstalled(loc.dir);
  return { bundled, installed, dir: loc.dir, upToDate: !!bundled && !!installed && bundled.hash === installed.hash, local };
}

/** 把随包扩展装到 dir：先完整复制到临时目录再换入；目录被占用换不了时退回逐个覆盖并删掉多余文件 */
export function installExt(loc: TabsExtLocation): void {
  if (!validSrc(loc.src)) throw new Error('安装包缺失：当前服务端没有带上 Chrome 扩展');
  const src = loc.src;
  const dir = loc.dir;
  const marker = JSON.stringify({ hash: hashDir(src), installedAt: Date.now() });
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const tmp = `${dir}.tmp-${randomBytes(4).toString('hex')}`;
  fs.cpSync(src, tmp, { recursive: true });
  fs.writeFileSync(path.join(tmp, EXT_MARKER), marker);
  const old = `${dir}.old-${randomBytes(4).toString('hex')}`;
  try {
    if (fs.existsSync(dir)) fs.renameSync(dir, old);
    fs.renameSync(tmp, dir);
    fs.rmSync(old, { recursive: true, force: true });
    return;
  } catch {
    // Windows 上目录被资源管理器 / Chrome 打开时重命名会 EPERM / EBUSY：退回原地覆盖
    if (!fs.existsSync(dir) && fs.existsSync(old)) fs.renameSync(old, dir);
  }
  try {
    fs.mkdirSync(dir, { recursive: true });
    const keep = new Set(listFiles(tmp));
    for (const rel of listFiles(dir)) {
      if (!keep.has(rel)) fs.rmSync(path.join(dir, rel), { force: true });
    }
    fs.cpSync(tmp, dir, { recursive: true, force: true });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** 在本机文件管理器里打开目录（fire-and-forget；explorer.exe 成功时退出码也可能是 1，不看退出码） */
export function openFolder(dir: string, platform: NodeJS.Platform = process.platform): void {
  const cmd = platform === 'win32' ? 'explorer.exe' : platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(cmd, [dir], { detached: true, stdio: 'ignore', windowsHide: false });
  child.on('error', () => { /* 没有桌面会话或命令不存在：界面同时显示路径，忽略 */ });
  child.unref();
}
