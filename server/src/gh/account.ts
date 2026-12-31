import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { GitHubAccount, GitHubLogin, GitHubLoginStatus } from '@cosyee/shared';
import { killTree } from '../cli/process.js';
import { ghCandidates, ghEnvToken, GitHubAuthError, GitHubClient } from '../twofa/github.js';
import { HttpError } from '../workspaces.js';

const ttl = 15 * 60_000;
const startFailed = () => new HttpError(502, '无法取得 GitHub 设备验证码');
const launch = (file: string, args: string[]): ChildProcess => spawn(file, args, {
  windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'pipe'],
  env: { ...process.env, NO_COLOR: '1', GH_HOST: 'github.com' },
});

async function terminate(child: ChildProcess) {
  if (child.exitCode != null || child.signalCode != null) return;
  if (child.pid) {
    if (process.platform === 'win32') await killTree(child.pid);
    else try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 已退出或没有独立进程组 */ }
  }
  if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL');
}

interface Flow {
  id: string;
  owner?: string;
  status: GitHubLoginStatus;
  cancel: (state: 'expired' | 'cancelled') => Promise<void>;
}

export class GitHubAccounts {
  private flow?: Flow;
  private loggingOut = false;
  private closed = false;
  private readonly children = new Set<ChildProcess>();

  constructor(private readonly changed: () => Promise<void>, private readonly options: {
    launch?: typeof launch; candidates?: () => string[]; envToken?: typeof ghEnvToken;
    client?: () => GitHubClient;
  } = {}) {}

  private env() { return (this.options.envToken ?? ghEnvToken)(); }

  async account(): Promise<GitHubAccount> {
    const env = !!this.env();
    try {
      const user = await (this.options.client?.() ?? new GitHubClient()).getUser();
      return { state: env ? 'env' : 'signed-in', ...user };
    } catch (error) {
      if (env) return { state: 'env' };
      if (error instanceof GitHubAuthError) return { state: error.code === 'gh_missing' ? 'missing-cli' : 'signed-out' };
      throw new HttpError(502, '无法读取 GitHub 账号');
    }
  }

  private checkAvailable() {
    if (this.closed) throw new HttpError(503, '服务正在退出');
    if (this.env()) throw new HttpError(409, 'GitHub 令牌来自环境变量，无法在此切换');
    if (this.loggingOut || this.flow?.status.state === 'pending') throw new HttpError(409, 'GitHub 账号操作进行中');
  }

  // 只在可执行文件不存在时尝试下一候选。绝不把子进程输出或异常传给 HTTP 层。
  private async run(args: string[], signal: AbortSignal, read?: (chunk: string) => void) {
    for (const file of (this.options.candidates ?? ghCandidates)()) {
      if (signal.aborted || this.closed) return false;
      const result = await new Promise<boolean | 'missing'>((resolve) => {
        const child = (this.options.launch ?? launch)(file, args);
        this.children.add(child);
        const stop = () => { void terminate(child); };
        signal.addEventListener('abort', stop, { once: true });
        const finish = (value: boolean | 'missing') => {
          this.children.delete(child);
          signal.removeEventListener('abort', stop);
          resolve(value);
        };
        child.stderr?.setEncoding('utf8').on('data', chunk => read?.(chunk));
        child.once('error', (err: NodeJS.ErrnoException) => finish(err.code === 'ENOENT' ? 'missing' : false));
        child.once('close', code => finish(code === 0 && !signal.aborted));
      });
      if (result !== 'missing') return result;
    }
    throw new HttpError(503, '未安装 GitHub CLI');
  }

  async login(owner?: string): Promise<GitHubLogin> {
    this.checkAvailable();
    const id = randomUUID();
    const controller = new AbortController();
    let resolve!: (value: GitHubLogin) => void, reject!: (err: HttpError) => void;
    const ready = new Promise<GitHubLogin>((yes, no) => { resolve = yes; reject = no; });
    let buffer = '', issued = false;
    const flow: Flow = {
      id, owner, status: { state: 'pending' },
      cancel: async state => {
        if (flow.status.state !== 'pending') return;
        clearTimeout(timer);
        controller.abort();
        await done;
        flow.status = { state };
      },
    };
    this.flow = flow;
    let timer = setTimeout(() => void flow.cancel('expired'), 30_000);
    const read = (chunk: string) => {
      if (issued || controller.signal.aborted) return;
      buffer = (buffer + chunk).slice(-4096);
      const userCode = /one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})\b/.exec(buffer)?.[1];
      const verificationUrl = 'https://github.com/login/device';
      if (!userCode || !buffer.includes(verificationUrl)) return;
      issued = true;
      buffer = '';
      clearTimeout(timer);
      timer = setTimeout(() => void flow.cancel('expired'), ttl);
      resolve({ id, userCode, verificationUrl, expiresAt: Date.now() + ttl });
    };
    const done = this.run(['auth', 'login', '--web', '-h', 'github.com', '-p', 'https'], controller.signal, read)
      .then(ok => {
        if (controller.signal.aborted) return;
        if (ok) void this.changed().catch(() => {});
        flow.status = { state: ok && issued ? 'done' : 'failed' };
      }).catch(error => {
        flow.status = { state: 'failed' };
        reject(error instanceof HttpError ? error : startFailed());
      }).finally(() => {
        clearTimeout(timer);
        if (!issued) reject(startFailed());
      });
    return ready;
  }

  async status(id: string, cancel = false, owner?: string) {
    const flow = this.flow;
    if (!flow || flow.id !== id || (cancel && flow.owner !== owner)) throw new HttpError(404, '登录流程不存在');
    if (cancel) await flow.cancel('cancelled');
    return flow.status;
  }

  async logout() {
    this.checkAvailable();
    this.loggingOut = true;
    try {
      const account = await this.account();
      if (account.state !== 'signed-in' || !account.login) throw new HttpError(409, '没有可退出的 GitHub 账号');
      const ok = await this.run(['auth', 'logout', '-h', 'github.com', '-u', account.login], AbortSignal.timeout(15_000))
        .catch(() => false);
      if (!ok) throw new HttpError(502, 'GitHub 退出失败');
      void this.changed().catch(() => {});
      return { ok: true };
    } finally { this.loggingOut = false; }
  }

  async shutdown() {
    this.closed = true;
    await this.flow?.cancel('cancelled');
    await Promise.all([...this.children].map(terminate));
  }
}
