import { DELEGATE_HOST_TOOL_CANONICAL_NAMES } from '../../tools/registry.js';

export interface MainCallTurn {
  readonly sessionId: string;
  readonly accountId: string;
  readonly turnId: string;
  readonly generation: symbol;
  readonly turnGeneration: symbol;
}

export type MainCallProof = Readonly<MainCallTurn & {
  source: 'main'; toolUseId: string; name: string; instance: object;
}>;

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function valid(value: unknown): value is string {
  return typeof value === 'string' && !!value && value.length <= 4096 && value.trim() === value;
}
function local(value: unknown) {
  return typeof value === 'symbol' && Symbol.keyFor(value) === undefined;
}

/** 每个已核准的真实主回合独占。仅观察原 CLI 消息；MCP 请求只能匹配先前的证据。 */
export function createMainCallProof(current: () => MainCallTurn | undefined) {
  const names = new Map<string, string | null>();
  const seen = new WeakSet<AbortSignal>();
  let closed = false;
  function close() { closed = true; names.clear(); }
  function read() {
    try {
      const turn = current();
      if (!turn) return;
      const { sessionId, accountId, turnId, generation, turnGeneration } = turn;
      if (valid(sessionId) && valid(accountId) && valid(turnId) && local(generation) && local(turnGeneration)) {
        return { sessionId, accountId, turnId, generation, turnGeneration };
      }
    } catch { /* 无法确认实例 */ }
  }
  const original = read();
  function active() {
    if (closed || !original) return false;
    const live = read();
    if (!live || live.sessionId !== original.sessionId || live.accountId !== original.accountId
      || live.turnId !== original.turnId || live.generation !== original.generation
      || live.turnGeneration !== original.turnGeneration) close();
    return !closed;
  }

  function observe(msg: unknown) {
    if (!record(msg)) return;
    let blocks: unknown[];
    if (msg.type === 'stream_event' && record(msg.event) && msg.event.type === 'content_block_start') {
      blocks = [msg.event.content_block];
    } else if (msg.type === 'assistant' && record(msg.message) && Array.isArray(msg.message.content)) {
      blocks = msg.message.content;
    } else return;
    if (!active()) return;
    const main = Object.hasOwn(msg, 'parent_tool_use_id') && msg.parent_tool_use_id === null && !msg.isApiErrorMessage;
    for (const block of blocks) {
      if (!record(block) || !valid(block.id)) continue;
      const id = block.id;
      const previous = names.get(id);
      // 不淘汰子调用或冲突记录，否则同号迟到事件可能重新变成主调用。
      if (previous === undefined && names.size >= 1024) {
        close();
        return;
      }
      const name = main && block.type === 'tool_use' && valid(block.name) &&
        (/^mcp__cosyee__hub_[a-zA-Z0-9_]+$/.test(block.name) || DELEGATE_HOST_TOOL_CANONICAL_NAMES.includes(block.name))
        ? block.name.slice('mcp__cosyee__'.length) : null;
      names.set(id, previous === undefined || previous === name ? name : null);
    }
  }

  /** 在收到 mcp_message 时同步捕获。每个请求独占一个 controller，返回的读取器只在该请求作用域内使用。 */
  function bind(req: unknown, signal: AbortSignal): (() => MainCallProof | undefined) | undefined {
    if (!original || !active() || !signal || signal.aborted !== false || seen.has(signal)) return;
    seen.add(signal);
    if (!record(req) || req.server_name !== 'cosyee' || !valid(req.tool_use_id) || !record(req.message)
      || req.message.method !== 'tools/call' || req.message.id == null || !record(req.message.params)) return;
    const toolUseId = req.tool_use_id;
    const name = names.get(toolUseId);
    if (!name || name !== req.message.params.name) return;
    const proof: MainCallProof = Object.freeze({ ...original, source: 'main', toolUseId, name, instance: Object.freeze({}) });
    return () => !signal.aborted && active() && names.get(toolUseId) === name ? proof : undefined;
  }
  return { observe, bind, close };
}
