// AVD 的增删查与副本：直接读写 <name>.ini + <name>.avd/config.ini，不调用 avdmanager（要 Java）。
// 克隆 / 备份 / 恢复照搬 ~/bin/avd-tool：排除锁文件与快照，备份附 sha256，改写 path / path.rel / avd.id / avd.name。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ANDROID_AVD_NAME_RE, type AndroidBackup, type AndroidPreset } from '@cosyee/shared';
import { runProcess } from '../video/proc.js';
import { tarBin, type Runner } from './download.js';
import { DEVICE_TABLE, presetsFrom } from './devices.js';

/** 新建设备的机型预设：来自真机机型表（devices.json），末尾补一台小屏手机 */
export const PRESETS: AndroidPreset[] = [
  ...presetsFrom(DEVICE_TABLE),
  { id: 'small_phone', name: '小屏手机（5.4 英寸）', device: 'small_phone', width: 720, height: 1280, density: 320, kind: 'phone', screen: '主屏', inches: 5.4 },
];

export interface IniEntry {
  key: string;
  value: string;
}

export function parseIni(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i <= 0 || line.trimStart().startsWith('#')) continue;
    out.set(line.slice(0, i).trim(), line.slice(i + 1).trim());
  }
  return out;
}

/** 改写或追加若干键，其余行原样保留；值为 null 时删掉该键 */
export function setIniKeys(text: string, kv: Record<string, string | null>): string {
  const left = new Map(Object.entries(kv));
  const lines = text.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const out: string[] = [];
  for (const line of lines) {
    const i = line.indexOf('=');
    const key = i > 0 ? line.slice(0, i).trim() : '';
    if (key && left.has(key)) {
      const v = left.get(key)!;
      left.delete(key);
      if (v !== null) out.push(`${key}=${v}`);
      continue;
    }
    out.push(line);
  }
  for (const [k, v] of left) if (v !== null) out.push(`${k}=${v}`);
  return `${out.join('\n')}\n`;
}

export function assertAvdName(name: string): string {
  if (!ANDROID_AVD_NAME_RE.test(name) || name === '.' || name === '..') throw new Error('设备名只能用字母、数字、点、下划线、短横线，最多 64 个字符');
  return name;
}

export interface AvdRecord {
  name: string;
  dir: string;
  config: Map<string, string>;
}

export function avdDir(home: string, name: string): string {
  return path.join(home, `${name}.avd`);
}

/** 读 <name>.ini 里的 path（缺省按 <home>/<name>.avd） */
function resolveAvdDir(home: string, name: string): string {
  try {
    const ini = parseIni(fs.readFileSync(path.join(home, `${name}.ini`), 'utf8'));
    const p = ini.get('path');
    if (p && fs.existsSync(p)) return p;
  } catch { /* 用默认 */ }
  return avdDir(home, name);
}

export function listAvds(home: string): AvdRecord[] {
  let files: string[];
  try {
    files = fs.readdirSync(home);
  } catch {
    return [];
  }
  const out: AvdRecord[] = [];
  for (const f of files) {
    if (!f.endsWith('.ini')) continue;
    const name = f.slice(0, -4);
    if (!ANDROID_AVD_NAME_RE.test(name)) continue;
    const dir = resolveAvdDir(home, name);
    let config: Map<string, string>;
    try {
      config = parseIni(fs.readFileSync(path.join(dir, 'config.ini'), 'utf8'));
    } catch {
      continue;
    }
    out.push({ name, dir, config });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function getAvd(home: string, name: string): AvdRecord | null {
  return listAvds(home).find((a) => a.name === name) ?? null;
}

export function apiOf(config: Map<string, string>): number | null {
  const m = /android-(\d+(?:\.\d+)?)/.exec(config.get('target') ?? config.get('image.sysdir.1') ?? '');
  return m ? Number(m[1]) : null;
}

export function exists(home: string, name: string): boolean {
  return fs.existsSync(path.join(home, `${name}.ini`)) || fs.existsSync(avdDir(home, name));
}

function writeTopIni(home: string, name: string, target: string): void {
  const dir = avdDir(home, name);
  fs.writeFileSync(
    path.join(home, `${name}.ini`),
    `avd.ini.encoding=UTF-8\npath=${dir}\npath.rel=avd/${name}.avd\ntarget=${target}\n`,
  );
}

export interface CreateOpts {
  name: string;
  preset: AndroidPreset;
  /** sdk 相对的系统镜像目录（system-images/android-37.0/google_apis_playstore/arm64-v8a/） */
  sysdir: string;
}

export function configFor(o: CreateOpts): string {
  const m = /system-images\/(android-[^/]+)\/([^/]+)\/([^/]+)\//.exec(o.sysdir);
  if (!m) throw new Error('系统镜像路径不合法');
  const [, target, tag, abi] = m;
  const arm = abi!.startsWith('arm64');
  const lines: Record<string, string> = {
    'avd.ini.encoding': 'UTF-8',
    'avd.id': o.name,
    'avd.name': o.name,
    'PlayStore.enabled': tag === 'google_apis_playstore' ? 'yes' : 'no',
    'abi.type': abi!,
    'hw.cpu.arch': arm ? 'arm64' : 'x86_64',
    'hw.cpu.ncore': '4',
    'hw.ramSize': '4096',
    'vm.heapSize': '512',
    'disk.dataPartition.size': '16G',
    'sdcard.size': '2048M',
    'hw.sdCard': 'yes',
    'hw.device.manufacturer': 'Google',
    'hw.device.name': o.preset.device,
    'hw.lcd.width': String(o.preset.width),
    'hw.lcd.height': String(o.preset.height),
    'hw.lcd.density': String(o.preset.density),
    'hw.gpu.enabled': 'yes',
    'hw.gpu.mode': 'host',
    'hw.keyboard': 'yes',
    'hw.gsmModem': 'yes',
    'fastboot.forceColdBoot': 'yes',
    showDeviceFrame: 'no',
    'image.sysdir.1': o.sysdir,
    'tag.id': tag!,
    'tag.display': tag === 'google_apis_playstore' ? 'Google Play' : tag!,
    target: target!,
  };
  return `${Object.entries(lines).map(([k, v]) => `${k}=${v}`).join('\n')}\n`;
}

export function createAvd(home: string, o: CreateOpts): void {
  assertAvdName(o.name);
  if (exists(home, o.name)) throw new Error(`已有名为 ${o.name} 的设备`);
  const dir = avdDir(home, o.name);
  fs.mkdirSync(dir, { recursive: true });
  const config = configFor(o);
  fs.writeFileSync(path.join(dir, 'config.ini'), config);
  writeTopIni(home, o.name, parseIni(config).get('target')!);
}

/** 克隆 / 恢复时不带的文件：锁文件、快照、上次运行生成的硬件配置（里面写着旧目录的绝对路径） */
export function copyExcluded(rel: string): boolean {
  const base = rel.split(/[\\/]/).pop() ?? rel;
  if (/\.(lock|lck)$/i.test(base)) return true;
  const top = rel.split(/[\\/]/)[0];
  return top === 'snapshots' || top === 'hardware-qemu.ini' || top === 'tmpAdbCmds';
}

/** 新目录的 ini 与 config 改写成新名字 */
export function retarget(home: string, name: string, dir: string): void {
  const cfgPath = path.join(dir, 'config.ini');
  const cfg = fs.readFileSync(cfgPath, 'utf8');
  fs.writeFileSync(cfgPath, setIniKeys(cfg, { 'avd.id': name, 'avd.name': name }));
  writeTopIni(home, name, parseIni(cfg).get('target') ?? '');
}

export async function cloneAvd(home: string, src: string, dst: string): Promise<void> {
  assertAvdName(dst);
  const rec = getAvd(home, src);
  if (!rec) throw new Error(`没有名为 ${src} 的设备`);
  if (exists(home, dst)) throw new Error(`已有名为 ${dst} 的设备`);
  const target = avdDir(home, dst);
  const staging = path.join(home, `.cz-clone-${dst}`);
  fs.rmSync(staging, { recursive: true, force: true });
  try {
    // APFS 上 COPYFILE_FICLONE 是写时复制，16G 的数据盘几乎瞬间完成；不支持时回落成普通复制
    await fs.promises.cp(rec.dir, staging, {
      recursive: true,
      mode: fs.constants.COPYFILE_FICLONE,
      filter: (s) => !copyExcluded(path.relative(rec.dir, s)),
    });
    fs.renameSync(staging, target);
  } catch (e) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw e;
  }
  retarget(home, dst, target);
}

export function removeAvd(home: string, name: string): void {
  assertAvdName(name);
  const rec = getAvd(home, name);
  const dir = rec?.dir ?? avdDir(home, name);
  if (!rec && !fs.existsSync(dir)) throw new Error(`没有名为 ${name} 的设备`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(path.join(home, `${name}.ini`), { force: true });
}

const BACKUP_RE = /^(.+)-(\d{8})-(\d{6})\.tar\.gz$/;

export function listBackups(dir: string): AndroidBackup[] {
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: AndroidBackup[] = [];
  for (const f of files) {
    const m = BACKUP_RE.exec(f);
    if (!m) continue;
    const [, avd, d, t] = m;
    const at = new Date(
      Number(d!.slice(0, 4)), Number(d!.slice(4, 6)) - 1, Number(d!.slice(6, 8)),
      Number(t!.slice(0, 2)), Number(t!.slice(2, 4)), Number(t!.slice(4, 6)),
    ).getTime();
    let bytes = 0;
    try {
      bytes = fs.statSync(path.join(dir, f)).size;
    } catch {
      continue;
    }
    out.push({ file: f, avd: avd!, at, bytes });
  }
  return out.sort((a, b) => b.at - a.at);
}

const pad = (n: number) => String(n).padStart(2, '0');
export function backupName(name: string, now: Date): string {
  return `${name}-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.tar.gz`;
}

export async function sha256File(file: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export interface TarCtx {
  runner?: Runner;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export async function backupAvd(home: string, name: string, backupDir: string, ctx: TarCtx = {}, now = new Date()): Promise<AndroidBackup> {
  const rec = getAvd(home, name);
  if (!rec) throw new Error(`没有名为 ${name} 的设备`);
  if (path.dirname(rec.dir) !== path.resolve(home)) throw new Error('这台设备的目录不在 AVD 目录下，不支持备份');
  fs.mkdirSync(backupDir, { recursive: true });
  const file = backupName(name, now);
  const out = path.join(backupDir, file);
  const part = `${out}.part`;
  fs.rmSync(part, { force: true });
  const env = ctx.env ?? process.env;
  const r = await (ctx.runner ?? runProcess)(
    tarBin(env, ctx.platform ?? process.platform),
    [
      '-czf', part, '-C', home,
      '--exclude=*.lock', '--exclude=*.lck', `--exclude=${name}.avd/snapshots`, `--exclude=${name}.avd/hardware-qemu.ini`,
      `${name}.avd`, `${name}.ini`,
    ],
    { timeoutMs: 2 * 60 * 60_000 },
  );
  if (r.code !== 0) {
    fs.rmSync(part, { force: true });
    throw new Error(`打包失败：${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  }
  fs.renameSync(part, out);
  const sha = await sha256File(out);
  fs.writeFileSync(`${out}.sha256`, `${sha}  ${file}\n`);
  return { file, avd: name, at: now.getTime(), bytes: fs.statSync(out).size };
}

/** 从备份恢复成名为 target 的设备（target 不能已存在）；有 .sha256 就先校验 */
export async function restoreAvd(home: string, backupDir: string, file: string, target: string, ctx: TarCtx = {}): Promise<void> {
  assertAvdName(target);
  const m = BACKUP_RE.exec(file);
  if (!m || file !== path.basename(file)) throw new Error('备份文件名不合法');
  // 改名会迁移备份文件名，压缩包内保留备份时的目录名。
  const archive = path.join(backupDir, file);
  if (!fs.existsSync(archive)) throw new Error('备份文件不存在');
  if (exists(home, target)) throw new Error(`已有名为 ${target} 的设备，先删除或换个名字`);
  const shaFile = `${archive}.sha256`;
  if (fs.existsSync(shaFile)) {
    const want = fs.readFileSync(shaFile, 'utf8').trim().split(/\s+/)[0]?.toLowerCase();
    if (want && want !== (await sha256File(archive))) throw new Error('备份文件校验失败（sha256 不一致）');
  }
  const staging = path.join(home, `.cz-restore-${target}`);
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  try {
    const env = ctx.env ?? process.env;
    const r = await (ctx.runner ?? runProcess)(tarBin(env, ctx.platform ?? process.platform), ['-xzf', archive, '-C', staging], {
      timeoutMs: 2 * 60 * 60_000,
    });
    if (r.code !== 0) throw new Error(`解包失败：${(r.stderr || r.stdout).trim().slice(0, 300)}`);
    const dirs = fs.readdirSync(staging, { withFileTypes: true }).filter(d => d.isDirectory() && d.name.endsWith('.avd'));
    if (dirs.length !== 1) throw new Error('备份里没有唯一的设备目录');
    const dir = path.join(staging, dirs[0]!.name);
    if (!fs.existsSync(path.join(dir, 'config.ini'))) throw new Error('备份里没有设备目录');
    fs.renameSync(dir, avdDir(home, target));
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  retarget(home, target, avdDir(home, target));
}
