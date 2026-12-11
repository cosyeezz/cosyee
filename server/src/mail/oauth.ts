// 微软 Outlook OAuth2（设备码登录、refresh token 刷新与轮换、远程 client_id 配置）
import crypto from 'node:crypto';
import https from 'node:https';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { HttpError } from '../workspaces.js';
import { resolveMailProxy } from './imap.js';
import type { MailAccount, MailOAuthJob, MailOAuthStart, MailProxy, ResolvedMailAccount } from './types.js';

export const DEFAULT_MS_CLIENT_ID = 'f83f28e6-e3c4-4d8c-949a-e44c2fb57835';
export const DEFAULT_MS_TENANT = 'consumers';
export const MS_IMAP_SCOPE = 'https://outlook.office.com/IMAP.AccessAsUser.All offline_access';
export const REMOTE_OAUTH_CONFIG_URL = 'https://raw.githubusercontent.com/cosyeezz/cosyee/main/remote/mail-oauth.json';
export const MS_REAUTH_MESSAGE = 'Outlook 授权已失效，请在账号设置里重新登录';

const REMOTE_CONFIG_TIMEOUT_MS = 5_000;
const REMOTE_CONFIG_SUCCESS_TTL_MS = 24 * 60 * 60_000;
const REMOTE_CONFIG_FAILURE_TTL_MS = 60 * 60_000;
const OAUTH_REQ_TIMEOUT_MS = 20_000;
const JOB_TTL_MS = 15 * 60_000;
const TOKEN_REFRESH_BUFFER_MS = 5 * 60_000;
const USER_AGENT = 'cosyee';

export interface MsOAuthConfig {
  clientId: string;
  tenant: string;
}

export interface MsOAuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

export interface MsOAuthManagerOptions {
  getMsOverride?: () => { clientId?: string; tenant?: string } | null | undefined;
  resolveProxy?: (proxy: MailProxy) => Promise<string | undefined>;
  fetchFn?: typeof globalThis.fetch;
  now?: () => number;
  pollDelayMs?: (intervalSec: number) => number;
  onRefreshTokenRotated?: (accountId: string, refreshToken: string) => Promise<void>;
  onNeedsReauth?: (accountId: string) => Promise<void>;
}

interface RemoteCacheEntry {
  config: MsOAuthConfig | null;
  fetchedAt: number;
  ok: boolean;
}

interface AccessTokenEntry {
  accessToken: string;
  expiresAt: number;
}

interface InternalOAuthJob {
  jobId: string;
  createdAt: number;
  status: 'pending' | 'done' | 'error';
  message?: string;
  account?: MailAccount;
  tokens?: MsOAuthTokens;
  consumed: boolean;
  abort: AbortController;
}

interface HttpResult {
  ok: boolean;
  status: number;
  text: string;
}

function combineSignal(parent: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isHttpProxyUrl(proxyUrl: string | undefined): proxyUrl is string {
  return typeof proxyUrl === 'string' && /^https?:\/\//i.test(proxyUrl);
}

/** 通过 node:https + HttpsProxyAgent 发请求（仅在配置了 http/https 代理且未注入自定义 fetch 时使用） */
function httpsRequestViaProxy(
  url: string,
  opts: {
    method: 'GET' | 'POST';
    headers: Record<string, string>;
    body?: string;
    proxyUrl: string;
    signal: AbortSignal;
  },
): Promise<HttpResult> {
  return new Promise<HttpResult>((resolve, reject) => {
    if (opts.signal.aborted) {
      reject(new Error('请求已取消或超时'));
      return;
    }
    const agent = new HttpsProxyAgent(opts.proxyUrl);
    const req = https.request(
      url,
      {
        method: opts.method,
        headers: opts.headers,
        agent,
        signal: opts.signal,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ ok: status >= 200 && status < 300, status, text });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

function parseJsonSafe(text: string): Record<string, unknown> {
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function strOrEmpty(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function numOrDefault(v: unknown, fallback: number): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export class MsOAuthManager {
  private readonly getMsOverride?: () => { clientId?: string; tenant?: string } | null | undefined;
  private readonly resolveProxyFn: (proxy: MailProxy) => Promise<string | undefined>;
  private readonly customFetch?: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly pollDelayMs?: (intervalSec: number) => number;
  private readonly onRefreshTokenRotated?: (accountId: string, refreshToken: string) => Promise<void>;
  private readonly onNeedsReauth?: (accountId: string) => Promise<void>;

  private remoteCache: RemoteCacheEntry | null = null;
  private remoteInflight: Promise<MsOAuthConfig | null> | null = null;
  private readonly jobs = new Map<string, InternalOAuthJob>();
  private readonly accessTokens = new Map<string, AccessTokenEntry>();
  private readonly refreshing = new Map<string, Promise<AccessTokenEntry>>();

  constructor(opts: MsOAuthManagerOptions = {}) {
    this.getMsOverride = opts.getMsOverride;
    this.resolveProxyFn = opts.resolveProxy ?? ((p) => resolveMailProxy(p));
    this.customFetch = opts.fetchFn;
    this.now = opts.now ?? (() => Date.now());
    this.pollDelayMs = opts.pollDelayMs;
    this.onRefreshTokenRotated = opts.onRefreshTokenRotated;
    this.onNeedsReauth = opts.onNeedsReauth;
  }

  private async httpRequest(
    url: string,
    opts: {
      method: 'GET' | 'POST';
      headers: Record<string, string>;
      body?: string;
      proxyUrl?: string;
      timeoutMs: number;
      signal?: AbortSignal;
    },
  ): Promise<HttpResult> {
    const signal = combineSignal(opts.signal, opts.timeoutMs);
    if (!this.customFetch && isHttpProxyUrl(opts.proxyUrl)) {
      return httpsRequestViaProxy(url, {
        method: opts.method,
        headers: opts.headers,
        body: opts.body,
        proxyUrl: opts.proxyUrl,
        signal,
      });
    }
    const fetchFn = this.customFetch ?? globalThis.fetch;
    const res = await fetchFn(url, {
      method: opts.method,
      headers: opts.headers,
      body: opts.body,
      signal,
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  }

  /** 拉取远程 OAuth 配置（带 24h 成功缓存 / 1h 失败冷却） */
  private async fetchRemoteConfig(proxyUrl?: string): Promise<MsOAuthConfig | null> {
    const now = this.now();
    if (this.remoteCache) {
      const ttl = this.remoteCache.ok ? REMOTE_CONFIG_SUCCESS_TTL_MS : REMOTE_CONFIG_FAILURE_TTL_MS;
      if (now - this.remoteCache.fetchedAt < ttl) {
        return this.remoteCache.config;
      }
    }
    if (this.remoteInflight) return this.remoteInflight;

    const p = (async (): Promise<MsOAuthConfig | null> => {
      try {
        const res = await this.httpRequest(REMOTE_OAUTH_CONFIG_URL, {
          method: 'GET',
          headers: {
            'User-Agent': USER_AGENT,
            Accept: 'application/json',
          },
          proxyUrl,
          timeoutMs: REMOTE_CONFIG_TIMEOUT_MS,
        });
        if (!res.ok) {
          this.remoteCache = { config: null, fetchedAt: this.now(), ok: false };
          return null;
        }
        const data = parseJsonSafe(res.text);
        const ms = data.ms && typeof data.ms === 'object' ? (data.ms as Record<string, unknown>) : null;
        const clientId = strOrEmpty(ms?.clientId);
        const tenant = strOrEmpty(ms?.tenant) || DEFAULT_MS_TENANT;
        if (!clientId) {
          this.remoteCache = { config: null, fetchedAt: this.now(), ok: false };
          return null;
        }
        const cfg: MsOAuthConfig = { clientId, tenant };
        this.remoteCache = { config: cfg, fetchedAt: this.now(), ok: true };
        return cfg;
      } catch {
        this.remoteCache = { config: null, fetchedAt: this.now(), ok: false };
        return null;
      }
    })();

    this.remoteInflight = p;
    try {
      return await p;
    } finally {
      if (this.remoteInflight === p) this.remoteInflight = null;
    }
  }

  /** 按优先级解析 clientId / tenant：设置覆盖 > 远程配置 > 内置常量 */
  async resolveMsConfig(proxyUrl?: string): Promise<MsOAuthConfig> {
    const override = this.getMsOverride?.();
    const overrideClientId = strOrEmpty(override?.clientId);
    const overrideTenant = strOrEmpty(override?.tenant);
    if (overrideClientId) {
      return {
        clientId: overrideClientId,
        tenant: overrideTenant || DEFAULT_MS_TENANT,
      };
    }

    const remote = await this.fetchRemoteConfig(proxyUrl);
    if (remote) {
      return {
        clientId: remote.clientId,
        tenant: overrideTenant || remote.tenant,
      };
    }

    return {
      clientId: DEFAULT_MS_CLIENT_ID,
      tenant: overrideTenant || DEFAULT_MS_TENANT,
    };
  }

  private pruneExpiredJobs(): void {
    const cutoff = this.now() - JOB_TTL_MS;
    for (const [id, job] of this.jobs) {
      if (job.createdAt <= cutoff) {
        job.abort.abort();
        this.jobs.delete(id);
      }
    }
  }

  /** 启动微软设备码登录并在后台轮询 */
  async startDeviceLogin(params: {
    email: string;
    proxy?: MailProxy;
    verifyImap: (accessToken: string) => Promise<void>;
    onReauthSuccess?: (tokens: MsOAuthTokens) => Promise<MailAccount>;
  }): Promise<MailOAuthStart> {
    this.pruneExpiredJobs();
    const proxyUrl = await this.resolveProxyFn(params.proxy ?? 'auto');
    const { clientId, tenant } = await this.resolveMsConfig(proxyUrl);
    const deviceCodeUrl = `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/devicecode`;

    const form = new URLSearchParams({
      client_id: clientId,
      scope: MS_IMAP_SCOPE,
    }).toString();

    let devRes: HttpResult;
    try {
      devRes = await this.httpRequest(deviceCodeUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': USER_AGENT,
        },
        body: form,
        proxyUrl,
        timeoutMs: OAUTH_REQ_TIMEOUT_MS,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new HttpError(502, `请求微软设备码失败：${msg}`);
    }

    const dev = parseJsonSafe(devRes.text);
    if (!devRes.ok) {
      const detail = strOrEmpty(dev.error_description) || strOrEmpty(dev.error) || `HTTP ${devRes.status}`;
      throw new HttpError(502, `获取微软设备码失败：${detail}`);
    }

    const deviceCode = strOrEmpty(dev.device_code);
    const userCode = strOrEmpty(dev.user_code);
    const verificationUri = strOrEmpty(dev.verification_uri);
    const expiresIn = Math.floor(numOrDefault(dev.expires_in, 900));
    const intervalSec = Math.floor(numOrDefault(dev.interval, 5));

    if (!deviceCode || !userCode || !verificationUri) {
      throw new HttpError(502, '微软设备码响应缺少必要字段');
    }

    const jobId = crypto.randomBytes(12).toString('base64url');
    const job: InternalOAuthJob = {
      jobId,
      createdAt: this.now(),
      status: 'pending',
      consumed: false,
      abort: new AbortController(),
    };
    this.jobs.set(jobId, job);

    void this.pollDeviceToken({
      job,
      clientId,
      tenant,
      deviceCode,
      intervalSec,
      expiresIn,
      proxyUrl,
      verifyImap: params.verifyImap,
      onReauthSuccess: params.onReauthSuccess,
    });

    return {
      jobId,
      verificationUri,
      userCode,
      expiresIn,
    };
  }

  private async pollDeviceToken(opts: {
    job: InternalOAuthJob;
    clientId: string;
    tenant: string;
    deviceCode: string;
    intervalSec: number;
    expiresIn: number;
    proxyUrl?: string;
    verifyImap: (accessToken: string) => Promise<void>;
    onReauthSuccess?: (tokens: MsOAuthTokens) => Promise<MailAccount>;
  }): Promise<void> {
    const { job, clientId, tenant, deviceCode, proxyUrl } = opts;
    const tokenUrl = `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`;
    let intervalSec = opts.intervalSec;
    const deadline = this.now() + opts.expiresIn * 1000;

    try {
      while (this.now() < deadline) {
        if (job.abort.signal.aborted) return;
        const waitMs = this.pollDelayMs ? this.pollDelayMs(intervalSec) : intervalSec * 1000;
        await sleepAbortable(waitMs, job.abort.signal);

        const form = new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          client_id: clientId,
          device_code: deviceCode,
        }).toString();

        const tokRes = await this.httpRequest(tokenUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': USER_AGENT,
          },
          body: form,
          proxyUrl,
          timeoutMs: OAUTH_REQ_TIMEOUT_MS,
          signal: job.abort.signal,
        });

        const body = parseJsonSafe(tokRes.text);
        if (tokRes.ok) {
          const accessToken = strOrEmpty(body.access_token);
          const refreshToken = strOrEmpty(body.refresh_token);
          const expSec = numOrDefault(body.expires_in, 3600);
          if (!accessToken || !refreshToken) {
            job.status = 'error';
            job.message = '微软授权响应缺少访问令牌或刷新令牌';
            return;
          }
          const tokens: MsOAuthTokens = {
            accessToken,
            refreshToken,
            expiresAt: this.now() + expSec * 1000,
          };

          // 用拿到的 access token 实际连一次 IMAP 做验证
          try {
            await opts.verifyImap(accessToken);
          } catch (err) {
            job.status = 'error';
            job.message = err instanceof Error ? err.message : String(err);
            return;
          }

          if (opts.onReauthSuccess) {
            job.account = await opts.onReauthSuccess(tokens);
            job.consumed = true;
          } else {
            job.tokens = tokens;
          }
          job.status = 'done';
          return;
        }

        const errCode = strOrEmpty(body.error);
        if (errCode === 'authorization_pending') {
          continue;
        }
        if (errCode === 'slow_down') {
          intervalSec += 5;
          continue;
        }
        if (errCode === 'expired_token') {
          job.status = 'error';
          job.message = '授权码已过期，请重新获取';
          return;
        }
        if (errCode === 'authorization_declined') {
          job.status = 'error';
          job.message = '用户取消了授权';
          return;
        }
        if (errCode === 'bad_verification_code') {
          job.status = 'error';
          job.message = '设备码无效，请重新获取';
          return;
        }

        job.status = 'error';
        job.message = strOrEmpty(body.error_description) || errCode || `微软授权失败（HTTP ${tokRes.status}）`;
        return;
      }

      job.status = 'error';
      job.message = '授权码已过期，请重新获取';
    } catch (err) {
      if (job.abort.signal.aborted) return;
      job.status = 'error';
      job.message = err instanceof Error ? err.message : String(err);
    }
  }

  /** 查询登录任务状态 */
  getJob(jobId: string): MailOAuthJob | null {
    this.pruneExpiredJobs();
    const job = this.jobs.get(jobId);
    if (!job) return null;
    const out: MailOAuthJob = { status: job.status };
    if (job.message) out.message = job.message;
    if (job.account) out.account = job.account;
    return out;
  }

  /** 测试连接时读取已完成任务里暂存的 accessToken（不消费，后续 createAccount 仍可使用） */
  peekJobAccessToken(jobId: string): string {
    this.pruneExpiredJobs();
    const job = this.jobs.get(jobId);
    if (!job) throw new HttpError(400, '登录任务不存在或已过期，请重新登录');
    if (job.status === 'pending') throw new HttpError(400, '微软登录尚未完成');
    if (job.status === 'error') throw new HttpError(400, job.message || '微软登录失败，请重试');
    if (job.consumed || !job.tokens) throw new HttpError(400, '登录凭证已被使用，请重新登录');
    return job.tokens.accessToken;
  }

  /** 新建账号时消费已完成任务里暂存的 token（一次性） */
  consumeJobTokens(jobId: string): MsOAuthTokens {
    this.pruneExpiredJobs();
    const job = this.jobs.get(jobId);
    if (!job) throw new HttpError(400, '登录任务不存在或已过期，请重新登录');
    if (job.status === 'pending') throw new HttpError(400, '微软登录尚未完成');
    if (job.status === 'error') throw new HttpError(400, job.message || '微软登录失败，请重试');
    if (job.consumed || !job.tokens) throw new HttpError(400, '登录凭证已被使用，请重新登录');
    job.consumed = true;
    const tokens = job.tokens;
    job.tokens = undefined;
    return tokens;
  }

  /** 将 access token 写入内存缓存 */
  cacheAccessToken(accountId: string, accessToken: string, expiresAt: number): void {
    this.accessTokens.set(accountId, { accessToken, expiresAt });
  }

  /** 清除某个账号的内存 access token */
  clearAccessToken(accountId: string): void {
    this.accessTokens.delete(accountId);
  }

  /** 获取可用的 access token（到期前 5 分钟自动刷新并轮换 refresh token） */
  async getAccessToken(account: ResolvedMailAccount, opts?: { forceRefresh?: boolean }): Promise<AccessTokenEntry> {
    if (!opts?.forceRefresh) {
      const cached = this.accessTokens.get(account.id);
      if (cached && this.now() < cached.expiresAt - TOKEN_REFRESH_BUFFER_MS) {
        return cached;
      }
    }

    const inflight = this.refreshing.get(account.id);
    if (inflight) return inflight;

    const p = this.refreshAccessToken(account);
    this.refreshing.set(account.id, p);
    try {
      return await p;
    } finally {
      if (this.refreshing.get(account.id) === p) {
        this.refreshing.delete(account.id);
      }
    }
  }

  private async refreshAccessToken(account: ResolvedMailAccount): Promise<AccessTokenEntry> {
    const refreshToken = account.refreshToken?.trim() ?? '';
    if (!refreshToken) {
      this.accessTokens.delete(account.id);
      await this.onNeedsReauth?.(account.id);
      throw new Error(MS_REAUTH_MESSAGE);
    }

    const proxyUrl = await this.resolveProxyFn(account.proxy);
    const { clientId, tenant } = await this.resolveMsConfig(proxyUrl);
    const tokenUrl = `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`;

    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: refreshToken,
      scope: MS_IMAP_SCOPE,
    }).toString();

    const res = await this.httpRequest(tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': USER_AGENT,
      },
      body: form,
      proxyUrl,
      timeoutMs: OAUTH_REQ_TIMEOUT_MS,
    });

    const body = parseJsonSafe(res.text);
    if (!res.ok) {
      const errCode = strOrEmpty(body.error);
      if (errCode === 'invalid_grant') {
        this.accessTokens.delete(account.id);
        await this.onNeedsReauth?.(account.id);
        throw new Error(MS_REAUTH_MESSAGE);
      }
      const detail = strOrEmpty(body.error_description) || errCode || `HTTP ${res.status}`;
      throw new Error(`刷新微软授权令牌失败：${detail}`);
    }

    const accessToken = strOrEmpty(body.access_token);
    if (!accessToken) {
      throw new Error('刷新微软授权令牌失败：响应缺少访问令牌');
    }
    const expSec = numOrDefault(body.expires_in, 3600);
    const entry: AccessTokenEntry = {
      accessToken,
      expiresAt: this.now() + expSec * 1000,
    };
    this.accessTokens.set(account.id, entry);

    const rotated = strOrEmpty(body.refresh_token);
    if (rotated) {
      await this.onRefreshTokenRotated?.(account.id, rotated);
    }
    return entry;
  }

  /** 取消所有进行中的设备码轮询并清理内存 */
  dispose(): void {
    for (const job of this.jobs.values()) {
      job.abort.abort();
    }
    this.jobs.clear();
    this.accessTokens.clear();
    this.refreshing.clear();
  }
}
