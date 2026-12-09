// 运行中的模拟器：经 adb 查状态、关机、发短信、截图、装 APK、打开系统页面；启动走 detached 的 emulator 进程。
// 所有命令都不经过 shell。

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { ANDROID_SERIAL_RE } from '@cosyee/shared';
import { runProcess } from '../video/proc.js';
import type { Runner } from './download.js';

export interface AdbCtx {
  adb: string;
  runner?: Runner;
  env?: NodeJS.ProcessEnv;
}

async function adbRun(ctx: AdbCtx, args: string[], timeoutMs = 15_000) {
  const r = await (ctx.runner ?? runProcess)(ctx.adb, args, { timeoutMs, env: ctx.env });
  if (r.timedOut) throw new Error(`adb ${args.filter((a) => a !== '-s').slice(1, 3).join(' ')} 超时`);
  return r;
}

export function assertSerial(serial: string): string {
  if (!ANDROID_SERIAL_RE.test(serial)) throw new Error('设备序列号不合法');
  return serial;
}

/** `adb devices` 的输出里取模拟器序列号与状态 */
export function parseDevices(out: string): { serial: string; state: string }[] {
  const list: { serial: string; state: string }[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^(emulator-\d+)\s+(\S+)/.exec(line.trim());
    if (m) list.push({ serial: m[1]!, state: m[2]! });
  }
  return list;
}

/** 正在运行的模拟器：AVD 名 → 序列号与 adb 状态（adb emu avd name 第一行就是名字） */
export async function runningAvdStates(ctx: AdbCtx): Promise<Map<string, { serial: string; state: string }>> {
  const out = new Map<string, { serial: string; state: string }>();
  const r = await adbRun(ctx, ['devices']);
  if (r.code !== 0) return out;
  await Promise.all(
    parseDevices(r.stdout).map(async (d) => {
      try {
        const n = await adbRun(ctx, ['-s', d.serial, 'emu', 'avd', 'name'], 5000);
        const name = n.stdout.split(/\r?\n/)[0]?.trim();
        if (n.code === 0 && name && name !== 'KO') out.set(name, { serial: d.serial, state: d.state });
      } catch { /* 刚启动或正在关机 */ }
    }),
  );
  return out;
}

/** 正在运行的模拟器：AVD 名 → 序列号 */
export async function runningAvds(ctx: AdbCtx): Promise<Map<string, string>> {
  const states = await runningAvdStates(ctx);
  const out = new Map<string, string>();
  for (const [name, info] of states) out.set(name, info.serial);
  return out;
}

export async function adbVersion(ctx: AdbCtx): Promise<string | null> {
  try {
    const r = await adbRun(ctx, ['version'], 5000);
    return /Version\s+([\d.]+)/.exec(r.stdout)?.[1] ?? null;
  } catch {
    return null;
  }
}

export interface StartOpts {
  emulator: string;
  sdkRoot: string;
  name: string;
  cold?: boolean;
  wipe?: boolean;
  /** 远程发起时不弹服务器桌面窗口（加 -no-window） */
  headless?: boolean;
  proxy?: string | null;
  sysdir?: string | null;
  /** 输出写到这个文件（排查启动失败用） */
  logFile?: string;
  env?: NodeJS.ProcessEnv;
}

export function emulatorArgs(o: Omit<StartOpts, 'emulator' | 'sdkRoot' | 'logFile' | 'env'>): string[] {
  const args = ['-avd', o.name];
  if (o.sysdir) args.push('-sysdir', o.sysdir);
  if (o.headless) args.push('-no-window');
  if (o.cold || o.wipe) args.push('-no-snapshot-load');
  if (o.wipe) args.push('-wipe-data');
  if (o.proxy) args.push('-http-proxy', o.proxy);
  return args;
}

/** 起模拟器窗口（脱离服务端进程，服务端重启不影响）；返回 pid */
export function startEmulator(o: StartOpts, spawnFn: typeof spawn = spawn): number | null {
  let out: number | 'ignore' = 'ignore';
  if (o.logFile) {
    try {
      out = fs.openSync(o.logFile, 'w');
    } catch { /* 不记日志 */ }
  }
  const child = spawnFn(o.emulator, emulatorArgs(o), {
    detached: true,
    stdio: ['ignore', out, out],
    windowsHide: Boolean(o.headless),
    shell: false,
    env: { ...(o.env ?? process.env), ANDROID_HOME: o.sdkRoot, ANDROID_SDK_ROOT: o.sdkRoot },
  });
  child.on('error', () => {});
  child.unref();
  if (typeof out === 'number') fs.closeSync(out);
  return child.pid ?? null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 等 serial 从 adb devices 里消失 */
async function waitGone(ctx: AdbCtx, serial: string, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = await adbRun(ctx, ['devices']).catch(() => null);
    if (r && !parseDevices(r.stdout).some((d) => d.serial === serial)) return true;
    await sleep(1000);
  }
  return false;
}

/** 安全关机：先让系统正常关机（reboot -p），超时再 emu kill */
export async function stopDevice(ctx: AdbCtx, serial: string, timeoutMs = 120_000): Promise<'shutdown' | 'killed'> {
  assertSerial(serial);
  await adbRun(ctx, ['-s', serial, 'shell', 'reboot', '-p']).catch(() => null);
  if (await waitGone(ctx, serial, timeoutMs)) {
    // 系统关机后 qemu 还要一两秒写盘退出
    await sleep(3000);
    return 'shutdown';
  }
  await adbRun(ctx, ['-s', serial, 'emu', 'kill']).catch(() => null);
  await waitGone(ctx, serial, 20_000);
  return 'killed';
}

export async function isBooted(ctx: AdbCtx, serial: string): Promise<boolean> {
  const r = await adbRun(ctx, ['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], 3000).catch(() => null);
  return r?.code === 0 && r.stdout.trim() === '1';
}

export async function waitBooted(ctx: AdbCtx, serial: string, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const r = await adbRun(ctx, ['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], 5000).catch(() => null);
    if (r?.stdout.trim() === '1') return true;
    await sleep(2000);
  }
  return false;
}

export function assertSms(from: string, text: string): void {
  if (!/^[A-Za-z0-9+]{1,20}$/.test(from)) throw new Error('发件人只能是数字或字母，最多 20 位');
  if (!text.trim() || text.length > 1000) throw new Error('短信内容不能为空，最多 1000 字');
}

/** 发短信到模拟器（模拟器控制台一行一条命令，内容里的换行换成空格） */
export async function sendSms(ctx: AdbCtx, serial: string, from: string, text: string): Promise<void> {
  assertSerial(serial);
  assertSms(from, text);
  const r = await adbRun(ctx, ['-s', serial, 'emu', 'sms', 'send', from, text.replace(/[\r\n]+/g, ' ')]);
  const out = `${r.stdout}\n${r.stderr}`;
  if (r.code !== 0 || /KO/.test(out)) throw new Error(`发短信失败：${out.trim().slice(0, 200)}`);
}

export async function screenshot(ctx: AdbCtx, serial: string): Promise<Buffer> {
  assertSerial(serial);
  const chunks: Buffer[] = [];
  const r = await (ctx.runner ?? runProcess)(ctx.adb, ['-s', serial, 'exec-out', 'screencap', '-p'], {
    timeoutMs: 20_000,
    env: ctx.env,
    onStdoutData: (c) => chunks.push(c),
  });
  const png = Buffer.concat(chunks);
  if (r.code !== 0 || png.length < 8 || png.readUInt32BE(0) !== 0x89504e47) throw new Error(`截图失败：${r.stderr.trim().slice(0, 200)}`);
  return png;
}

export async function installApk(ctx: AdbCtx, serial: string, file: string): Promise<void> {
  assertSerial(serial);
  const r = await adbRun(ctx, ['-s', serial, 'install', '-r', file], 10 * 60_000);
  const out = `${r.stdout}\n${r.stderr}`;
  if (r.code !== 0 || !/Success/.test(out)) {
    const reason = /Failure \[([^\]]+)\]/.exec(out)?.[1] ?? out.trim().split(/\r?\n/).pop() ?? '';
    throw new Error(`安装失败：${reason.slice(0, 200)}`);
  }
}

export async function openPage(ctx: AdbCtx, serial: string, kind: 'settings' | 'play'): Promise<void> {
  assertSerial(serial);
  const args =
    kind === 'settings'
      ? ['-s', serial, 'shell', 'am', 'start', '-a', 'android.settings.SETTINGS']
      : ['-s', serial, 'shell', 'monkey', '-p', 'com.android.vending', '-c', 'android.intent.category.LAUNCHER', '1'];
  const r = await adbRun(ctx, args);
  if (r.code !== 0 || /Error|No activities/.test(r.stdout + r.stderr)) throw new Error(`打开失败：${(r.stderr || r.stdout).trim().slice(0, 200)}`);
}

/** Windows：emulator -accel-check 不通过时返回给用户看的提示 */
export async function accelProblem(emulator: string, runner: Runner = runProcess): Promise<string | null> {
  try {
    const r = await runner(emulator, ['-accel-check'], { timeoutMs: 20_000 });
    if (r.code === 0) return null;
    const msg = (r.stdout + r.stderr).trim().split(/\r?\n/).slice(-2).join(' ');
    return `硬件加速不可用：${msg.slice(0, 200)}。请在「启用或关闭 Windows 功能」里勾选「Windows 虚拟机监控程序平台」并重启电脑，BIOS 里也要开启虚拟化。`;
  } catch (e) {
    return `硬件加速检测失败：${e instanceof Error ? e.message : String(e)}`;
  }
}
