import type { EngineEvent, EngineSessionState, EngineTurn } from './contract.ts';

// 只有宿主确认消费才发布 next 用户帧；排队、撤回或驱动仅收到插话都不算本轮成员。
export function consumedSteerId(data: unknown) {
  const frame = data as { type?: string; mode?: string; id?: unknown } | null;
  return frame?.type === 'cosyee_user' && frame.mode === 'next' && typeof frame.id === 'string' ? frame.id : undefined;
}

export function turnHasMessage(turn: EngineTurn | null | undefined, id: string): boolean {
  return !!turn && (turn.messageIds.includes(id) || turn.consumedSteerIds?.includes(id) === true);
}

function upsert<T extends { requestId: string }>(items: T[], item: T): T[] {
  const next = items.slice();
  const index = items.findIndex((existing) => existing.requestId === item.requestId);
  if (index < 0) next.push(item);
  else next[index] = item;
  return next;
}

export function createEngineSessionState(initial: Partial<EngineSessionState> = {}): EngineSessionState {
  return {
    status: 'idle',
    turn: null,
    lastTurn: null,
    phase: null,
    queue: [],
    requests: [],
    background: [],
    settings: {},
    context: null,
    compaction: null,
    egress: { mode: 'direct', state: 'idle' },
    usage: [],
    ...initial,
  };
}

/** 输入按同一会话的事件顺序提供。游标、消息帧和一次性提醒由订阅者处理。 */
export function applyEngineEvent(state: EngineSessionState, event: EngineEvent): EngineSessionState {
  switch (event.kind) {
    case 'snapshot':
      return createEngineSessionState(event.data.state);
    case 'status':
      return { ...state, status: event.data.status, error: event.data.error };
    case 'turn.start':
      return {
        ...state, status: 'running', error: undefined, turn: event.data,
        phase: null, phaseToolUseId: undefined, usage: [],
      };
    case 'turn.end':
      if (!state.turn || event.turnId !== state.turn.turnId) return { ...state };
      return {
        ...state, status: 'idle', error: event.data.error, turn: null, phase: null, phaseToolUseId: undefined,
        lastTurn: { ...state.turn, ...event.data, endedAt: event.ts },
      };
    case 'phase':
      return { ...state, phase: event.data.phase, phaseToolUseId: event.data.toolUseId };
    case 'queue':
      return { ...state, queue: event.data.items };
    case 'request':
      return { ...state, requests: upsert(state.requests, event.data) };
    case 'request.closed':
      return { ...state, requests: state.requests.filter((r) => r.requestId !== event.data.requestId) };
    case 'background':
      return { ...state, background: event.data.tasks };
    case 'settings':
      return { ...state, settings: { ...state.settings, ...event.data } };
    case 'context':
      return { ...state, context: event.data };
    case 'compaction':
      return { ...state, compaction: event.data };
    case 'egress':
      return { ...state, egress: event.data };
    case 'usage':
      if (event.turnId !== undefined && event.turnId !== (state.turn ?? state.lastTurn)?.turnId) {
        return { ...state };
      }
      return { ...state, usage: upsert(state.usage, event.data) };
    case 'closed':
      return {
        ...state, status: 'exited', error: event.data.error, phase: null, phaseToolUseId: undefined, turn: null,
      };
    case 'message': {
      const id = consumedSteerId(event.data);
      const turn = state.turn;
      if (!turn || (event.turnId && event.turnId !== turn.turnId) || id === undefined || turnHasMessage(turn, id)) return { ...state };
      return { ...state, turn: { ...turn, consumedSteerIds: [...(turn.consumedSteerIds ?? []), id] } };
    }
    case 'notice':
    default:
      return { ...state };
  }
}
