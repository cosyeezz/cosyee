import { randomUUID } from 'node:crypto';
import type { EngineContent, EngineSessionInfo } from '@cosyee/shared';
import { EngineFault, fault, type EngineRegistry } from '../contract.js';
import { openSession, type NewSession } from './session.js';
import { assistantText, runTurn, type TurnOptions } from './turn.js';

export type OneShotTarget = Pick<NewSession, 'type' | 'machine' | 'accountId' | 'model' | 'effort'>;

export interface OneShotRequest extends TurnOptions {
  cwd: string;
  systemPrompt?: string;
  content: EngineContent[];
  timeoutMs?: number;
  /** 调用方给出准许尝试的路线，已选定的账号逐个显式传入。 */
  routes: readonly OneShotTarget[];
  onSession?: (info: EngineSessionInfo) => void;
  onDelta?: (text: string) => void;
}

/** 只竞速启动，不把 send 排到尚未完成的 warm 后面。取消后仍接收迟到的启动错误。 */
export function waitForReady(ready: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(new Error('已取消'));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    ready.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export async function oneShot(registry: EngineRegistry, request: OneShotRequest) {
  const { cwd, content, systemPrompt, timeoutMs, onSession, onEvent, onDelta } = request;
  const timeout = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
  const signal = timeout && request.signal ? AbortSignal.any([timeout, request.signal]) : timeout ?? request.signal;
  let emitted = false;
  let failure = fault('ENGINE_UNAVAILABLE', '没有可用的辅助路线');
  for (const route of request.routes) {
    try {
      signal?.throwIfAborted();
      const binding = await openSession(registry, { ...route, cwd, systemPrompt }, 'oneshot');
      let warming: Promise<void> | undefined;
      try {
        onSession?.(binding.info);
        if (signal) {
          signal.throwIfAborted();
          warming = binding.session.warm();
          await waitForReady(warming, signal);
          warming = undefined;
          // runTurn 入口会在 send 前再次检查 signal。
        }
        let text = '';
        let streamed = false;
        let fullText: string | undefined;
        const emit = (part: string) => {
          if (!part) return;
          emitted = true;
          text += part;
          onDelta?.(part);
        };
        const end = await runTurn(binding, {
          messageId: randomUUID(), content, source: 'system',
        }, {
          signal,
          onEvent(event) {
            onEvent?.(event);
            if (event.kind !== 'message') return;
            const chunk = assistantText(event.data);
            if (!chunk) return;
            if (chunk.delta) {
              if (fullText !== undefined) return;
              if (chunk.text) {
                streamed = true;
                emit(chunk.text);
              }
            } else {
              if (fullText !== undefined) return;
              fullText = chunk.text;
              if (!streamed) {
                emit(chunk.text);
              } else if (chunk.text.startsWith(text)) {
                // 完整帧已覆盖已流出的前缀，只补发剩余后缀，避免重复输出。
                emit(chunk.text.slice(text.length));
              }
              // 与已输出增量不是前缀关系时无法撤回已发送内容：不追加完整帧，最终以首个完整帧为准。
            }
          },
        });
        if (end.error) throw new EngineFault(end.error);
        if (end.outcome !== 'ok') throw fault('CANCELLED', '辅助请求未完成');
        const finalText = end.text ? end.text : fullText ?? text;
        if (!emitted && finalText) emit(finalText);
        return { info: binding.info, text: finalText, turnId: end.turnId };
      } finally {
        if (warming && signal?.aborted) {
          // start 无法中断。无论它最终成功还是失败，都在后台释放这个临时会话。
          void warming.finally(() => binding.session.close()).catch(() => {});
        } else {
          await binding.session.close();
        }
      }
    } catch (e) {
      request.signal?.throwIfAborted();
      if (timeout?.aborted) throw fault('TIMEOUT', '辅助请求超时');
      if (emitted || !(e instanceof EngineFault)
        || ['EGRESS_BLOCKED', 'TRANSPORT_LOST', 'CANCELLED'].includes(e.code)) throw e;
      failure = e;
    }
  }
  throw failure;
}
