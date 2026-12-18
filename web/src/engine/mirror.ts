import {
  applyEngineEvent, createEngineSessionState,
  type EngineEvent, type EngineEventKind, type EngineSessionState, type EventCursor,
} from '@cosyee/shared';

const foldable: Record<Exclude<EngineEventKind, 'message' | 'notice'>, true> = {
  snapshot: true, status: true, 'turn.start': true, 'turn.end': true, phase: true, queue: true,
  request: true, 'request.closed': true, background: true, settings: true, context: true,
  compaction: true, egress: true, usage: true, closed: true,
};
const foldableKinds = new Set<string>(Object.keys(foldable));

/** 由已有 WebSocket 桥提供。after 缺省时先发快照，注销后不得再转发上一次订阅的事件。 */
export type SubscribeEngine = (
  sessionId: string, after: EventCursor | undefined, receive: (event: EngineEvent) => void,
) => () => void;

/**
 * 每台机器的每个已打开会话持一份。断线只断开订阅，重连用原 mirror 再 connect。
 * 首次订阅不能拿 info.lastSeq 冒充游标，只有折叠过对应状态才可续传。
 */
export function createEngineMirror(sessionId: string, onEvent?: (event: EngineEvent) => void) {
  let state = createEngineSessionState();
  let cursor: EventCursor | undefined;
  let disconnect: (() => void) | undefined;
  const listeners = new Set<() => void>();

  function connect(subscribe: SubscribeEngine) {
    disconnect?.();
    let active = true;
    let dispose: (() => void) | undefined;
    let generation = 0;

    function stop() {
      if (!active) return;
      active = false;
      dispose?.();
    }
    disconnect = stop;

    function start() {
      if (!active) return;
      const current = ++generation;
      dispose?.();
      dispose = undefined;
      const unsubscribe = subscribe(sessionId, cursor, (event) => {
        if (!active || current !== generation || event.sessionId !== sessionId || event.v !== 1) return;
        if (cursor && cursor.epoch === event.epoch && event.seq <= cursor.seq) return;
        if (event.kind !== 'snapshot') {
          if (!cursor) return; // 等待初始快照
          if (cursor.epoch !== event.epoch || event.seq !== cursor.seq + 1) {
            // 缺号从最后连续位置补发；换代必须重取快照。使旧回调立即失效。
            if (cursor.epoch !== event.epoch) cursor = undefined;
            generation++;
            queueMicrotask(start);
            return;
          }
        }
        cursor = { epoch: event.epoch, seq: event.seq };
        // 高频渲染帧只转交现有 reducer；不复制帧列表，也不让状态订阅者逐帧重绘。
        // EngineUsage.turnId 指明迟到用量所属回合，折叠时优先于事件外壳的当前回合号。
        const folded = event.kind === 'usage' && event.data.turnId !== undefined
          ? { ...event, turnId: event.data.turnId }
          : event;
        if (foldableKinds.has(event.kind)) {
          state = applyEngineEvent(state, folded);
          for (const notify of listeners) notify();
        }
        onEvent?.(event);
      });
      if (active && current === generation) dispose = unsubscribe;
      else unsubscribe();
    }
    start();
    return stop;
  }

  return {
    sessionId,
    connect,
    getCursor: () => cursor,
    getSnapshot: (): EngineSessionState => state,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
  };
}

export type EngineMirror = ReturnType<typeof createEngineMirror>;
