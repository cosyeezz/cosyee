// Kiro 虚拟机账号登录：在账号自己的沙箱里运行官方 kiro-cli，命令和登录页都走该账号选的网络。
// 登录结果只在账号目录里（目录就是沙箱里的 KIRO_HOME），不经 kiro.rs，不读本机登录。
// 真实登录地址只交给虚拟机浏览器，命令输出不进日志、不进错误信息。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AccountLogin, KiroLoginMethod } from '@cosyee/shared';
import { API_FILE, cleanKiroEmail, isVmKiro, KIRO_DB_FILE, readApiConfig, writeApiConfig } from '../accounts/api-config.js';
import { stripAnsi } from '../accounts/index.js';
import { isIsolatedDir } from '../accounts/isolated.js';
import { hasStagingMarker } from '../accounts/loginStaging.js';
import { EngineFault, type DriverProcess } from '../engine/contract.js';
import { HttpError } from '../workspaces.js';
import type { KiroAttempt } from './loginAttempt.js';
import type { KiroAccountHooks, StartKiroLoginOpts } from './login.js';
import { isValidRegion, normalizeStartUrl } from './sanitize.js';

/** 首次登录可能要先下载并安装官方 CLI */
const START_TIMEOUT_MS = 15 * 60_000;
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const OUTPUT_MAX = 64 * 1024;
const STASH = '.cosyee-relogin';
/** 主库排最后：移开时它的备份出现才算备份完整，删除时它消失才算删完 */
const DB_FILES = [`${KIRO_DB_FILE}-shm`, `${KIRO_DB_FILE}-wal`, KIRO_DB_FILE];

/** 可以原样发给界面的文案，其他错误只显示登录失败 */
export const KIRO_VM_LOGIN_ERRORS = [
  '账号已添加，还没有登录。请到「虚拟机与网络」给它选择网络，再点重新登录',
  '请先到「虚拟机与网络」给这个账号选择网络，再重新登录',
  '本机登录的账号不能在虚拟机里使用，请重新添加账号',
  '这个账号在虚拟机里运行，不能导入本机登录，请选择网页登录方式',
  '这个账号在虚拟机里运行，暂不支持 API Key 登录，请选择网页登录方式',
  '虚拟机里的登录不需要提交回调链接',
  '该账号暂不可用', '无法设置 Kiro 命令行', 'Kiro 登录没有完成，请重新登录', '这个账号已经添加过了',
  '无法在虚拟机里登录 Kiro', '登录失败，恢复原登录状态失败',
] as const;

export interface KiroVmAccountHooks extends Pick<KiroAccountHooks,
  'existingKiroDir' | 'running' | 'stopAccountProcesses' | 'generation' | 'commitRelogin' | 'kiroEmailTaken'> {
  /** 只登记独立目录，返回账号编号 */
  createPending(method: KiroLoginMethod, label?: unknown): string;
}

export interface KiroVmLoginBridge {
  /** 账号是否已选网络 */
  ready(accountId: string): boolean;
  /** 在账号的沙箱里运行一条 kiro-cli 命令 */
  start(accountId: string, signal: AbortSignal, args: string[]): Promise<DriverProcess>;
  /** 登记登录页。真实地址只经 page 读取，返回给界面的是 url */
  page(login: { accountId: string; label: string; loginId: string; flowId?: string; page(): string | null }): { url: string; end(): Promise<void> };
}

export interface KiroVmLoginOptions {
  accounts: KiroVmAccountHooks;
  vm: KiroVmLoginBridge;
  onReloginCommitted?(id: string): void;
  startTimeoutMs?: number;
  loginTimeoutMs?: number;
}

interface Job {
  attempt?: KiroAttempt;
  state: AccountLogin;
  id: string;
  dir: string;
  method: KiroLoginMethod;
  enterprise?: { startUrl: string; region: string };
  args: string[];
  label?: string;
  generation: number | undefined;
  abort: AbortController;
  /** 用户取消、超时或关停；优先于命令自身的失败原因 */
  reason: string | null;
  timer?: ReturnType<typeof setTimeout>;
  done: Promise<void>;
}

const exists = (file: string) => !!fs.lstatSync(file, { throwIfNoEntry: false });
const remove = (file: string) => fs.rmSync(file, { force: true, maxRetries: 5, retryDelay: 50 });

/** 上次登录中途退出时还原原登录；备份存在就说明那次没有完成。每一步中断后都可以重来 */
function restore(dir: string): void {
  const db = path.join(dir, KIRO_DB_FILE);
  // 主库和它的备份同时存在，说明现有的是新登录；只有附属文件的备份时，现有主库就是原登录
  if (exists(db + STASH) && exists(db)) for (const name of DB_FILES) remove(path.join(dir, name));
  for (const name of DB_FILES) {
    const file = path.join(dir, name);
    if (exists(file + STASH)) fs.renameSync(file + STASH, file);
  }
}

/** 移开原登录，让命令从未登录状态开始；没有原登录时不留备份 */
function stash(dir: string): void {
  restore(dir);
  try {
    for (const name of DB_FILES) {
      const file = path.join(dir, name);
      if (exists(file)) fs.renameSync(file, file + STASH);
    }
  } catch (e) {
    restore(dir);
    throw e;
  }
}

function dropLogin(dir: string): void {
  if (DB_FILES.some(name => exists(path.join(dir, name + STASH)))) restore(dir);
  else for (const name of DB_FILES) remove(path.join(dir, name));
}

/** 从 whoami 的 JSON 里判断是否已登录；未登录时 account 为 null */
export function parseWhoami(output: string): { email: string | null } | null {
  const text = stripAnsi(output);
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) return null;
  let j: Record<string, unknown>;
  try { j = JSON.parse(text.slice(start, end + 1)); } catch { return null; }
  if (!j || typeof j !== 'object' || ('account' in j && !j.account) || !Object.values(j).some(Boolean)) return null;
  const account = j.account;
  const nested = account && typeof account === 'object' ? (account as Record<string, unknown>).email : account;
  const email = [j.email, nested].map(cleanKiroEmail).find(v => v?.includes('@'));
  return { email: email ?? null };
}

/** 登录页地址和验证码；只认完整的一行，避免输出还没写完就截取 */
export function parseDevicePrompt(output: string): { url: string | null; code: string | null } {
  const text = stripAnsi(output);
  let url: string | null = null;
  const raw = /Open this URL:\s*(https:\/\/\S+)\s/i.exec(text)?.[1];
  try { if (raw) url = new URL(raw).href; } catch { /* 地址不完整 */ }
  return { url, code: /\bCode:\s*([A-Za-z0-9-]{4,32})\s/.exec(text)?.[1] ?? null };
}

function loginArgs(raw: StartKiroLoginOpts): Pick<Job, 'method' | 'args' | 'enterprise'> {
  switch (raw.method) {
    case 'google': case 'github':
      return { method: raw.method, args: ['login', '--social', raw.method, '--use-device-flow'] };
    case 'builderId':
      return { method: raw.method, args: ['login', '--license', 'free', '--use-device-flow'] };
    case 'idc': {
      const region = typeof raw.region === 'string' && raw.region.trim() ? raw.region.trim() : 'us-east-1';
      if (!isValidRegion(region)) throw new HttpError(400, 'region 格式不合法（如 us-east-1）');
      const url = normalizeStartUrl(raw.startUrl);
      if (!url) throw new HttpError(400, 'Start URL 不合法，必须是 https://*.awsapps.com 或 https://*.app.aws');
      return { method: raw.method, enterprise: { startUrl: url, region }, args: ['login', '--license', 'pro', '--identity-provider', url, '--region', region, '--use-device-flow'] };
    }
    case 'kiroIde': case 'kiroCli':
      throw new HttpError(400, '这个账号在虚拟机里运行，不能导入本机登录，请选择网页登录方式');
    case 'apiKey':
      throw new HttpError(400, '这个账号在虚拟机里运行，暂不支持 API Key 登录，请选择网页登录方式');
    default:
      throw new HttpError(400, '不支持的 Kiro 登录方式');
  }
}

export class KiroVmLogin {
  private job: Job | null = null;
  private disposed = false;

  constructor(private readonly o: KiroVmLoginOptions) {}

  /** 启动时还原上次没有完成的登录（跳过带暂存标记的新登录目录） */
  recover(accounts: Array<{ dir: string }>): void {
    for (const { dir } of accounts) {
      if (!isIsolatedDir(dir, 'kirocli')) continue;
      if (hasStagingMarker(dir)) continue;
      try { restore(dir); } catch { /* 下次登录前再还原 */ }
    }
  }

  active(): boolean {
    return !!this.job && (this.job.state.status === 'starting' || this.job.state.status === 'waiting' || !this.settled);
  }

  private settled = true;

  isLoggingIn(id: string): boolean {
    return this.active() && this.job!.id === id;
  }

  currentLogin(): AccountLogin | null {
    return this.job ? { ...this.job.state } : null;
  }

  getLogin(loginId: string): AccountLogin {
    if (this.job?.state.loginId !== loginId) throw new HttpError(404, '登录已结束或不存在');
    return { ...this.job.state };
  }

  waitForLogin(): Promise<void> {
    return this.job?.done ?? Promise.resolve();
  }

  begin(attempt: KiroAttempt, raw: StartKiroLoginOpts) {
    this.launch({ ...raw, accountId: attempt.ctx.accountId }, attempt);
    const job = this.job!;
    return attempt.handle(job.done, () => this.stop(job, '已取消'), () => job.state.error);
  }

  startLogin(raw: StartKiroLoginOpts): AccountLogin {
    return this.launch(raw);
  }

  private launch(raw: StartKiroLoginOpts, attempt?: KiroAttempt): AccountLogin {
    if (this.disposed) throw new HttpError(409, '服务已关闭');
    if (this.active()) throw new HttpError(409, '已有一个 Kiro 登录正在进行');
    const { method, args, enterprise } = loginArgs(raw);
    const loginId = crypto.randomUUID().replaceAll('-', '');
    if (raw.accountId === undefined || raw.accountId === null) {
      // 登录必须走账号自己的网络，新账号还没有选，所以先登记
      return { loginId, status: 'failed', url: null, accountId: this.o.accounts.createPending(method, raw.label),
        error: '账号已添加，还没有登录。请到「虚拟机与网络」给它选择网络，再点重新登录' };
    }
    const id = raw.accountId;
    if (typeof id !== 'string' || !id) throw new HttpError(400, 'accountId 不合法');
    const adding = attempt && attempt.ctx.mode !== 'relogin';
    const dir = adding ? attempt.ctx.dir : this.o.accounts.existingKiroDir(id);
    const kiro = readApiConfig(dir)?.kiro;
    if (!adding && (!isIsolatedDir(dir, 'kirocli') || !kiro || !isVmKiro(kiro))) {
      throw new HttpError(409, '本机登录的账号不能在虚拟机里使用，请重新添加账号');
    }
    if (!attempt && !this.o.vm.ready(id)) throw new HttpError(409, '请先到「虚拟机与网络」给这个账号选择网络，再重新登录');
    const running = this.o.accounts.running(id);
    if (running > 0) throw new HttpError(409, `该账号有 ${running} 个会话正在执行，请等它们结束后再重新登录`);
    const generation = adding ? undefined : this.o.accounts.generation?.(id);
    if (!adding && this.o.accounts.generation && generation === undefined) throw new HttpError(409, '该账号暂不可用');
    const job: Job = {
      state: { loginId, status: 'starting', url: null, accountId: id, error: null },
      attempt, id, dir, method, args, enterprise, generation, abort: new AbortController(), reason: null, done: Promise.resolve(),
      ...(typeof raw.label === 'string' && raw.label.trim() && { label: raw.label }),
    };
    this.job = job;
    this.settled = false;
    job.done = this.run(job);
    return { ...job.state };
  }

  cancelLogin(loginId: string): void {
    if (this.job?.state.loginId !== loginId) throw new HttpError(404, '登录已结束或不存在');
    this.stop(this.job, '已取消');
  }

  dispose(): void {
    this.disposed = true;
    if (this.job) this.stop(this.job, '服务已关闭');
  }

  private stop(job: Job, reason: string): void {
    if (this.job !== job || this.settled || job.reason) return;
    job.reason = reason;
    Object.assign(job.state, { status: 'failed', url: null, userCode: null, error: reason });
    job.abort.abort();
  }

  private release(job: Job): void {
    if (this.job !== job) return;
    this.settled = true;
    this.job = null;
  }

  private limit(job: Job, ms: number): void {
    if (job.attempt) return;
    clearTimeout(job.timer);
    job.timer = setTimeout(() => this.stop(job, '登录超时'), ms);
    job.timer.unref?.();
  }

  /** 运行一条命令并等它结束；取消时先停进程再返回 */
  private async step(job: Job, args: string[], onOutput?: (output: string) => void): Promise<{ code: number | null; output: string }> {
    const { signal } = job.abort;
    signal.throwIfAborted();
    const proc = await this.o.vm.start(job.id, signal, args);
    const stop = () => { void proc.stop().catch(() => {}); };
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    let output = '';
    const onData = (chunk: Buffer | string) => {
      output = (output + chunk.toString()).slice(-OUTPUT_MAX);
      if (!signal.aborted) onOutput?.(output);
    };
    proc.child.stdout?.on('data', onData);
    proc.child.stderr?.on('data', onData);
    proc.child.stdin?.on('error', () => {});
    try {
      const { code } = await proc.exited.catch(async e => {
        const closed = new Promise<void>(resolve => proc.child.once('close', () => resolve()));
        stop();
        await closed;
        throw e;
      });
      signal.throwIfAborted();
      return { code, output };
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }

  private async run(job: Job): Promise<void> {
    const { id, dir, state } = job;
    this.limit(job, this.o.startTimeoutMs ?? START_TIMEOUT_MS);
    let failure: string | null = null;
    let stashed = false;
    let config: Buffer | undefined;
    let endPage: (() => Promise<void>) | undefined;
    try {
      const adding = job.attempt && job.attempt.ctx.mode !== 'relogin';
      if (!adding) {
        await this.o.accounts.stopAccountProcesses(id);
        job.abort.signal.throwIfAborted();
        stash(dir);
        stashed = true;
      }
      if ((await this.step(job, ['settings', 'telemetry.enabled', 'false'])).code !== 0) throw new HttpError(500, '无法设置 Kiro 命令行');
      this.limit(job, this.o.loginTimeoutMs ?? LOGIN_TIMEOUT_MS);
      let page: string | null = null;
      const login = await this.step(job, job.args, output => {
        const found = parseDevicePrompt(output);
        if (found.code) state.userCode = found.code;
        if (page || !found.url) {
          if (page && found.code) job.attempt?.ctx.onWaiting({ url: state.url, userCode: found.code, authCode: 'none' });
          return;
        }
        page = found.url;
        try {
          const shown = this.o.vm.page({ accountId: id, label: job.label ?? id, loginId: state.loginId, flowId: job.attempt?.ctx.flowId, page: () => page });
          endPage = shown.end;
          state.url = shown.url;
          state.status = 'waiting';
          job.attempt?.ctx.onWaiting({ url: shown.url, userCode: found.code, authCode: 'none' });
        } catch { this.stop(job, '无法打开虚拟机登录页面'); }
      });
      if (login.code !== 0) throw new HttpError(502, 'Kiro 登录没有完成，请重新登录');
      const who = await this.step(job, ['whoami', '--format', 'json']);
      const account = who.code === 0 ? parseWhoami(who.output) : null;
      if (!account || !exists(path.join(dir, KIRO_DB_FILE))) throw new HttpError(502, 'Kiro 登录没有完成，请重新登录');
      if (!job.attempt && account.email && this.o.accounts.kiroEmailTaken?.(account.email, id)) throw new HttpError(409, '这个账号已经添加过了');
      const kiro = { method: job.method, ...job.enterprise, cli: true, loggedIn: true, ...(account.email && { email: account.email }) } as const;
      if (job.attempt) {
        await endPage?.();
        endPage = undefined;
        job.abort.signal.throwIfAborted();
        if (!adding) await job.attempt.prepare(kiro, () => this.release(job));
      }
      const cfg = adding ? { baseUrl: '', apiKey: '', authType: 'apiKey' as const } : readApiConfig(dir);
      if (!cfg || (!adding && this.o.accounts.existingKiroDir(id) !== dir)) throw new HttpError(409, '账号状态已变化');
      if (!adding) config = fs.readFileSync(path.join(dir, API_FILE));
      writeApiConfig(dir, { ...cfg, kiro });
      if (adding) await job.attempt!.prepare(kiro, () => this.release(job));
      else if (job.attempt) job.attempt.commit();
      else this.o.accounts.commitRelogin(id, job.label, undefined, job.generation);
    } catch (e) {
      failure = job.reason ?? (e instanceof HttpError || e instanceof EngineFault ? e.message : '无法在虚拟机里登录 Kiro');
    }
    clearTimeout(job.timer);
    try {
      if (failure !== null && stashed) {
        dropLogin(dir);
        if (config) fs.writeFileSync(path.join(dir, API_FILE), config, { mode: 0o600 });
      } else if (failure === null) {
        for (const name of DB_FILES) remove(path.join(dir, name + STASH));
      }
    } catch {
      if (failure !== null) failure = '登录失败，恢复原登录状态失败';
    }
    if (job.attempt) await endPage?.().catch(() => {});
    else void endPage?.().catch(() => {});
    Object.assign(state, { status: failure === null ? 'done' : 'failed', url: null, userCode: null, error: failure });
    job.attempt = undefined;
    if (this.job === job) this.settled = true;
    if (failure === null && stashed) this.o.onReloginCommitted?.(id);
  }
}
