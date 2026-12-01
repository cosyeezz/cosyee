// 本机客户端管理接口（127.0.0.1:7879 /manage/v1/*）轻量客户端。
// 请求不带 Origin 头，POST 固定发 JSON 字符串 '{}'（避免分块传输）。

export const DEFAULT_MANAGE_BASE_URL = 'http://127.0.0.1:7879';
const DEFAULT_TIMEOUT_MS = 10_000;

export type ClientJobKind =
  | 'install'
  | 'update'
  | 'build'
  | 'clone'
  | 'start'
  | 'build-staged'
  | 'restart-staged';

export interface ClientJob {
  kind: ClientJobKind | string;
  state: 'running' | 'done' | 'failed';
  error: string | null;
  step?: string | null;
  startedAt?: number;
  finishedAt?: number | null;
}

export interface ClientStatusResponse {
  running?: boolean;
  busy?: boolean;
  job?: ClientJob | null;
}

export interface ClientLogResponse {
  lines: string[];
  next: number;
  job: ClientJob | null;
}

export type ManagePostResult =
  | { ok: true }
  | { ok: false; unavailable: true; error: string }
  | { ok: false; unavailable?: false; status: number; kind?: string; error: string };

export class ManageUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManageUnavailableError';
  }
}

export class ManageHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly kind?: string,
  ) {
    super(message);
    this.name = 'ManageHttpError';
  }
}

export interface ManageClientOptions {
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

async function parseJsonSafe(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const text = await res.text();
    if (!text) return null;
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function parseJob(raw: unknown): ClientJob | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.kind !== 'string' || typeof o.state !== 'string') return null;
  if (o.state !== 'running' && o.state !== 'done' && o.state !== 'failed') return null;
  return {
    kind: o.kind,
    state: o.state,
    error: typeof o.error === 'string' ? o.error : null,
    ...(typeof o.step === 'string' ? { step: o.step } : { step: null }),
    ...(typeof o.startedAt === 'number' && Number.isFinite(o.startedAt) ? { startedAt: o.startedAt } : {}),
    ...(typeof o.finishedAt === 'number' && Number.isFinite(o.finishedAt) ? { finishedAt: o.finishedAt } : {}),
  };
}

export class ManageClient {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly defaultTimeoutMs: number;

  constructor(opts: ManageClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_MANAGE_BASE_URL).replace(/\/+$/, '');
    this.fetchFn = opts.fetch ?? globalThis.fetch;
    this.defaultTimeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private async request(
    method: 'GET' | 'POST',
    endpoint: string,
    timeoutMs = this.defaultTimeoutMs,
  ): Promise<Response> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    timer.unref?.();
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (method === 'POST') headers['Content-Type'] = 'application/json';
    try {
      return await this.fetchFn(`${this.baseUrl}${endpoint}`, {
        method,
        headers,
        ...(method === 'POST' ? { body: '{}' } : {}),
        signal: ac.signal,
      });
    } catch (e) {
      const msg = ac.signal.aborted
        ? '请求本机客户端超时'
        : e instanceof Error
          ? e.message
          : String(e);
      throw new ManageUnavailableError(msg);
    } finally {
      clearTimeout(timer);
    }
  }

  async getStatus(timeoutMs?: number): Promise<ClientStatusResponse> {
    const res = await this.request('GET', '/manage/v1/status', timeoutMs);
    const data = await parseJsonSafe(res);
    if (!res.ok) {
      const errMsg = typeof data?.error === 'string' ? data.error : `客户端返回错误（HTTP ${res.status}）`;
      const kind = typeof data?.kind === 'string' ? data.kind : undefined;
      throw new ManageHttpError(res.status, errMsg, kind);
    }
    return {
      running: typeof data?.running === 'boolean' ? data.running : undefined,
      busy: typeof data?.busy === 'boolean' ? data.busy : undefined,
      job: parseJob(data?.job),
    };
  }

  async getLog(from: number, timeoutMs?: number): Promise<ClientLogResponse> {
    const safeFrom = Math.max(0, Math.floor(from));
    const res = await this.request('GET', `/manage/v1/log?from=${safeFrom}`, timeoutMs);
    const data = await parseJsonSafe(res);
    if (!res.ok) {
      const errMsg = typeof data?.error === 'string' ? data.error : `读取客户端日志失败（HTTP ${res.status}）`;
      const kind = typeof data?.kind === 'string' ? data.kind : undefined;
      throw new ManageHttpError(res.status, errMsg, kind);
    }
    const lines = Array.isArray(data?.lines)
      ? data.lines.filter((x): x is string => typeof x === 'string')
      : [];
    const next = typeof data?.next === 'number' && Number.isFinite(data.next) ? data.next : safeFrom + lines.length;
    return {
      lines,
      next,
      job: parseJob(data?.job),
    };
  }

  async postBuildStaged(timeoutMs?: number): Promise<ManagePostResult> {
    return this.postAction('/manage/v1/build-staged', timeoutMs);
  }

  async postRestartStaged(timeoutMs?: number): Promise<ManagePostResult> {
    return this.postAction('/manage/v1/restart-staged', timeoutMs);
  }

  private async postAction(endpoint: string, timeoutMs?: number): Promise<ManagePostResult> {
    let res: Response;
    try {
      res = await this.request('POST', endpoint, timeoutMs);
    } catch (e) {
      return {
        ok: false,
        unavailable: true,
        error: e instanceof Error ? e.message : String(e),
      };
    }
    const data = await parseJsonSafe(res);
    if (res.ok) return { ok: true };
    const error = typeof data?.error === 'string' && data.error.trim()
      ? data.error.trim()
      : `客户端返回错误（HTTP ${res.status}）`;
    const kind = typeof data?.kind === 'string' ? data.kind : undefined;
    return { ok: false, status: res.status, ...(kind ? { kind } : {}), error };
  }
}
