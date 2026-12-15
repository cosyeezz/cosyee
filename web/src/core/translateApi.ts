// 辅助模型与选中翻译接口：辅助模型统一配置读写（/api/auxiliary/config）、流式翻译（NDJSON）、删除译文。
import type { AuxiliaryModelsConfig, AuxiliaryModelsState, TranslateEvent, TranslateRequest } from '@cosyee/shared';
import { ApiError } from './api';

async function json<T>(method: 'GET' | 'POST' | 'DELETE', url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await res.json().catch(() => ({}));
  if (!res.ok) {
    const data = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    throw new ApiError(typeof data.error === 'string' ? data.error : `HTTP ${res.status}`, res.status, data);
  }
  return raw as T;
}

export const auxiliaryApi = {
  config: () => json<AuxiliaryModelsState>('GET', '/api/auxiliary/config'),
  saveConfig: (c: AuxiliaryModelsConfig) => json<AuxiliaryModelsState>('POST', '/api/auxiliary/config', c),
};

export const translateApi = {
  ...auxiliaryApi,
  remove: (sessionId: string, entryId: string) =>
    json<{ ok: true }>('DELETE', `/api/sessions/${encodeURIComponent(sessionId)}/translations/${encodeURIComponent(entryId)}`),
};

/**
 * 发起翻译，逐个回调 TranslateEvent；signal 中止即取消（服务端不保存）。
 * 网络错误或非 2xx 会转成一条 error 事件，调用方只需处理事件。
 */
export async function streamTranslate(body: TranslateRequest, onEvent: (ev: TranslateEvent) => void, signal: AbortSignal): Promise<void> {
  let res: Response;
  try {
    res = await fetch('/api/translate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
  } catch (e) {
    if (signal.aborted) return;
    onEvent({ type: 'error', message: e instanceof Error ? e.message : String(e) });
    return;
  }
  if (!res.ok || !res.body) {
    const raw = await res.json().catch(() => ({}));
    const msg = raw && typeof raw === 'object' && typeof (raw as { error?: unknown }).error === 'string'
      ? (raw as { error: string }).error
      : `HTTP ${res.status}`;
    onEvent({ type: 'error', message: msg });
    return;
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let ended = false;
  const flush = (line: string) => {
    const s = line.trim();
    if (!s) return;
    try {
      const ev = JSON.parse(s) as TranslateEvent;
      if (ev.type === 'done' || ev.type === 'error') ended = true;
      onEvent(ev);
    } catch {
      /* 忽略坏行 */
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        flush(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
    }
    flush(buf + dec.decode());
  } catch (e) {
    if (signal.aborted) return;
    if (!ended) onEvent({ type: 'error', message: e instanceof Error ? e.message : String(e) });
    return;
  }
  if (!ended && !signal.aborted) onEvent({ type: 'error', message: '翻译连接意外中断' });
}
