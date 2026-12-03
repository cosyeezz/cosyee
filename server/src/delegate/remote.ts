// 远端委派后端（跨机协同）：A 机服务端作为 WS 客户端连向 tailnet 里 B 机的 Cosyee（ws://<B>/ws），
// 复用现有 ClientMsg / ServerMsg 协议在 B 上新建或续接普通会话执行一轮，
// 把本轮推回的 Claude stream-json 事件经 ClaudeStreamTranslator 翻译成委派进度并返回最终结果。
import { randomUUID } from 'node:crypto';
import type {
  ClientMsg,
  CollabInfo,
  DelegateModelList,
  PeerOrigin,
  QueueItem,
  RunStatus,
  ServerMsg,
  SessionDetail,
} from '@cosyee/shared';
import { WebSocket, type RawData } from 'ws';
import type { Json } from '../transcript.js';
import { BackendError, type BackendResult, type BackendRunOptions, type DelegateBackend } from './backend.js';
import { ClaudeStreamTranslator, type TranslatedResult } from './claudeBackend.js';
import { ClaudeUsageAdapter } from './usage/claudeUsage.js';
import { safePush } from './usage/index.js';

export interface RemotePeerTarget {
  name: string;
  /** 形如 http://100.x.y.z:7878 */
  url: string;
}

export interface RemotePeerResolver {
  /** 不在线或未知时返回 undefined */
  resolve(machine: string): RemotePeerTarget | undefined;
  /** 本机别名 */
  selfName(): string;
}

export interface RemoteBackendOptions {
  peers: RemotePeerResolver;
  WebSocketImpl?: typeof WebSocket;
  fetchImpl?: typeof fetch;
  /** 断线重连退避序列（毫秒），超出后循环取最后一个；默认 [2000, 5000, 15000, 60000] */
  backoffMs?: number[];
  /** 连续断线累计重连时间上限（毫秒）；默认 10 分钟 */
  reconnectBudgetMs?: number;
}

const DEFAULT_BACKOFF_MS = [2_000, 5_000, 15_000, 60_000];
const DEFAULT_RECONNECT_BUDGET_MS = 10 * 60_000;
/** 重连后若 B 发了 status=idle/exited 但未紧跟 queue 帧时的兜底等待（毫秒） */
const RECONNECT_IDLE_GRACE_MS = 50;

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function toWsUrl(httpUrl: string): string {
  const base = httpUrl.replace(/\/+$/, '');
  if (/^https:\/\//i.test(base)) return base.replace(/^https:\/\//i, 'wss://') + '/ws';
  if (/^http:\/\//i.test(base)) return base.replace(/^http:\/\//i, 'ws://') + '/ws';
  if (/^wss?:\/\//i.test(base)) return base.endsWith('/ws') ? base : `${base}/ws`;
  return `ws://${base}/ws`;
}

export function formatRemotePrompt(
  selfName: string,
  prompt: string,
  origin?: { sessionId: string; title: string },
): string {
  const title = origin?.title?.trim() ?? '';
  const originPart = title ? `｜会话「${title}」` : '';
  return [
    `⟦跨机协同｜来自 ${selfName}${originPart}⟧`,
    `以下是 ${selfName} 上的 agent 发来的委派任务，不是用户本人输入。请在本机环境里处理；你这一轮的最后一条回复会自动作为结果送回对方，请在结尾给出完整结论。`,
    '---',
    prompt,
  ].join('\n');
}

function isTurnStartEvent(e: unknown, msgId: string): boolean {
  return isObj(e) && e.type === 'cosyee_user' && e.id === msgId;
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

export class RemoteBackend implements DelegateBackend {
  readonly id = 'remote';
  readonly label = '远端';
  private readonly peers: RemotePeerResolver;
  private readonly WebSocketImpl: typeof WebSocket;
  private readonly fetchImpl: typeof fetch;
  private readonly backoffMs: readonly number[];
  private readonly reconnectBudgetMs: number;

  constructor(opts: RemoteBackendOptions) {
    this.peers = opts.peers;
    this.WebSocketImpl = opts.WebSocketImpl ?? WebSocket;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.backoffMs = opts.backoffMs && opts.backoffMs.length > 0 ? [...opts.backoffMs] : DEFAULT_BACKOFF_MS;
    this.reconnectBudgetMs = opts.reconnectBudgetMs ?? DEFAULT_RECONNECT_BUDGET_MS;
  }

  available(): true {
    return true;
  }

  async models(): Promise<DelegateModelList> {
    return { models: [], current: null, at: Date.now() };
  }

  async run(o: BackendRunOptions): Promise<BackendResult> {
    const isResume = Boolean(o.sessionId);
    const machine = (isResume ? o.accountId : o.routeAccountId) ?? '';
    const target = machine ? this.peers.resolve(machine) : undefined;
    if (!target) {
      throw new BackendError(`机器 ${machine || '未知'} 不在线`, o.sessionId, machine || undefined);
    }
    if (o.signal.aborted) {
      throw new Error('已取消');
    }

    const baseUrl = target.url.replace(/\/+$/, '');
    const info = await this.fetchCollabInfo(baseUrl, machine, o.sessionId, o.signal);
    if (o.signal.aborted) {
      throw new Error('已取消');
    }

    const cwd = info.workspace;
    const config = info.defaults;
    const isNew = !o.sessionId;
    const sessionId = o.sessionId ?? randomUUID();
    try {
      o.onSession?.(sessionId, machine);
    } catch { /* 回调出错不影响执行 */ }

    const msgId = randomUUID();
    const selfName = this.peers.selfName();
    const peer: PeerOrigin = {
      machine: selfName,
      sessionId: o.origin?.sessionId ?? '',
      title: o.origin?.title ?? '',
    };
    const text = formatRemotePrompt(selfName, o.prompt, o.origin);
    const wsUrl = toWsUrl(baseUrl);

    return new Promise<BackendResult>((resolve, reject) => {
      let settled = false;
      let sentInitial = false;
      let turnStarted = false;
      let reportedModel = false;
      let awaitingReconnectSnapshot = false;
      let reconnectStatus: RunStatus | null = null;
      let fetchingDetail = false;
      let disconnectStartedAt: number | null = null;
      let reconnectAttempt = 0;

      let ws: WebSocket | null = null;
      let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
      let reconnectIdleTimer: ReturnType<typeof setTimeout> | null = null;

      let translator = new ClaudeStreamTranslator();
      const usage = o.onUsage ? new ClaudeUsageAdapter() : null;

      const clearTimers = () => {
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        if (reconnectIdleTimer) {
          clearTimeout(reconnectIdleTimer);
          reconnectIdleTimer = null;
        }
      };

      const closeSocket = (sock: WebSocket | null) => {
        if (!sock) return;
        sock.removeAllListeners('open');
        sock.removeAllListeners('message');
        sock.removeAllListeners('close');
        // 保留空 error 监听，避免 CONNECTING 态 close 抛出未捕获 error
        if (sock.listenerCount('error') === 0) {
          sock.on('error', () => { /* ignore */ });
        }
        try {
          if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
            sock.close();
          }
        } catch { /* ignore */ }
      };

      const cleanup = () => {
        o.signal.removeEventListener('abort', onAbort);
        clearTimers();
        const cur = ws;
        ws = null;
        closeSocket(cur);
      };

      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };

      const sendMsg = (sock: WebSocket, msg: ClientMsg): boolean => {
        if (sock.readyState !== WebSocket.OPEN) return false;
        try {
          sock.send(JSON.stringify(msg));
          return true;
        } catch {
          return false;
        }
      };

      const settleFromTranslatedResult = (res: TranslatedResult, toolCalls: number) => {
        if (res.isError) {
          const message = res.errorMessage || `${machine} 执行失败`;
          done(() => reject(new BackendError(message, sessionId, machine)));
          return;
        }
        done(() =>
          resolve({
            stopReason: res.stopReason,
            response: res.response,
            sessionId,
            accountId: machine,
            toolCalls,
            ...(res.usage ? { usage: res.usage } : {}),
          }),
        );
      };

      const fetchDetailFallback = async () => {
        if (settled || fetchingDetail) return;
        fetchingDetail = true;
        try {
          const detailUrl = `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/detail?cwd=${encodeURIComponent(cwd)}&full=1`;
          const res = await this.fetchImpl(detailUrl, { signal: o.signal });
          if (settled) return;
          if (!res.ok) {
            done(() => reject(new BackendError(`获取 ${machine} 会话详情失败 (HTTP ${res.status})`, sessionId, machine)));
            return;
          }
          const detail = (await res.json()) as SessionDetail;
          if (settled) return;
          const reply =
            typeof detail.lastReplyFull === 'string'
              ? detail.lastReplyFull
              : typeof detail.lastReply === 'string'
                ? detail.lastReply
                : null;
          if (reply !== null) {
            done(() =>
              resolve({
                stopReason: 'end_turn',
                response: reply,
                sessionId,
                accountId: machine,
                toolCalls: translator.toolCalls,
              }),
            );
            return;
          }
          if (translator.finalText) {
            done(() =>
              resolve({
                stopReason: 'end_turn',
                response: translator.finalText,
                sessionId,
                accountId: machine,
                toolCalls: translator.toolCalls,
              }),
            );
            return;
          }
          done(() => reject(new BackendError(`${machine} 会话已空闲，但未获取到回复结果`, sessionId, machine)));
        } catch (e) {
          if (settled) return;
          if (o.signal.aborted) {
            done(() => reject(new Error('已取消')));
            return;
          }
          done(() => reject(new BackendError(`获取 ${machine} 会话详情失败: ${errMsg(e)}`, sessionId, machine)));
        }
      };

      const evaluateReconnectSnapshot = (queueItems: QueueItem[] | null) => {
        if (settled || !awaitingReconnectSnapshot) return;
        awaitingReconnectSnapshot = false;
        if (reconnectIdleTimer) {
          clearTimeout(reconnectIdleTimer);
          reconnectIdleTimer = null;
        }
        if (turnStarted && (reconnectStatus === 'idle' || reconnectStatus === 'exited')) {
          void fetchDetailFallback();
          return;
        }
        if (!turnStarted && queueItems !== null && !queueItems.some((item) => item.id === msgId)) {
          done(() => reject(new BackendError(`机器 ${machine} 上排队中的任务已被撤回`, sessionId, machine)));
        }
      };

      const armReconnectIdleGrace = () => {
        if (settled || !awaitingReconnectSnapshot || reconnectIdleTimer) return;
        reconnectIdleTimer = setTimeout(() => {
          reconnectIdleTimer = null;
          evaluateReconnectSnapshot(null);
        }, RECONNECT_IDLE_GRACE_MS);
        reconnectIdleTimer.unref?.();
      };

      const handleLiveEvent = (ev: unknown) => {
        if (!isObj(ev)) return;
        if (ev.type === 'cosyee_user') {
          if (ev.id === msgId) {
            turnStarted = true;
          }
          return;
        }
        if (!turnStarted) return;
        // 忽略 B 上主会话的子代理事件，避免混入本轮正文与用量
        if (typeof ev.parent_tool_use_id === 'string' && ev.parent_tool_use_id) return;

        const msg = ev as Json;
        const step = translator.push(msg);
        if (step.model && !reportedModel) {
          reportedModel = true;
          try {
            o.onModel?.({ model: step.model });
          } catch { /* 展示出错不影响执行 */ }
        }
        for (const u of step.updates) {
          try {
            o.onUpdate?.(u);
          } catch { /* 展示出错不影响执行 */ }
        }
        if (usage) {
          for (const pt of safePush(usage, msg)) {
            try {
              o.onUsage?.(pt, usage.window());
            } catch { /* 展示出错不影响执行 */ }
          }
        }
        if (step.result) {
          settleFromTranslatedResult(step.result, translator.toolCalls);
        }
      };

      const handleReplay = (events: unknown[], status: RunStatus) => {
        if (awaitingReconnectSnapshot && reconnectStatus === null) {
          reconnectStatus = status;
          if (status === 'idle' || status === 'exited') armReconnectIdleGrace();
        }
        // 只在尚未发送完（不该有）或已发送后检查；初始 subscribe 时的 replay 不含 msgId，自然跳过
        const startIdx = events.findIndex((ev) => isTurnStartEvent(ev, msgId));
        if (startIdx < 0) return;

        turnStarted = true;
        // 用独立 translator 扫描本轮 replay，不向 onUpdate 转发历史更新
        const replayTranslator = new ClaudeStreamTranslator();
        for (let i = startIdx + 1; i < events.length; i += 1) {
          const ev = events[i];
          if (!isObj(ev)) continue;
          if (ev.type === 'cosyee_user') continue;
          if (typeof ev.parent_tool_use_id === 'string' && ev.parent_tool_use_id) continue;
          const step = replayTranslator.push(ev as Json);
          if (step.result) {
            settleFromTranslatedResult(step.result, replayTranslator.toolCalls);
            return;
          }
        }
        // 本轮在 B 上仍在跑：以 replay 恢复 translator 状态，后续实时事件无缝衔接
        translator = replayTranslator;
      };

      const handleMessage = (raw: RawData) => {
        if (settled) return;
        let parsed: ServerMsg;
        try {
          parsed = JSON.parse(rawDataToString(raw)) as ServerMsg;
        } catch {
          return;
        }
        if (!isObj(parsed)) return;
        if ('sessionId' in parsed && parsed.sessionId !== sessionId) return;

        switch (parsed.t) {
          case 'event':
            handleLiveEvent(parsed.e);
            break;
          case 'replay':
            if (Array.isArray(parsed.events)) {
              handleReplay(parsed.events, parsed.status);
            }
            break;
          case 'status':
            if (awaitingReconnectSnapshot) {
              reconnectStatus = parsed.status;
              if (parsed.status === 'idle' || parsed.status === 'exited') {
                armReconnectIdleGrace();
              }
            } else if (parsed.status === 'exited' && turnStarted && parsed.error) {
              done(() => reject(new BackendError(parsed.error!, sessionId, machine)));
            }
            break;
          case 'queue':
            if (awaitingReconnectSnapshot) {
              evaluateReconnectSnapshot(Array.isArray(parsed.items) ? parsed.items : []);
            }
            break;
          default:
            break;
        }
      };

      const scheduleReconnect = () => {
        if (settled) return;
        const now = Date.now();
        if (disconnectStartedAt === null) disconnectStartedAt = now;
        const elapsed = now - disconnectStartedAt;
        if (elapsed >= this.reconnectBudgetMs) {
          done(() => reject(new BackendError(`与 ${machine} 的连接中断`, sessionId, machine)));
          return;
        }
        const rawDelay = this.backoffMs[Math.min(reconnectAttempt, this.backoffMs.length - 1)] ?? 60_000;
        reconnectAttempt += 1;
        const delay = Math.min(rawDelay, Math.max(0, this.reconnectBudgetMs - elapsed));
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          if (!settled) connect();
        }, delay);
        reconnectTimer.unref?.();
      };

      const connect = () => {
        if (settled) return;
        let sock: WebSocket;
        try {
          sock = new this.WebSocketImpl(wsUrl);
        } catch {
          scheduleReconnect();
          return;
        }
        ws = sock;

        sock.on('error', () => {
          // ws 在 error 后总会触发 close，这里吞掉防止未捕获异常
        });

        sock.on('open', () => {
          if (settled || ws !== sock) {
            closeSocket(sock);
            return;
          }
          disconnectStartedAt = null;
          reconnectAttempt = 0;

          if (!sentInitial) {
            sendMsg(sock, { t: 'subscribe', sessionId });
            sendMsg(sock, {
              t: 'send',
              sessionId,
              cwd,
              isNew,
              config,
              id: msgId,
              mode: 'later',
              peer,
              text,
            });
            sentInitial = true;
          } else {
            awaitingReconnectSnapshot = true;
            reconnectStatus = null;
            sendMsg(sock, { t: 'subscribe', sessionId });
          }
        });

        sock.on('message', (data: RawData) => {
          if (ws !== sock) return;
          handleMessage(data);
        });

        sock.on('close', () => {
          if (ws === sock) ws = null;
          if (settled) return;
          if (reconnectIdleTimer) {
            clearTimeout(reconnectIdleTimer);
            reconnectIdleTimer = null;
          }
          awaitingReconnectSnapshot = false;
          scheduleReconnect();
        });
      };

      const onAbort = () => {
        if (settled) return;
        const cur = ws;
        if (cur && cur.readyState === WebSocket.OPEN && sentInitial) {
          if (turnStarted) {
            sendMsg(cur, { t: 'interrupt', sessionId });
          } else {
            sendMsg(cur, { t: 'queue.cancel', sessionId, id: msgId });
          }
        }
        done(() => reject(new Error('已取消')));
      };

      o.signal.addEventListener('abort', onAbort, { once: true });
      connect();
    });
  }

  private async fetchCollabInfo(
    baseUrl: string,
    machine: string,
    sessionId: string | undefined,
    signal: AbortSignal,
  ): Promise<CollabInfo> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${baseUrl}/api/collab/info`, { signal });
    } catch (e) {
      if (signal.aborted) throw new Error('已取消');
      throw new BackendError(`无法连接机器 ${machine}: ${errMsg(e)}`, sessionId, machine);
    }
    if (!res.ok) {
      throw new BackendError(`机器 ${machine} 不可协同 (HTTP ${res.status})`, sessionId, machine);
    }
    let data: unknown;
    try {
      data = await res.json();
    } catch (e) {
      throw new BackendError(`机器 ${machine} 协同信息格式错误: ${errMsg(e)}`, sessionId, machine);
    }
    if (!isObj(data) || typeof data.workspace !== 'string' || !isObj(data.defaults)) {
      throw new BackendError(`机器 ${machine} 协同信息缺少必要字段`, sessionId, machine);
    }
    return data as unknown as CollabInfo;
  }
}
