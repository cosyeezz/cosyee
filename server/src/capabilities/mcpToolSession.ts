import { ToolRoutes, type PublicTool } from './toolRoutes.js';

type Id = string | number;
interface Frame { id?: unknown; method?: unknown; params?: {requestId?: unknown; name?: unknown; arguments?: unknown; cursor?: unknown}; result?: {tools?: unknown; nextCursor?: unknown}; error?: unknown }
const validId = (id: unknown): id is Id => typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));

/** One execution-side connection. Transport retains framing, process ownership and cancellation. */
export class McpToolSession {
  private routes = new ToolRoutes<string>();
  private cursor?: string;
  private readonly pending = new Map<Id, 'list' | 'call'>();
  private readonly retired = new Set<Id>();
  private listing?: Id;

  private retire(id: Id) {
    this.pending.delete(id);
    if (this.listing === id) this.listing = undefined;
    // Cancelled requests may never answer. Retain bounded tombstones, not pending slots.
    if (this.retired.size >= 4096) throw new Error('MCP session must reconnect');
    this.retired.add(id);
  }
  private count = 0;
  constructor(private readonly allowed: (name: string) => boolean) {}

  definitions() { return this.routes.list(this.allowed); }

  private invalidate() {
    this.routes = new ToolRoutes<string>();
    this.cursor = undefined;
    this.count = 0;
  }

  /** Refusal never forwards a frame. A cancellation is not proof the original call completed. */
  request(m: Frame) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) return false;
    if (m.method === 'notifications/cancelled' && m.id === undefined) {
      const id = m.params?.requestId;
      if (!validId(id)) return false;
      if (this.pending.has(id)) this.retire(id);
      return true;
    }
    if (validId(m.id) && m.method && (this.pending.has(m.id) || this.retired.has(m.id))) return false;
    if (m.method !== 'tools/list' && m.method !== 'tools/call') return true;
    if (!validId(m.id) || this.pending.size >= 256) return false;
    if (m.method === 'tools/list') {
      if (this.listing !== undefined) return false;
      const cursor = m.params?.cursor;
      if (cursor !== undefined && (typeof cursor !== 'string' || cursor !== this.cursor)) return false;
      if (cursor === undefined) this.invalidate();
      this.listing = m.id;
      this.pending.set(m.id,'list');
    } else {
      const args = m.params?.arguments;
      if (args !== undefined && (!args || typeof args !== 'object' || Array.isArray(args))) return false;
      if (this.routes.resolve(m.params?.name, this.allowed) === undefined) return false;
      this.pending.set(m.id,'call');
    }
    return true;
  }

  response(m: Frame): 'listed' | 'failed' | undefined {
    if (!m || typeof m !== 'object' || Array.isArray(m)) throw new Error('Invalid MCP response');
    if (m.method === 'notifications/tools/list_changed') {
      if (this.listing !== undefined) this.retire(this.listing);
      this.invalidate();
    }
    if (m.method !== undefined || !validId(m.id)) return;
    if (this.retired.has(m.id)) {
      delete m.result;
      m.error ??= {code:-32800, message:'Request cancelled'};
      return;
    }
    const kind = this.pending.get(m.id);
    this.pending.delete(m.id);
    if (kind !== 'list') return;
    this.listing = undefined;
    const result = m.result;
    if (m.error || !result || !Array.isArray(result.tools)) {
      this.invalidate();
      if (result) result.tools = [];
      return 'failed';
    }
    this.count += result.tools.length;
    if (this.count > 4096) { this.invalidate(); throw new Error('Tool limit exceeded'); }
    const page = new Set<string>();
    for (const tool of result.tools) {
      const name = (tool as Partial<PublicTool> | null)?.name;
      if (typeof name !== 'string') continue;
      this.routes.add(tool.inputSchema?.type === 'object' ? tool : {name}, name);
      page.add(name);
    }
    this.cursor = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined;
    m.result = {tools:this.definitions().filter(t => page.has(t.name)), ...(this.cursor && {nextCursor:this.cursor})};
    return 'listed';
  }
}
