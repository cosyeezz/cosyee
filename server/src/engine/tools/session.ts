import { randomUUID } from 'node:crypto';
import { beginSpan } from '../../observability/host.js';
import {
  canonicalCosyeeToolName, isHostBlockedTool, isLockedTool,
  type EngineToolActivity, type EngineToolMode, type EngineToolPermission,
  type EngineToolStatus, type PermissionMode, type ToolDriverCapabilities, type ToolPolicy,
} from '@cosyee/shared';
import { fault, type CosyeeToolResult, type CosyeeToolSpec } from '../contract.js';
import { toolAllowed } from '../resources/tools.js';

export interface ToolScope {
  engine: 'claude' | 'pi';
  sessionId: string;
  accountId: string;
  cwd: string;
}

/** 只有宿主能赋予 read/control。外部服务自报的只读提示不构成授权。 */
export interface ToolDefinition extends CosyeeToolSpec {
  source: EngineToolStatus['source'];
  server?: string;
  mode: EngineToolMode;
  permission: EngineToolPermission;
  mainOnly?: boolean;
}

export interface ToolAccess extends ToolScope {
  policy: ToolPolicy;
  subagent?: boolean;
  removedServers?: readonly string[];
  permissionMode?: PermissionMode;
}

export interface ToolReceipt {
  registered?: ReadonlySet<string>;
  visible?: ReadonlySet<string>;
}

export interface ToolInvocation {
  id: string;
  toolUseId?: string;
  turnId?: string;
  subagent?: boolean;
  signal?: AbortSignal;
}

export interface ToolSessionOptions {
  scope: ToolScope;
  driver?: ToolDriverCapabilities;
  /** 每次发现和执行前读当前归属与授权，不能从模型输入恢复。 */
  current(): ToolAccess | undefined;
  activity?(event: EngineToolActivity): void;
}

export interface ToolRegistration {
  id: string;
  exposure: 'direct' | 'deferred' | 'driver' | 'withheld';
}

const validName = (name: string) => typeof name === 'string' && /^[A-Za-z0-9_.-]+$/.test(name) && !name.startsWith('-');
const invalid = () => fault('INVALID_ARGUMENT', '工具定义无效');
const denied = () => fault('UNSUPPORTED', '工具未启用');
const cancelled = () => fault('CANCELLED', '工具调用已取消');

export function permittedInMode(mode: PermissionMode | undefined, permission: EngineToolPermission) {
  return !(mode === 'plan' && permission === 'write');
}

export function definitionId(d: Pick<ToolDefinition, 'source' | 'server' | 'name'>): string {
  if (!validName(d.name)) throw invalid();
  if (d.source === 'mcp') {
    if (!d.server || !validName(d.server) || d.server.includes('__') || d.server.endsWith('_')
        || d.server.toLowerCase() === 'cosyee') throw invalid();
    return 'mcp__' + d.server + '__' + d.name;
  }
  if (d.server !== undefined && (d.source !== 'cosyee' || d.server !== 'cosyee')) throw invalid();
  if (/^(?:mcp__|mcp_cosyee_|cosyee__|cosyee\.)/i.test(d.name)) throw invalid();
  if (d.source === 'cosyee') return canonicalCosyeeToolName('mcp__cosyee__' + d.name);
  if (d.source !== 'builtin' || canonicalCosyeeToolName(d.name) !== d.name) throw invalid();
  return d.name;
}

/**
 * 只绑定一个会话。更新定义不更换在途调用的所有者。
 * 登记、首次可见、实时允许和运行中状态分别维护。查询不会启动服务或调用工具。
 */
export class EngineTools {
  private readonly scope: ToolScope;
  private items: Map<string, ToolDefinition>;
  private readonly active = new Map<string, {
    display: EngineToolActivity; revoked: AbortController; subagent?: boolean;
  }>();
  private readonly driver?: ToolDriverCapabilities;
  private readonly lifetime = new AbortController();

  constructor(private readonly options: ToolSessionOptions, definitions: readonly ToolDefinition[]) {
    this.scope = { ...options.scope };
    if (options.driver) this.driver = this.validateDriver(options.driver);
    const { engine, sessionId, accountId, cwd } = this.scope;
    if (!['claude', 'pi'].includes(engine) || ![sessionId, accountId, cwd].every(x => typeof x === 'string' && x.trim())) {
      throw fault('INVALID_ARGUMENT', '工具归属不完整');
    }
    this.items = this.index(definitions);
  }

  private index(definitions: readonly ToolDefinition[]) {
    const items = new Map<string, ToolDefinition>();
    for (const d of definitions) {
      const id = definitionId(d);
      if (items.has(id)) throw fault('CONFLICT', '存在重复的工具标识');
      if (!['resident', 'deferred', 'disabled'].includes(d.mode) || !['read', 'write', 'control'].includes(d.permission)
          || (d.source === 'mcp' && d.permission === 'control')
          || !d.inputSchema || typeof d.inputSchema !== 'object' || Array.isArray(d.inputSchema)
          || typeof d.category !== 'string' || !d.category || typeof d.description !== 'string') throw invalid();
      items.set(id, { ...d, server: d.source === 'cosyee' ? 'cosyee' : d.server,
        inputSchema: structuredClone(d.inputSchema) });
    }
    return items;
  }

  /** 整批校验后再发布。不能用相同 id 的新权限放行旧调用。 */
  replaceDefinitions(definitions: readonly ToolDefinition[]): void {
    const next = this.index(definitions), access = this.access(), previous = this.items;
    this.items = next;
    for (const { display, revoked, subagent } of this.active.values()) {
      const id = display.toolId!;
      const before = previous.get(id), after = next.get(id);
      if (!before || !after || before.permission !== after.permission || before.category !== after.category ||
          !this.enabled(id, after, access, subagent)) revoked.abort();
    }
  }

  private validateDriver(driver: ToolDriverCapabilities) {
    if (driver.registration !== (this.scope.engine === 'claude' ? 'sdk-mcp' : 'native')
        || !['native', 'driver', 'none'].includes(driver.discovery)
        || !['active-set', 'next-start'].includes(driver.update)
        || !['reported', 'unknown'].includes(driver.visibility)
        || !['optional', 'required'].includes(driver.callId)) {
      throw fault('INVALID_ARGUMENT', '工具驱动能力不匹配');
    }
    return { ...driver };
  }

  private access() {
    const current = this.options.current();
    const owner = this.scope;
    if (!current || this.lifetime.signal.aborted || current.engine !== owner.engine || current.sessionId !== owner.sessionId
        || current.accountId !== owner.accountId || current.cwd !== owner.cwd) {
      throw fault('SESSION_CLOSED', '会话工具已失效');
    }
    return current;
  }

  private enabled(id: string, tool: ToolDefinition, a: ToolAccess, subagent = false) {
    return permittedInMode(a.permissionMode, tool.permission) && this.allowedByPolicy(id, tool, a, subagent);
  }

  private allowedByPolicy(id: string, tool: ToolDefinition, a: ToolAccess, subagent = false) {
    return tool.mode !== 'disabled' && !((subagent || a.subagent) && tool.mainOnly)
      && !(tool.server && a.removedServers?.includes(tool.server))
      && !isHostBlockedTool(id, a.engine)
      && toolAllowed(a.policy, id, tool.category, isLockedTool(id, a.engine));
  }

  /** 管理面板可列出停用项，模型发现接口不使用此清单。 */
  status(receipt: ToolReceipt = {}): EngineToolStatus[] {
    const a = this.access();
    return Array.from(this.items, ([id, d]) => {
      const allowed = this.allowedByPolicy(id, d, a);
      const blockedByPlan = allowed && !permittedInMode(a.permissionMode, d.permission);
      const enabled = allowed && !blockedByPlan;
      const registered = receipt.registered?.has(id) ?? null;
      const visible = this.driver?.visibility === 'unknown' ? null : receipt.visible?.has(id) ?? null;
      return {
        id, name: d.name, source: d.source, server: d.server, category: d.category,
        enabled, permission: d.permission, mode: enabled ? d.mode : 'disabled',
        ...(blockedByPlan && { blockedByPlan: true as const }),
        registered, visible, ...(!enabled && (registered || visible) && { inactive: true as const }),
        locked: isLockedTool(id, a.engine) ? '核心工具' : undefined,
      };
    });
  }

  registrations(capabilities?: ToolDriverCapabilities): ToolRegistration[] {
    const a = this.access(), result: ToolRegistration[] = [];
    const driver = this.driver ?? (capabilities && this.validateDriver(capabilities));
    if (!driver) throw fault('INVALID_ARGUMENT', '缺少工具驱动能力');
    for (const [id, tool] of this.items) {
      if (!this.enabled(id, tool, a)) continue;
      const exposure = driver.discovery === 'driver' ? 'driver'
        : tool.mode === 'resident' ? 'direct'
        : driver.discovery === 'native' ? 'deferred'
        : 'withheld';
      result.push({ id, exposure });
    }
    return result;
  }

  /** 限量返回名称，不把整份参数定义、服务器配置或处理器塞进上下文。 */
  search(query: string, limit = 5, subagent = false) {
    const a = this.access();
    if (typeof query !== 'string' || !Number.isSafeInteger(limit) || limit <= 0) return [];
    const term = query.trim().toLowerCase();
    if (!term || term.length > 256) return [];
    const result: { id: string; name: string; server?: string }[] = [];
    for (const [id, d] of this.items) {
      if (!this.enabled(id, d, a, subagent)) continue;
      if (id.toLowerCase().includes(term) || d.description.toLowerCase().includes(term)) {
        result.push({ id, name: d.name, ...(d.source === 'mcp' && { server: d.server }) });
      }
      if (result.length >= Math.min(limit, 20)) break;
    }
    return result;
  }

  definition(id: string, subagent = false): CosyeeToolSpec | undefined {
    const a = this.access(), d = this.items.get(id);
    if (!d || !this.enabled(id, d, a, subagent)) return;
    return { name: d.name, description: d.description, category: d.category, inputSchema: structuredClone(d.inputSchema) };
  }

  permits(id: string, subagent = false): boolean {
    const a = this.access(), d = this.items.get(id);
    return !!d && this.enabled(id, d, a, subagent);
  }

  running(): EngineToolActivity[] {
    this.access();
    return Array.from(this.active.values(), item => ({ ...item.display }));
  }

  /** 主动撤权时通知已在执行的处理器。已经发生的副作用不能因取消而撤销。 */
  refreshPermissions(): void {
    if (this.lifetime.signal.aborted || !this.active.size) return;
    const a = this.access();
    for (const { display, revoked, subagent } of this.active.values()) {
      const id = display.toolId!;
      const tool = this.items.get(id);
      if (!tool || !this.enabled(id, tool, a, subagent)) revoked.abort();
    }
  }

  private publish(event: EngineToolActivity) {
    // 展示端断开不应使执行端重投，也不能把异常内容带进工具卡片。
    try { this.options.activity?.({ ...event }); } catch { /* independent observer */ }
  }

  async invoke<T extends Pick<CosyeeToolResult, 'isError'>>(
    call: ToolInvocation, execute: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const { id, toolUseId, subagent } = call;
    const a = this.access();
    if ((toolUseId !== undefined || this.driver?.callId === 'required') && (typeof toolUseId !== 'string' || !toolUseId.trim())) {
      throw fault('INVALID_ARGUMENT', '缺少工具调用编号');
    }
    const callId = toolUseId || randomUUID();
    if (this.active.has(callId)) throw fault('CONFLICT', '工具调用仍在执行');
    const d = this.items.get(id);
    if (!d || !this.enabled(id, d, a, subagent)) {
      this.publish({ callId, toolUseId, started: false, phase: 'denied' });
      throw denied();
    }
    if (call.signal?.aborted) {
      this.publish({ callId, toolUseId, started: false, phase: 'cancelled' });
      throw cancelled();
    }
    const revoked = new AbortController();
    const signals = [revoked.signal, this.lifetime.signal];
    if (call.signal) signals.push(call.signal);
    const signal = AbortSignal.any(signals);
    const display: EngineToolActivity = { callId, toolUseId, toolId: id, name: d.name, source: d.source,
      server: d.server, started: true, phase: 'running' };
    this.active.set(callId, { display, revoked, subagent });
    const executed = beginSpan('tool.execute', { operationId: callId, turnId: call.turnId });
    let phase: EngineToolActivity['phase'] = 'error';
    try {
      if (signal.aborted) throw cancelled();
      this.publish(display);
      if (signal.aborted) throw cancelled();
      if (!this.enabled(id, d, this.access(), subagent)) {
        phase = 'denied';
        throw denied();
      }
      const result = await execute(signal);
      if (signal.aborted) throw cancelled();
      if (!this.enabled(id, d, this.access(), subagent)) {
        revoked.abort();
        throw denied();
      }
      phase = result.isError ? 'error' : 'success';
      return result;
    } catch (error) {
      if (revoked.signal.aborted) {
        phase = 'denied';
        throw fault('UNSUPPORTED', '执行期间权限已撤销，结果已拦截。操作可能已生效，请勿自动重试');
      }
      if (signal.aborted) {
        phase = 'cancelled';
        throw cancelled();
      }
      throw error;
    } finally {
      executed?.(phase === 'success' ? 'ok' : phase);
      this.active.delete(callId);
      this.publish({ ...display, phase });
    }
  }

  close(): void {
    this.lifetime.abort();
  }
}
