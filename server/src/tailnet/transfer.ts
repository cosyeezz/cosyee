// 工具箱「文件传输」：基于本机 tailscaled 的 Taildrop。
// - 接收：后台常驻 `tailscale file get --loop --verbose --conflict=rename <目录>`，解析每行 `wrote X as Y (N bytes)` 记入历史并广播。
// - 发送：`tailscale file cp --name=<名字> --update-interval=0 - <ip>:`，请求体直接接到 stdin（流式，不落盘）。
// - 记录：<dataHome>/files/history.json；设置（接收目录、是否自动接收）：<dataHome>/files/settings.json。
// 只和本机 tailscaled 通信；文件经 Tailscale 点对点发到同一账号的设备。
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ServerMsg, TransferRecord, TransferState, TransferTarget } from '@cosyee/shared';
import { hasTailscaleCliOverride, runTailscale, tailscaleCli } from './cli.js';

const HISTORY_MAX = 200;
/** 接收进程意外退出后的重启间隔（毫秒），用完后一直用最后一个 */
const RESTART_DELAYS = [2_000, 5_000, 15_000, 60_000];

/** 与 Taildrop 一致的最小文件名校验（tsnet 的 /files/push 用同样规则） */
export function validTransferName(name: string): boolean {
  if (!name || name === '.' || name === '..' || Buffer.byteLength(name) > 255) return false;
  if (/[/\\]/.test(name)) return false;
  // eslint-disable-next-line no-control-regex
  return !/[\u0000-\u001f\u007f]/.test(name);
}

/** 解析 `tailscale file cp --targets`：每行 `ip\t名字[\toffline; last seen X ago]` */
export function parseTargets(out: string): TransferTarget[] {
  const list: TransferTarget[] = [];
  for (const line of out.split('\n')) {
    const [ip, name, detail = ''] = line.trim().split('\t');
    if (!ip || !name) continue;
    const offline = /\boffline\b/.test(detail);
    list.push({ ip, name, online: !offline, detail: detail.replace(/^offline;?\s*/, '') });
  }
  return list;
}

/** IPv6 要加方括号，见 cmd/tailscale/cli/file.go */
export const cpTarget = (ip: string) => (ip.includes(':') ? `[${ip}]:` : `${ip}:`);

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
/** CLI 的 stderr 里取最后一句有用的错误（去掉进度行和 ANSI 控制符） */
export function lastError(stderr: string): string {
  const lines = stderr.replace(ANSI, '').split(/[\r\n]+/).map((l) => l.trim()).filter((l) => l && !l.startsWith('# warning'));
  return lines.at(-1) ?? '';
}

export type ReceiveLine =
  | { kind: 'wrote'; name: string; path: string; size: number }
  | { kind: 'moved' }
  | { kind: 'error'; message: string };

/**
 * 解析接收进程 stdout 的一行。`waiting for file...` 没有换行，会粘在下一行前面。
 * 名字里可能有 " as "，所以用接收目录来切分。
 */
export function parseReceiveLine(raw: string, dir: string): ReceiveLine | null {
  const line = raw.replace(/^(?:waiting for file\.\.\.)+/, '').trim();
  if (!line) return null;
  const m = /^wrote (.+) \((\d+) bytes\)$/.exec(line);
  if (m) {
    const body = m[1]!;
    const at = body.lastIndexOf(` as ${dir}`);
    const cut = at >= 0 ? at : body.lastIndexOf(' as ');
    if (cut >= 0) return { kind: 'wrote', name: body.slice(0, cut), path: body.slice(cut + 4), size: Number(m[2]) };
  }
  if (/^moved \d+\/\d+ files$/.test(line)) return { kind: 'moved' };
  return { kind: 'error', message: line };
}

interface Settings {
  receiveDir: string;
  autoReceive: boolean;
}

export interface TransferServiceOptions {
  /** <dataHome>/files */
  dir: string;
  broadcast: (msg: ServerMsg) => void;
  defaultReceiveDir?: string;
  /** 测试用：重启间隔 */
  restartDelays?: number[];
}

export class TransferService {
  private settings: Settings;
  private history: TransferRecord[];
  private proc: ChildProcess | null = null;
  private receiver: TransferState['receiver'] = 'off';
  private receiverError: string | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private restarts = 0;
  private stopped = true;
  private readonly delays: number[];

  constructor(private readonly opts: TransferServiceOptions) {
    this.delays = opts.restartDelays ?? RESTART_DELAYS;
    const def = opts.defaultReceiveDir ?? path.join(os.homedir(), 'Downloads', 'Cosyee');
    const saved = readJson<Partial<Settings>>(this.file('settings.json')) ?? {};
    this.settings = {
      receiveDir: typeof saved.receiveDir === 'string' && path.isAbsolute(saved.receiveDir) ? saved.receiveDir : def,
      autoReceive: typeof saved.autoReceive === 'boolean' ? saved.autoReceive : true,
    };
    const h = readJson<TransferRecord[]>(this.file('history.json'));
    this.history = Array.isArray(h) ? h.slice(0, HISTORY_MAX) : [];
  }

  private file(name: string): string {
    return path.join(this.opts.dir, name);
  }

  state(local: boolean): TransferState {
    return {
      receiveDir: this.settings.receiveDir,
      autoReceive: this.settings.autoReceive,
      receiver: this.receiver,
      receiverError: this.receiverError,
      local,
      history: this.history,
    };
  }

  record(id: string): TransferRecord | undefined {
    return this.history.find((r) => r.id === id);
  }

  get receiveDir(): string {
    return this.settings.receiveDir;
  }

  async targets(): Promise<TransferTarget[]> {
    const r = await runTailscale(['file', 'cp', '--targets'], 15_000);
    if (r.code !== 0) throw new Error(lastError(r.stderr) || lastError(r.stdout) || '读取可发送的设备失败');
    return parseTargets(r.stdout);
  }

  /** 把 input 流式发给 ip；失败也记入历史（size 为已读出的字节数），然后抛错 */
  async send(input: Readable, name: string, ip: string, peer: string | null, progress?: (bytes: number) => void): Promise<TransferRecord> {
    if (!validTransferName(name)) throw new Error('文件名不合法');
    let sent = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        sent += chunk.length;
        progress?.(sent);
        cb(null, chunk);
      },
    });
    const child = spawn(tailscaleCli(), ['file', 'cp', `--name=${name}`, '--update-interval=0', '-', cpTarget(ip)], {
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (s: string) => {
      stderr = (stderr + s).slice(-8192);
    });
    const exited = new Promise<number>((resolve) => {
      child.on('error', (e) => {
        stderr += `\n${(e as NodeJS.ErrnoException).code === 'ENOENT' ? '找不到 tailscale 命令行' : e.message}`;
        resolve(-1);
      });
      child.on('close', (code) => resolve(code ?? 1));
    });
    let pipeErr: unknown = null;
    try {
      await pipeline(input, counter, child.stdin!);
    } catch (e) {
      pipeErr = e;
      child.kill();
    }
    const code = await exited;
    const ok = code === 0 && !pipeErr;
    const rec: TransferRecord = {
      id: randomUUID(), dir: 'out', name, size: sent, peer, path: null, at: new Date().toISOString(), ok,
    };
    if (!ok) {
      const aborted = pipeErr && (input.destroyed || (pipeErr as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE');
      rec.error = aborted ? '上传中断' : lastError(stderr) || (pipeErr instanceof Error ? pipeErr.message : `发送失败（${code}）`);
    }
    this.add(rec);
    if (!ok) throw new Error(rec.error);
    return rec;
  }

  async update(patch: Partial<Settings>): Promise<void> {
    if (patch.receiveDir !== undefined) {
      const dir = patch.receiveDir.trim();
      if (!path.isAbsolute(dir)) throw new Error('接收目录必须是绝对路径');
      await fs.promises.mkdir(dir, { recursive: true });
      this.settings.receiveDir = path.resolve(dir);
    }
    if (patch.autoReceive !== undefined) this.settings.autoReceive = patch.autoReceive;
    writeJson(this.file('settings.json'), this.settings);
    // 目录或开关变了：按新设置重启接收
    if (!this.stopped) {
      this.killReceiver();
      this.restarts = 0;
      this.launch();
    }
    this.opts.broadcast({ t: 'transfer.changed' });
  }

  clearHistory(): void {
    this.history = [];
    writeJson(this.file('history.json'), this.history);
    this.opts.broadcast({ t: 'transfer.changed' });
  }

  start(): void {
    this.stopped = false;
    this.launch();
  }

  stop(): void {
    this.stopped = true;
    this.killReceiver();
    this.receiver = 'off';
  }

  private add(rec: TransferRecord): void {
    this.history = [rec, ...this.history].slice(0, HISTORY_MAX);
    writeJson(this.file('history.json'), this.history);
    this.opts.broadcast(rec.dir === 'in' ? { t: 'transfer.changed', received: rec } : { t: 'transfer.changed' });
  }

  private killReceiver(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    const p = this.proc;
    this.proc = null;
    p?.kill();
  }

  private setReceiver(s: TransferState['receiver'], err: string | null): void {
    if (this.receiver === s && this.receiverError === err) return;
    this.receiver = s;
    this.receiverError = err;
    this.opts.broadcast({ t: 'transfer.changed' });
  }

  private launch(): void {
    if (this.stopped || this.proc) return;
    if (!this.settings.autoReceive) {
      this.setReceiver('off', null);
      return;
    }
    if (process.env.VITEST && !hasTailscaleCliOverride()) {
      this.setReceiver('off', null);
      return;
    }
    const cli = tailscaleCli();
    // 官方 macOS 客户端自己接收 Taildrop 文件（存进「下载」），这里不去抢
    if (cli.includes('Tailscale.app')) {
      this.setReceiver('unavailable', '官方 macOS 客户端会自己接收文件');
      return;
    }
    const dir = this.settings.receiveDir;
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (e) {
      this.setReceiver('error', `无法创建接收目录：${e instanceof Error ? e.message : String(e)}`);
      this.scheduleRestart();
      return;
    }
    const child = spawn(cli, ['file', 'get', '--loop', '--verbose', '--conflict=rename', dir], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.proc = child;
    this.setReceiver('running', null);
    let buf = '';
    let errTail = '';
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (s: string) => {
      buf += s;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        this.onReceiveLine(line, dir);
      }
      // --loop 出错后 5 秒自己重试；重试成功只输出不带换行的 `waiting for file...`，据此清掉上次的错误
      if (/^(?:waiting for file\.\.\.)+$/.test(buf.trim())) this.setReceiver('running', null);
      if (buf.length > 65536) buf = buf.slice(-4096);
    });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (s: string) => {
      errTail = (errTail + s).slice(-4096);
    });
    child.on('error', (e) => {
      if (this.proc !== child) return;
      this.proc = null;
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') this.setReceiver('unavailable', '找不到 tailscale 命令行');
      else this.setReceiver('error', e.message);
      this.scheduleRestart();
    });
    child.on('close', (code) => {
      if (this.proc !== child) return; // 主动停止或已被 error 处理
      this.proc = null;
      this.setReceiver('error', lastError(errTail) || lastError(buf) || `接收进程退出（${code}）`);
      this.scheduleRestart();
    });
  }

  private onReceiveLine(line: string, dir: string): void {
    const r = parseReceiveLine(line, dir);
    if (!r) return;
    if (r.kind === 'wrote') {
      this.restarts = 0;
      this.setReceiver('running', null);
      this.add({
        id: randomUUID(), dir: 'in', name: path.basename(r.path) || r.name, size: r.size, peer: null, path: r.path,
        at: new Date().toISOString(), ok: true,
      });
    } else if (r.kind === 'moved') {
      this.setReceiver('running', null);
    } else {
      // --loop 遇错会 5 秒后自己重试，这里只记下原因
      this.setReceiver('error', r.message);
    }
  }

  private scheduleRestart(): void {
    if (this.stopped || this.restartTimer) return;
    const delay = this.delays[Math.min(this.restarts, this.delays.length - 1)]!;
    this.restarts++;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.launch();
    }, delay);
    this.restartTimer.unref?.();
  }
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

function writeJson(file: string, v: unknown): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(v, null, 1));
    fs.renameSync(tmp, file);
  } catch {
    /* 写记录失败不影响传输本身 */
  }
}
