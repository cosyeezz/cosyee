// 用 CDP 在内置浏览器里开临时后台标签：被动读取页面内容与网络响应，不切换用户当前活动标签。
// 模块级互斥锁保证同一时刻只有一个后台标签任务在运行（其余排队）。
import { WebSocket } from 'ws';

export interface CapturedResponse {
  url: string;
  status: number;
  mimeType: string;
  body: string;
}

export interface BackgroundTab {
  evaluate<T>(js: string): Promise<T>;
  responses(match: RegExp): Promise<CapturedResponse[]>;
  waitForResponse(match: RegExp, timeoutMs: number): Promise<CapturedResponse | null>;
  url(): Promise<string>;
  status(): number | null;
}

export class HiddenTabUnavailable extends Error {
  constructor() {
    super('无法在当前浏览器中静默检查，请打开对应身份并确认 Chrome 支持隐藏页后重试');
  }
}

export interface BackgroundTabOptions {
  /** 登录核验专用，无法确认隐藏能力时禁止回退到普通页。 */
  hidden?: boolean;
  signal?: AbortSignal;
  /** 全程超时，默认 60000ms */
  timeoutMs?: number;
  /** 加载后随机停留区间，默认 [3000, 6000]ms */
  dwellMs?: [number, number];
  random?: () => number;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const LOAD_WAIT_MS = 25_000;
const CLOSE_TARGET_TIMEOUT_MS = 3_000;
const DEFAULT_DWELL_MS: [number, number] = [3_000, 6_000];
const WS_MAX_PAYLOAD = 32 * 1024 * 1024;

/** 正在使用的后台标签 targetId（供推流 / 活动页查询排除） */
const backgroundTargets = new Map<string, Set<string>>();
const normalizeCdpUrl = (url: string): string => url.trim();

export function isBackgroundTarget(targetId: string, cdpUrl?: string): boolean {
  if (cdpUrl !== undefined) return backgroundTargets.get(normalizeCdpUrl(cdpUrl))?.has(targetId) ?? false;
  for (const targets of backgroundTargets.values()) if (targets.has(targetId)) return true;
  return false;
}

export function hasBackgroundTargets(cdpUrl?: string): boolean {
  if (cdpUrl !== undefined) return (backgroundTargets.get(normalizeCdpUrl(cdpUrl))?.size ?? 0) > 0;
  for (const targets of backgroundTargets.values()) if (targets.size) return true;
  return false;
}

export function listBackgroundTargetIds(cdpUrl?: string): string[] {
  if (cdpUrl !== undefined) return [...(backgroundTargets.get(normalizeCdpUrl(cdpUrl)) ?? [])];
  const out = new Set<string>();
  for (const targets of backgroundTargets.values()) for (const id of targets) out.add(id);
  return [...out];
}

/** 模块级互斥锁：同一时刻只有一个 withBackgroundTab 在跑 */
const lockTails = new Map<string, Promise<void>>();

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  const e = new Error(typeof reason === 'string' && reason ? reason : '操作已取消');
  e.name = 'AbortError';
  return e;
}

async function acquireLock(cdpUrl: string, signal?: AbortSignal): Promise<() => void> {
  const key = normalizeCdpUrl(cdpUrl);
  if (signal?.aborted) throw toAbortError(signal.reason);
  const prev = lockTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  lockTails.set(key, new Promise<void>((r) => { release = r; }));
  if (!signal) {
    await prev;
    return release;
  }
  let onAbort: (() => void) | null = null;
  try {
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(toAbortError(signal.reason));
      onAbort = () => reject(toAbortError(signal.reason));
      signal.addEventListener('abort', onAbort, { once: true });
      void prev.then(resolve, resolve);
    });
  } catch (e) {
    // 排队期间取消：等前一个结束后立刻放行下一个，不阻塞队列
    void prev.then(release, release);
    throw e;
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
  return release;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal.aborted) return Promise.reject(toAbortError(signal.reason));
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(toAbortError(signal.reason));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function safeRegExp(re: RegExp): RegExp {
  const flags = re.flags.replace(/[gy]/g, '');
  return flags === re.flags ? re : new RegExp(re.source, flags);
}

interface CdpMessage {
  id?: unknown;
  method?: unknown;
  params?: Record<string, unknown>;
  sessionId?: unknown;
  result?: Record<string, unknown>;
  error?: { message?: unknown; code?: unknown };
}

/** 浏览器级单次 CDP 调用（如 Storage.getCookies、Browser.getVersion） */
export function cdpCall<T = Record<string, unknown>>(
  cdpUrl: string,
  method: string,
  params?: Record<string, unknown>,
  timeoutMs = 10_000,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const ws = new WebSocket(cdpUrl, { perMessageDeflate: false, maxPayload: WS_MAX_PAYLOAD });
    const finish = (err: Error | null, value?: T): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ws.removeAllListeners('message');
      ws.on('error', () => { /* 关闭中忽略 */ });
      if (ws.readyState === WebSocket.OPEN) ws.close();
      else ws.terminate();
      if (err) reject(err);
      else resolve(value as T);
    };
    const timer = setTimeout(() => finish(new Error(`CDP ${method} 超时`)), timeoutMs);
    ws.on('error', (e) => finish(e instanceof Error ? e : new Error(String(e))));
    ws.on('close', () => finish(new Error(`CDP 连接已关闭（${method}）`)));
    ws.on('open', () => {
      ws.send(JSON.stringify({ id: 1, method, ...(params ? { params } : {}) }));
    });
    ws.on('message', (data) => {
      let m: CdpMessage;
      try {
        m = JSON.parse(String(data)) as CdpMessage;
      } catch {
        return;
      }
      if (m.id !== 1) return;
      if (m.error) {
        const msg = typeof m.error.message === 'string' ? m.error.message : `CDP ${method} 失败`;
        return finish(new Error(msg));
      }
      finish(null, (m.result ?? {}) as T);
    });
  });
}

interface NetworkEntry {
  requestId: string;
  frameId: string;
  type: string;
  url: string;
  status: number;
  mimeType: string;
  finished: boolean;
  failed: boolean;
  body?: string;
}

// 旧版 CDP 可能静默忽略未知参数，必须先问当前实例，不能按客户端协议版本猜测。
async function requireHiddenTarget(cdpUrl: string, signal: AbortSignal): Promise<void> {
  const endpoint = new URL('/json/protocol', cdpUrl);
  endpoint.protocol = endpoint.protocol === 'wss:' ? 'https:' : 'http:';
  const response = await fetch(endpoint, {
    redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
  });
  if (!response.ok) throw new HiddenTabUnavailable();
  const protocol = await response.json() as {
    domains: { domain: string; commands: { name: string; parameters: { name: string; type: string }[] }[] }[];
  };
  const create = protocol.domains.find(d => d.domain === 'Target')?.commands.find(c => c.name === 'createTarget');
  if (!create?.parameters.some(p => p.name === 'hidden' && p.type === 'boolean')) throw new HiddenTabUnavailable();
}

export async function withBackgroundTab<T>(
  cdpUrl: string,
  url: string,
  fn: (tab: BackgroundTab) => Promise<T>,
  o?: BackgroundTabOptions,
): Promise<T> {
  const release = await acquireLock(cdpUrl, o?.signal);
  const timeoutMs = o?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const ac = new AbortController();
  const onOuterAbort = (): void => ac.abort(toAbortError(o?.signal?.reason));
  if (o?.signal) {
    if (o.signal.aborted) {
      release();
      throw toAbortError(o.signal.reason);
    }
    o.signal.addEventListener('abort', onOuterAbort, { once: true });
  }
  const totalTimer = setTimeout(() => {
    ac.abort(new Error(`后台标签操作超时（${timeoutMs}ms）`));
  }, timeoutMs);

  let ws: WebSocket | null = null;
  let targetId: string | null = null;
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; ignoreAbort?: boolean }>();

  const rejectPending = (err: Error, includeIgnoreAbort = false): void => {
    for (const [id, p] of pending) {
      if (!includeIgnoreAbort && p.ignoreAbort) continue;
      pending.delete(id);
      p.reject(err);
    }
  };

  const sendRaw = (
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    opts?: { ignoreAbort?: boolean; timeoutMs?: number },
  ): Promise<Record<string, unknown>> => {
    if (!opts?.ignoreAbort && ac.signal.aborted) return Promise.reject(toAbortError(ac.signal.reason));
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('CDP 连接未就绪'));
    const id = nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      const entry = {
        ignoreAbort: opts?.ignoreAbort,
        resolve: (v: Record<string, unknown>) => {
          if (timer) clearTimeout(timer);
          resolve(v);
        },
        reject: (e: Error) => {
          if (timer) clearTimeout(timer);
          reject(e);
        },
      };
      if (opts?.timeoutMs) {
        timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP ${method} 超时`));
        }, opts.timeoutMs);
      }
      pending.set(id, entry);
      try {
        ws!.send(JSON.stringify({ id, method, ...(params ? { params } : {}), ...(sessionId ? { sessionId } : {}) }));
      } catch (e) {
        pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  };

  const onInternalAbort = (): void => {
    rejectPending(toAbortError(ac.signal.reason));
  };
  ac.signal.addEventListener('abort', onInternalAbort, { once: true });

  let ready = false;
  try {
    if (o?.hidden) await requireHiddenTarget(cdpUrl, ac.signal);
    // 1. 建立浏览器级 CDP WebSocket 连接
    const socket = new WebSocket(cdpUrl, { perMessageDeflate: false, maxPayload: WS_MAX_PAYLOAD });
    ws = socket;

    let sessionId: string | null = null;
    let mainFrameId: string | null = null;
    let mainStatus: number | null = null;
    let loadFired = false;
    const loadWaiters: Array<() => void> = [];
    const entries: NetworkEntry[] = [];
    const byRequestId = new Map<string, NetworkEntry>();
    const responseWaiters = new Set<{ re: RegExp; resolve: (e: NetworkEntry) => void }>();

    await new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        ac.signal.removeEventListener('abort', onAbort);
        socket.removeListener('open', onOpen);
        socket.removeListener('error', onErr);
        socket.removeListener('close', onClose);
      };
      const onAbort = (): void => {
        cleanup();
        reject(toAbortError(ac.signal.reason));
      };
      const onOpen = (): void => {
        cleanup();
        resolve();
      };
      const onErr = (e: Error): void => {
        cleanup();
        reject(e);
      };
      const onClose = (): void => {
        cleanup();
        reject(new Error('CDP 连接在打开前关闭'));
      };
      if (ac.signal.aborted) return reject(toAbortError(ac.signal.reason));
      ac.signal.addEventListener('abort', onAbort, { once: true });
      socket.once('open', onOpen);
      socket.once('error', onErr);
      socket.once('close', onClose);
    });

    socket.on('error', (e) => rejectPending(e instanceof Error ? e : new Error(String(e)), true));
    socket.on('close', () => {
      const error = new Error('CDP 连接已断开');
      rejectPending(error, true);
      if (o?.hidden) ac.abort(error);
    });
    socket.on('message', (data) => {
      let m: CdpMessage;
      try {
        m = JSON.parse(String(data)) as CdpMessage;
      } catch {
        return;
      }
      if (typeof m.id === 'number') {
        const p = pending.get(m.id);
        if (!p) return;
        pending.delete(m.id);
        if (m.error) {
          const msg = typeof m.error.message === 'string' ? m.error.message : 'CDP 命令失败';
          p.reject(new Error(msg));
        } else {
          p.resolve(m.result ?? {});
        }
        return;
      }
      // 事件：只处理当前后台标签 session 的事件
      if (!sessionId || m.sessionId !== sessionId || typeof m.method !== 'string') return;
      const params = m.params ?? {};
      if (m.method === 'Page.loadEventFired') {
        loadFired = true;
        while (loadWaiters.length) loadWaiters.shift()!();
      } else if (m.method === 'Network.responseReceived') {
        const requestId = typeof params.requestId === 'string' ? params.requestId : '';
        const resp = (params.response && typeof params.response === 'object' ? params.response : {}) as Record<string, unknown>;
        const respUrl = typeof resp.url === 'string' ? resp.url : '';
        const status = typeof resp.status === 'number' ? resp.status : 0;
        const mimeType = typeof resp.mimeType === 'string' ? resp.mimeType : '';
        const type = typeof params.type === 'string' ? params.type : '';
        const frameId = typeof params.frameId === 'string' ? params.frameId : '';
        if (requestId) {
          const entry: NetworkEntry = { requestId, frameId, type, url: respUrl, status, mimeType, finished: false, failed: false };
          entries.push(entry);
          byRequestId.set(requestId, entry);
          if (type === 'Document' && (!mainFrameId || frameId === mainFrameId)) {
            mainStatus = status;
          }
        }
      } else if (m.method === 'Network.loadingFinished') {
        const requestId = typeof params.requestId === 'string' ? params.requestId : '';
        const entry = byRequestId.get(requestId);
        if (entry) {
          entry.finished = true;
          for (const w of [...responseWaiters]) {
            if (w.re.test(entry.url)) {
              responseWaiters.delete(w);
              w.resolve(entry);
            }
          }
        }
      } else if (m.method === 'Network.loadingFailed') {
        const requestId = typeof params.requestId === 'string' ? params.requestId : '';
        const entry = byRequestId.get(requestId);
        if (entry) entry.failed = true;
      }
    });

    // 2. 登录检查使用随本次 CDP 连接销毁的隐藏页，其余调用保持原有独立窗口。
    const created = await sendRaw('Target.createTarget', {
      url: 'about:blank', background: true, ...(o?.hidden ? { hidden: true } : { newWindow: true }),
    });
    if (typeof created.targetId !== 'string' || !created.targetId) {
      throw new Error('Target.createTarget 未返回 targetId');
    }
    targetId = created.targetId;
    const key = normalizeCdpUrl(cdpUrl);
    const bucket = backgroundTargets.get(key) ?? new Set<string>();
    bucket.add(targetId);
    backgroundTargets.set(key, bucket);

    if (o?.hidden) {
      // 即使协议声明支持，也只在 Chrome 明确报告目标没有窗口后才访问站点。
      const windowless = await sendRaw('Browser.getWindowForTarget', { targetId }).then(
        () => false, (err: Error) => err.message === 'Browser window not found',
      );
      if (!windowless) throw new HiddenTabUnavailable();
    }

    // 3. Attach 并启用 Network / Page / Runtime
    const attached = await sendRaw('Target.attachToTarget', { targetId, flatten: true });
    if (typeof attached.sessionId !== 'string' || !attached.sessionId) {
      throw new Error('Target.attachToTarget 未返回 sessionId');
    }
    sessionId = attached.sessionId;
    const sendSession = (method: string, params?: Record<string, unknown>) => sendRaw(method, params, sessionId!);

    await sendSession('Network.enable');
    await sendSession('Page.enable');

    ready = true;
    // 4. 导航并等待 loadEventFired（最多 25 秒后继续）
    const nav = await sendSession('Page.navigate', { url });
    if (typeof nav.errorText === 'string' && nav.errorText) {
      throw new Error(`页面导航失败：${nav.errorText}`);
    }
    if (typeof nav.frameId === 'string' && nav.frameId) {
      mainFrameId = nav.frameId;
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i]!;
        if (e.type === 'Document' && e.frameId === mainFrameId) {
          mainStatus = e.status;
          break;
        }
      }
    }

    if (!loadFired) {
      await new Promise<void>((resolve, reject) => {
        if (loadFired) return resolve();
        if (ac.signal.aborted) return reject(toAbortError(ac.signal.reason));
        const done = (): void => {
          clearTimeout(timer);
          ac.signal.removeEventListener('abort', onAbort);
          const idx = loadWaiters.indexOf(onLoad);
          if (idx >= 0) loadWaiters.splice(idx, 1);
        };
        const onLoad = (): void => {
          done();
          resolve();
        };
        const onAbort = (): void => {
          done();
          reject(toAbortError(ac.signal.reason));
        };
        const timer = setTimeout(() => {
          done();
          resolve();
        }, LOAD_WAIT_MS);
        loadWaiters.push(onLoad);
        ac.signal.addEventListener('abort', onAbort, { once: true });
      });
    }

    // 5. 加载后随机停留
    const [lo, hi] = o?.dwellMs ?? DEFAULT_DWELL_MS;
    const rand = Math.min(1, Math.max(0, (o?.random ?? Math.random)()));
    const dwell = Math.max(0, Math.round(lo + rand * Math.max(0, hi - lo)));
    if (dwell > 0) await sleepAbortable(dwell, ac.signal);

    // 6. 构造 BackgroundTab 实例
    const fetchBody = async (entry: NetworkEntry): Promise<CapturedResponse> => {
      if (entry.body === undefined) {
        try {
          const r = await sendSession('Network.getResponseBody', { requestId: entry.requestId });
          const raw = typeof r.body === 'string' ? r.body : '';
          entry.body = r.base64Encoded === true ? Buffer.from(raw, 'base64').toString('utf8') : raw;
        } catch {
          entry.body = '';
        }
      }
      return { url: entry.url, status: entry.status, mimeType: entry.mimeType, body: entry.body };
    };

    const tab: BackgroundTab = {
      async evaluate<R>(js: string): Promise<R> {
        const r = await sendSession('Runtime.evaluate', {
          expression: js,
          awaitPromise: true,
          returnByValue: true,
        });
        const ex = r.exceptionDetails as { text?: unknown; exception?: { description?: unknown; value?: unknown } } | undefined;
        if (ex) {
          const desc = typeof ex.exception?.description === 'string'
            ? ex.exception.description
            : typeof ex.exception?.value === 'string'
              ? ex.exception.value
              : typeof ex.text === 'string'
                ? ex.text
                : 'Runtime.evaluate 执行异常';
          throw new Error(desc);
        }
        const res = r.result as { value?: unknown } | undefined;
        return res?.value as R;
      },

      async responses(match: RegExp): Promise<CapturedResponse[]> {
        const re = safeRegExp(match);
        const matched = entries.filter((e) => !e.failed && re.test(e.url));
        const out: CapturedResponse[] = [];
        for (const e of matched) out.push(await fetchBody(e));
        return out;
      },

      async waitForResponse(match: RegExp, waitMs: number): Promise<CapturedResponse | null> {
        if (ac.signal.aborted) throw toAbortError(ac.signal.reason);
        const re = safeRegExp(match);
        const existingFinished = entries.find((e) => !e.failed && e.finished && re.test(e.url));
        if (existingFinished) return fetchBody(existingFinished);
        if (waitMs <= 0) {
          const existing = entries.find((e) => !e.failed && re.test(e.url));
          return existing ? fetchBody(existing) : null;
        }
        const entry = await new Promise<NetworkEntry | null>((resolve, reject) => {
          const waiter = {
            re,
            resolve: (e: NetworkEntry) => {
              cleanup();
              resolve(e);
            },
          };
          const cleanup = (): void => {
            clearTimeout(timer);
            responseWaiters.delete(waiter);
            ac.signal.removeEventListener('abort', onAbort);
          };
          const onAbort = (): void => {
            cleanup();
            reject(toAbortError(ac.signal.reason));
          };
          const timer = setTimeout(() => {
            cleanup();
            // 若期间已收到 responseReceived 但未发 loadingFinished，仍尝试取一次 body
            const fallback = entries.find((e) => !e.failed && re.test(e.url)) ?? null;
            resolve(fallback);
          }, waitMs);
          responseWaiters.add(waiter);
          ac.signal.addEventListener('abort', onAbort, { once: true });
        });
        return entry ? fetchBody(entry) : null;
      },

      async url(): Promise<string> {
        const u = await tab.evaluate<string>('window.location.href');
        return typeof u === 'string' ? u : '';
      },

      status(): number | null {
        return mainStatus;
      },
    };

    // 7. 执行用户回调（同时监听总超时与外部取消）
    const abortPromise = new Promise<never>((_, reject) => {
      if (ac.signal.aborted) return reject(toAbortError(ac.signal.reason));
      ac.signal.addEventListener('abort', () => reject(toAbortError(ac.signal.reason)), { once: true });
    });
    return await Promise.race([fn(tab), abortPromise]);
  } catch (error) {
    if (o?.hidden && !o.signal?.aborted && (!ready || ws?.readyState !== WebSocket.OPEN)) {
      throw new HiddenTabUnavailable();
    }
    throw error;
  } finally {
    clearTimeout(totalTimer);
    if (o?.signal) o.signal.removeEventListener('abort', onOuterAbort);
    ac.signal.removeEventListener('abort', onInternalAbort);

    if (targetId) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        await sendRaw('Target.closeTarget', { targetId }, undefined, {
          ignoreAbort: true,
          timeoutMs: CLOSE_TARGET_TIMEOUT_MS,
        }).catch(() => { /* 关闭阶段忽略 */ });
      }
      const key = normalizeCdpUrl(cdpUrl);
      const bucket = backgroundTargets.get(key);
      bucket?.delete(targetId);
      if (bucket && bucket.size === 0) backgroundTargets.delete(key);
    }

    if (ws) {
      ws.removeAllListeners('message');
      ws.on('error', () => { /* 关闭阶段忽略 */ });
      if (ws.readyState === WebSocket.OPEN) ws.close();
      else ws.terminate();
    }
    release();
  }
}
