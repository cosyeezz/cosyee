// Context7 登录：服务端跑 `ctx7 login --no-browser`（OAuth 设备码），从输出抓授权地址，交给内置浏览器打开。
// 绝不让 ctx7 自己拉起系统浏览器：固定带 --no-browser，另把 BROWSER 设成无操作命令兜底。
// 凭证由 ctx7 写到它默认的位置（~/.config/context7/credentials.json），这里不读不写。
import type { ChildProcess } from 'node:child_process';

export type Ctx7LoginState = 'idle' | 'starting' | 'waiting' | 'done' | 'failed';

export interface Ctx7LoginStatus {
  state: Ctx7LoginState;
  /** 授权页地址（waiting 时有） */
  url?: string;
  /** 一次性验证码（页面上要核对） */
  code?: string;
  error?: string;
}

export interface Ctx7LoginDeps {
  /** 启动 ctx7 子进程（参数不含 ctx7 本身）；调用方负责 PATH / NODE_PATH 等运行环境 */
  spawn: (args: string[], env: Record<string, string>) => ChildProcess;
  /** 在内置浏览器里打开地址 */
  openUrl: (url: string) => Promise<unknown>;
  log?: (line: string) => void;
  /** 等授权地址出现的时限（默认 30s） */
  urlTimeoutMs?: number;
  /** 整个登录的时限（默认 15 分钟，设备码过期后 ctx7 自己也会退出） */
  totalTimeoutMs?: number;
}

/** 登录子进程的环境：不上色、不上报、不拉系统浏览器 */
export const CTX7_LOGIN_ENV: Record<string, string> = {
  NO_COLOR: '1',
  FORCE_COLOR: '0',
  CTX7_TELEMETRY_DISABLED: '1',
  BROWSER: process.platform === 'win32' ? 'cmd /c rem' : 'true',
};

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g;

/** 从 ctx7 login 的输出里找授权地址与验证码 */
export function parseDeviceLogin(raw: string): { url: string; code: string | null } | null {
  const text = raw.replace(ANSI_RE, '');
  const full = /https:\/\/context7\.com\/oauth\/device\?user_code=[A-Za-z0-9-]+/.exec(text);
  const codeLine = /one-time code:[\s│|]*([A-Z0-9]{3,}(?:-[A-Z0-9]{3,})+)/i.exec(text);
  const code = codeLine?.[1] ?? (full ? new URL(full[0]).searchParams.get('user_code') : null);
  if (full) return { url: full[0], code };
  const bare = /https:\/\/context7\.com\/oauth\/device(?![?\w/])/.exec(text);
  if (bare && code) return { url: `${bare[0]}?user_code=${encodeURIComponent(code)}`, code };
  return null;
}

export class Ctx7Login {
  private st: Ctx7LoginStatus = { state: 'idle' };
  private child: ChildProcess | null = null;
  private timers: NodeJS.Timeout[] = [];

  constructor(private readonly deps: Ctx7LoginDeps) {}

  status(): Ctx7LoginStatus {
    return { ...this.st };
  }

  /** 开始登录；已在进行中就返回当前状态 */
  start(): Ctx7LoginStatus {
    if (this.st.state === 'starting' || this.st.state === 'waiting') return this.status();
    this.st = { state: 'starting' };
    let out = '';
    let child: ChildProcess;
    try {
      child = this.deps.spawn(['login', '--no-browser'], CTX7_LOGIN_ENV);
    } catch (e) {
      this.st = { state: 'failed', error: e instanceof Error ? e.message : String(e) };
      return this.status();
    }
    this.child = child;
    const onData = (c: Buffer | string) => {
      const s = c.toString();
      out = (out + s).slice(-32 * 1024);
      for (const l of s.split(/\r?\n/)) if (l.trim()) this.deps.log?.(`[ctx7] ${l.replace(ANSI_RE, '').trim()}`);
      if (this.st.state !== 'starting') return;
      if (/already logged in/i.test(out)) return;
      const hit = parseDeviceLogin(out);
      if (!hit) return;
      this.st = { state: 'waiting', url: hit.url, ...(hit.code ? { code: hit.code } : {}) };
      this.deps.openUrl(hit.url).catch((e) => {
        this.deps.log?.(`[ctx7] 内置浏览器打开失败: ${e instanceof Error ? e.message : String(e)}`);
      });
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.stdin?.on('error', () => { /* ignore */ });
    child.stdin?.end();
    const fail = (error: string) => {
      if (this.st.state === 'done' || this.st.state === 'failed') return;
      this.st = { state: 'failed', error };
      this.stop();
    };
    child.on('error', (e) => fail(e.message));
    child.on('close', (code) => {
      this.clearTimers();
      this.child = null;
      if (this.st.state === 'failed') return;
      const text = out.replace(ANSI_RE, '');
      if (code === 0 && /(now use authenticated|already logged in|logged in)/i.test(text)) this.st = { state: 'done' };
      else this.st = { state: 'failed', error: lastLine(text) ?? `登录未完成（退出码 ${code ?? '?'}）` };
    });
    this.timers.push(setTimeout(() => {
      if (this.st.state === 'starting') fail('没有拿到授权地址');
    }, this.deps.urlTimeoutMs ?? 30_000));
    this.timers.push(setTimeout(() => fail('登录超时'), this.deps.totalTimeoutMs ?? 15 * 60_000));
    for (const t of this.timers) t.unref?.();
    return this.status();
  }

  /** 取消进行中的登录 */
  cancel(): Ctx7LoginStatus {
    if (this.st.state === 'starting' || this.st.state === 'waiting') this.st = { state: 'failed', error: '已取消' };
    this.stop();
    return this.status();
  }

  dispose(): void {
    this.stop();
  }

  private stop(): void {
    this.clearTimers();
    try { this.child?.kill(); } catch { /* ignore */ }
    this.child = null;
  }

  private clearTimers(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }
}

function lastLine(text: string): string | null {
  const lines = text.split(/\r?\n/).map((l) => l.replace(/[│╭╮╰╯─]/g, '').trim()).filter(Boolean);
  return lines.at(-1) ?? null;
}
