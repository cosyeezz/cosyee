type Frame = Record<string, unknown>;
function record(value: unknown): Frame | undefined {
  return value && typeof value === 'object' ? value as Frame : undefined;
}
function nonempty(value: unknown): value is string {
  return typeof value === 'string' && /\S/.test(value);
}
export function localOutput(frame: Frame) {
  return frame.isApiErrorMessage || frame.isMeta || frame.isCompactSummary || frame.isReplay || frame.isSidechain
    || frame.is_error || frame.error || frame.isSynthetic || frame.parent_tool_use_id != null
    || (typeof frame.model === 'string' && frame.model.startsWith('<'));
}
function effective(value: unknown, offset = 0): boolean {
  const block = record(value);
  if (!block || localOutput(block)) return false;
  switch (block.type) {
    case 'text': case 'text_delta': {
      if (typeof block.text !== 'string' || !Number.isSafeInteger(offset) || offset < 0) return false;
      const visible = /\S/g;
      visible.lastIndex = offset;
      return visible.test(block.text);
    }
    case 'thinking': case 'thinking_delta': return nonempty(block.thinking);
    case 'tool_use': case 'server_tool_use': return nonempty(block.id) && nonempty(block.name);
    default: return false;
  }
}

/** 一轮、一个历史段。仅保存输入编号与助手开始时的输入水位，不保存模型正文。 */
export class OutputCursor {
  private readonly offered = new Set<string>();
  private readonly entered = new Map<string, number>();
  private readonly starts = new Map<string, number>();
  private sequence = 0;
  private confirmed = -1;
  private stream?: string;

  constructor(prompt: readonly string[], private readonly observe: (ids: readonly string[]) => void) {
    for (const id of prompt) this.entered.set(id, 0);
  }

  offer(id: string) { this.offered.add(id); }
  withdraw(id: string) { this.offered.delete(id); this.entered.delete(id); }

  enter(ids: readonly string[]) {
    for (const id of ids) {
      // prompt 有明确原生位置时以它为准，不再让之前开始的流确认该输入。
      if (this.entered.get(id) === 0) this.entered.delete(id);
      else if (!this.offered.delete(id)) continue;
      this.entered.set(id, ++this.sequence);
    }
  }

  start(id: string) {
    if (this.entered.size && this.sequence > this.confirmed && nonempty(id) && !this.starts.has(id)) {
      // 限制空开始或缺帧造成的滞留；缺失的开始不能用来确认插话。
      if (this.starts.size >= 256) this.starts.delete(this.starts.keys().next().value!);
      this.starts.set(id, this.sequence);
    }
  }

  message(value: unknown) {
    if (!this.entered.size) return;
    const frame = record(value);
    if (!frame || frame.parent_tool_use_id != null || frame.isSidechain) return;
    const stream = frame.type === 'stream_event';
    if (!stream && frame.type !== 'assistant') return;
    const event = stream ? record(frame.event) : undefined;
    if (event?.type === 'message_start' || event?.type === 'message_stop') this.stream = undefined;
    if (localOutput(frame)) return;
    const message = record(stream ? event?.message : frame.message);
    if (message && (localOutput(message) || (message.role !== undefined && message.role !== 'assistant'))) return;
    if (event?.type === 'message_start') {
      if (!message || message.role !== 'assistant') return;
      this.stream = nonempty(message.id) ? message.id : undefined;
    }
    const id = frame.assistant_id ?? frame.api_message_id ?? message?.id ?? (stream ? this.stream : undefined);
    // 显示流可能合并原生消息。仅 prompt 可按本轮归属兜底，插话必须命中原生开始水位。
    const start = typeof id === 'string' ? this.starts.get(id) : undefined;
    const boundary = start ?? 0;
    if (boundary <= this.confirmed || (stream && !this.stream && start === undefined)) return;
    let valid = false;
    if (event?.type === 'content_block_delta') valid = effective(event.delta);
    else if (event?.type === 'content_block_start') valid = effective(event.content_block);
    else if ((!stream || event?.type === 'message_start') && Array.isArray(message?.content)) {
      const offset = typeof frame.assistant_start === 'number' ? frame.assistant_start : 0;
      valid = message.content.some(block => effective(block, offset));
    }
    if (!valid) return;
    const ids: string[] = [];
    for (const [key, index] of this.entered) {
      if (index > boundary) break;
      ids.push(key);
      this.entered.delete(key);
    }
    this.confirmed = boundary;
    if (!this.entered.size) this.starts.clear();
    if (ids.length) this.observe(ids);
  }
}
