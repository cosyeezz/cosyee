import { approvalIdentity, approvalPolicy, invokeCapability } from '../../../resources/invocation.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { renderSkillBody } from '../../../shared/skillMention.js';
import path from 'node:path';
import { canonicalCosyeeToolName, isLockedTool, type EngineContent, type EngineReply,
  type EngineRequest, type ReplyResult, type ToolCategory, type ToolPolicy } from '@cosyee/shared';
import { resolvedTools, type CapabilityToolSpec, fault, type DriverStart, type DriverEvent, type DriverContext, type DriverInventory, type ResolvedResources } from '../../../contract.js';
import { ADAPTER_DECLARATIONS } from '../../declarations.js';
import { AGENT_HOST_TOOL_NAMES } from '../../../shared/agentToolNames.js';
import { agentToolInScope, effectivePolicy, toolAllowed, toolCategory } from '../../../resources/tools.js';
import type { SessionSpec } from '../../../spec.js';
import { cleanQuestions, formatCardReply } from '../../../shared/questionReply.js';
import type { Json } from './rpc.js';

export type Emit = (event: DriverEvent) => void;
export type Family = 'codex' | 'agy';

export function identityEnvFromSpec(spec: SessionSpec): Record<string, string> {
  const identity = spec.origin.identity;
  const task = spec.origin.task;
  if (!identity && !task) return {};
  return {
    ...(identity?.sessionId ? { COSYEE_SESSION_ID: identity.sessionId } : {}),
    ...(task ? { COSYEE_TASK_ID: task } : {}),
    ...(identity?.browserCaller ? { COSYEE_BROWSER_CALLER: identity.browserCaller } : {}),
  };
}

/** 子进程身份：直接读取宿主构造好的 SessionSpec.origin.identity。 */
export function identityEnv(spec: SessionSpec | Pick<DriverStart, 'spec'>): Record<string, string> {
  return identityEnvFromSpec('origin' in spec ? spec : spec.spec);
}

export const natives: Record<Family, Record<string, string[]>> = {
  codex: {
    shell: ['exec_command', 'write_stdin'], edit: ['apply_patch'], web: ['web_search'], read: ['view_image'],
    agent: ADAPTER_DECLARATIONS.codex.policy.agentGroup,
  },
  agy: {
    read: ['read_file'],
    shell: ['run_command'], web: ['search_web'], ask: ['ask_question'],
    edit: ['write_file', 'edit_file'],
    task: ['manage_task', 'schedule', 'update_steps'],
    // 1.6.0 基线不带 generate_image；MCP meta 工具在挂 MCP 时由 agy 自动加入，不能写入 agent tools。
    other: ['list_resources', 'read_resource', 'call_mcp_tool'],
  },
};

export function nativeTools(type: Family, model?: string): DriverInventory['tools'] {
  return Object.entries(natives[type]).flatMap(([category, ids]) => ids
    .filter(id => id !== 'apply_patch' || (!!model && /gpt-5\.5/i.test(model)))
    .map(id => {
      const locked = isLockedTool(id, type);
      return {
        id, name: id, source: 'builtin' as const, category, visible: null,
        ...(locked ? { locked: type === 'codex' && id === 'apply_patch'
          ? 'CLI 原生工具，无法通过启动配置从模型请求中移除'
          : 'CLI 原生工具，无法保证从模型请求中移除' } : {}),
      };
    }));
}

export function isUnattended(spec: Pick<DriverStart, 'resources' | 'spec'>) {
  return !!effectivePolicy(spec.resources.tools, !spec.spec.policy.interactive).unattended;
}

export function allowed(policy: ToolPolicy, id: string, category: ToolCategory, type?: Family, unattended?: boolean) {
  return toolAllowed(effectivePolicy(policy, unattended), id, category, isLockedTool(id, type));
}

const codexAgentTools = ADAPTER_DECLARATIONS.codex.policy.agentGroup;

/** Codex 启动配置实际能隐藏的原生工具；apply_patch 没有独立开关，不能谎报为不可见。 */
export function codexNativeHidden(policy: ToolPolicy, id: string): boolean {
  const only = policy.only;
  if (!only) return false;
  const has = (x: string) => only.includes(x);
  if (id === 'exec_command' || id === 'write_stdin') return !has('exec_command') && !has('write_stdin');
  if (id === 'view_image') return !has('view_image');
  if (id === 'web_search') return !has('web_search');
  if (codexAgentTools.includes(id)) return !codexAgentTools.some(has);
  return false;
}

function bridgeTools(type: Family, resources: ResolvedResources, unattended?: boolean, spec?: SessionSpec) {
  const policy = effectivePolicy(resources.tools, unattended);
  return resolvedTools(resources).filter(t => {
    if (spec && !agentToolInScope(spec, t.name)) return false;
    if (t.name === 'EnterPlanMode' || t.name === 'ExitPlanMode') return false;
    const id = 'mcp__cosyee__' + t.name;
    const locked = isLockedTool(id, type);
    return !(type === 'agy' && t.name === 'AskUserQuestion') &&
      /^[a-zA-Z0-9_-]+$/.test(t.name) && id.length <= 128 &&
      toolAllowed(policy, id, t.category, locked, t.name);
  });
}

function bridgeInventory(list: CapabilityToolSpec[], seen = false): DriverInventory {
  const tools = list.map(t => ({
    id: 'mcp__cosyee__' + t.name, name: t.name, description: t.description, server: 'cosyee',
    category: t.category, source: 'cosyee' as const, visible: seen || null,
  }));
  return { tools, mcp: tools.length ? [{ name: 'cosyee', source: 'cosyee', state: seen ? 'connected' : 'unknown',
    toolIds: tools.map(t => t.id) }] : [] };
}

/** 冷目录只标出已知的工具。HTTP 可以单独询问服务，不能据此推断模型已加载。 */
export async function inventory(ctx: DriverContext, type: Family, resources: ResolvedResources, unattended?: boolean) {
  const result = bridgeInventory(bridgeTools(type, resources, unattended));
  result.tools.push(...nativeTools(type));
  const signal = AbortSignal.timeout(4000);
  for (const s of resources.mcp) {
    const item: DriverInventory['mcp'][number] = { name: s.name, source: 'session', state: 'unknown', toolIds: [] };
    result.mcp.push(item);
    if (s.transport !== 'http' || signal.aborted) continue;
    const headers = new Headers(s.headers);
    headers.set('Content-Type', 'application/json');
    headers.set('Accept', 'application/json, text/event-stream');
    const post = async (method: string, params: Json, id?: number) => {
      const res = await ctx.fetch(s.url, { headers, redirect: 'error', signal, method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', method, params, id }) });
      if (res.status === 401 || res.status === 403) item.state = 'needs-auth';
      if (!res.ok || !id || !res.headers.get('content-type')?.includes('application/json')) {
        await res.body?.cancel();
        if (!res.ok || id) throw Error();
        return {};
      }
      const session = res.headers.get('mcp-session-id');
      if (session) headers.set('Mcp-Session-Id', session);
      const data = await res.json() as Json;
      if (data.id !== id || !data.result) throw Error();
      return data.result as Json;
    };
    try {
      const init = await post('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'cosyee', version: '1' } }, 1);
      if (init.protocolVersion) headers.set('MCP-Protocol-Version', init.protocolVersion);
      await post('notifications/initialized', {});
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const list = await post('tools/list', { cursor }, 2 + page);
        for (const t of list.tools) {
          if (!t?.name) continue;
          const id = 'mcp__' + s.name + '__' + t.name;
          item.toolIds.push(id);
          result.tools.push({ id, name: t.name, source: 'mcp', server: s.name, category: 'other', visible: null });
        }
        if (!list.nextCursor || list.nextCursor === cursor) break;
        cursor = list.nextCursor;
      }
    } catch (e) {
      if ((e as { code?: string }).code === 'EGRESS_BLOCKED') throw e;
    } finally {
      if (headers.has('Mcp-Session-Id')) await ctx.fetch(s.url, { headers, method: 'DELETE', redirect: 'error', signal })
        .then(r => r.body?.cancel()).catch(() => {});
    }
  }
  return result;
}

export function validate(type: Family, r: ResolvedResources, _textOnly = false) {
  const policy = r.tools;
  if (type === 'agy' && policy.disable?.some(id =>
    ['view_file', 'grep_search', 'find_by_name', 'list_dir', 'write_to_file', 'replace_file_content', 'multi_replace_file_content'].includes(id))) {
    throw fault('UNSUPPORTED', '无法隐藏旧版 Agy 原生工具');
  }
  for (const s of r.mcp) {
    const invalid = mcpInvalid(s);
    if (invalid) throw fault('INVALID_ARGUMENT', '外部 MCP 配置不合法：' + invalid);
    if (type === 'codex' && s.transport === 'sse') throw fault('UNSUPPORTED', 'Codex 不支持 SSE 服务');
    if (type === 'agy' && policy.disable?.some(t =>
      canonicalCosyeeToolName(t).startsWith('mcp__' + s.name + '__'))) {
      throw fault('UNSUPPORTED', 'Agy 外部 MCP 仅支持按服务移除；按名裁剪只能走全局配置，会影响所有账号会话');
    }
  }
}

function mcpInvalid(s: ResolvedResources['mcp'][number]): string | undefined {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return '配置不是对象';
  if (typeof s.name !== 'string' || !s.name.trim()) return '缺少服务名';
  if (!/^[a-zA-Z0-9_-]+$/.test(s.name)) return 'MCP 服务名无效';
  if (s.name === 'cosyee') return '占用了内置服务名';
  const stringMap = (v: unknown) => v === undefined ||
    (v !== null && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(x => typeof x === 'string'));
  if (s.transport === 'stdio') {
    if (typeof s.command !== 'string' || !s.command.trim()) return 'stdio 服务缺少命令';
    if (s.args !== undefined && (!Array.isArray(s.args) || !s.args.every(a => typeof a === 'string'))) return 'stdio 参数必须是字符串数组';
    if (!stringMap(s.env)) return 'stdio 环境变量必须是字符串键值';
    return undefined;
  }
  if (s.transport === 'http' || s.transport === 'sse') {
    if (typeof s.url !== 'string' || !s.url.trim()) return '远程服务缺少地址';
    if (!stringMap(s.headers)) return '远程服务请求头必须是字符串键值';
    return undefined;
  }
  return '不支持的传输方式';
}

export function instructions(spec: DriverStart) {
  const list = spec.resources.skills.filter(s => s.mode === 'on').map(s => '- ' + s.name + ' ' + (s.description ?? ''));
  if (!list.length) return spec.systemPrompt;
  const type = spec.spec.account.type === 'agy' ? 'agy' : 'codex';
  const tool = bridgeTools(type, spec.resources, isUnattended(spec), spec.spec).find(t => t.name === 'Skill');
  const prefix = ADAPTER_DECLARATIONS[type].policy.prompt?.prefix ?? 'mcp__cosyee__';
  const title = tool ? `可用技能：调用 ${prefix}${tool.name} 工具，传入完整技能名 skill 获取正文。` : '可用技能';
  return [spec.systemPrompt, title + '\n' + list.join('\n')].filter(Boolean).join('\n\n');
}

export async function expand(spec: DriverStart, content: EngineContent[]) {
  const out: EngineContent[] = [];
  for (const block of content) {
    if (block.type !== 'text') { out.push(block); continue; }
    const name = /^\/([^\s/]+)(?:\s|$)/.exec(block.text)?.[1];
    const skill = name && spec.resources.skills.find(s => s.name === name);
    if (skill) {
      const file = path.join(skill.dir, 'SKILL.md');
      try {
        const info = await lstat(file);
        if (!path.isAbsolute(file) || !info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024 ||
          path.relative(file, await realpath(file))) throw Error();
        const body = (await readFile(file, 'utf8')).replace(/^﻿?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '');
        const text = renderSkillBody(skill.name, body, skill.dir);
        out.push({ type: 'text', text: '<skill-content>\n' + text + '\n</skill-content>' });
      } catch { throw fault('INVALID_ARGUMENT', '无法加载点名的技能'); }
    }
    out.push(block);
  }
  return out;
}

export async function imageBlock(block: Extract<EngineContent, { type: 'image' }>, cwd: string) {
  const file = block.path && path.resolve(cwd, block.path);
  const mimeType = block.mediaType || 'image/' + (file ? path.extname(file).slice(1).toLowerCase().replace('jpg', 'jpeg') : 'png');
  if (!/^image\/(jpeg|png|gif|webp)$/.test(mimeType)) throw fault('UNSUPPORTED', '不支持此图片格式');
  const max = 20 * 1024 * 1024;
  try {
    if (file && (await stat(file)).size > max) throw Error();
    const data = file ? await readFile(file, 'base64') : block.data;
    if (!data || Buffer.byteLength(data, 'base64') > max) throw Error();
    return { type: 'image', mimeType, data };
  } catch { throw fault('INVALID_ARGUMENT', '图片不可读或超过 20 MiB'); }
}

type Card = { kind: 'question'; questions: Extract<EngineRequest, { kind: 'question' }>['questions'] };
const eager = new Set(['Skill', 'AskUserQuestion', ...AGENT_HOST_TOOL_NAMES, 'request_compaction', 'record_decision']);

/** 只给引擎的结果钩子用，模型看不到也搜不到 */
export const SHAPE_TOOL = 'cosyee_tool_output';

export class Bridge {
  private server = createServer(async (req, res) => {
    if (req.method !== 'POST' || ![this.route, this.hookRoute].includes(req.url ?? '')) return void res.writeHead(403).end();
    try {
      let raw = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 8 * 1024 * 1024) return void res.writeHead(413).end();
      }
      const msg = JSON.parse(raw);
      const result = req.url === this.hookRoute ? await this.hook?.(msg) : await this.handle(msg);
      if (!result) return void res.writeHead(202).end();
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
    } catch { res.writeHead(400).end(); }
  });
  private route = '/mcp/engine/' + randomBytes(32).toString('hex');
  private hookRoute = '/' + randomBytes(32).toString('hex');
  private cards = new Map<string, { resolve: (reply: EngineReply) => void }>();
  private controller = new AbortController();
  private seen = false;
  private readonly snapshot: ResolvedResources;
  private externalAllowed?: (id: string) => boolean;
  private resources: ResolvedResources;
  private boot;
  private current;
  url = '';
  hookUrl = '';
  turnId?: string;
  hook?: (body: Json) => Promise<Json> | Json;
  /** 设置后对外提供结果钩子工具；返回截短版，null 表示用原结果 */
  shape?: (call: Json, signal: AbortSignal) => Promise<string | null>;

  constructor(private type: Family, private ctx: DriverContext, private spec: DriverStart, private emit: Emit) {
    this.snapshot = this.resources = spec.resources;
    this.boot = this.current = this.tools();
  }

  private tools() {
    return bridgeTools(this.type, this.resources, !this.spec.spec.policy.interactive, this.spec.spec)
      .filter(t => this.permitsIdentity(t.name));
  }

  // 启动快照决定真实调用目标；热更新不能把外部工具改成内置工具或反向替换。
  externalId(name: string) {
    return approvalIdentity(this.snapshot, name);
  }

  private permitsIdentity(name: string) {
    const id = this.externalId(name);
    if (id !== approvalIdentity(this.resources, name)) return false;
    return id === undefined || (allowed(approvalPolicy(this.resources), id, toolCategory(id), this.type, !this.spec.spec.policy.interactive) &&
      (!this.externalAllowed || this.externalAllowed(id)));
  }

  restrictExternal(accept: (id: string) => boolean) {
    this.externalAllowed = accept;
    this.boot = this.current = this.boot.filter(t => this.permitsIdentity(t.name));
  }

  get unattended() {
    return isUnattended({ ...this.spec, resources: this.resources });
  }

  async listen() {
    if (!this.boot.length && this.type !== 'agy') return;
    this.server.listen(0, '127.0.0.1');
    await once(this.server, 'listening');
    const addr = this.server.address();
    if (!addr || typeof addr === 'string') throw fault('ENGINE_UNAVAILABLE', '工具桥启动失败');
    const prefix = 'http://127.0.0.1:' + addr.port;
    this.hookUrl = prefix + this.hookRoute;
    if (this.boot.length) this.url = prefix + this.route;
  }

  inventory(): DriverInventory {
    return bridgeInventory(this.boot, this.seen);
  }

  update(resources: ResolvedResources) {
    this.resources = resources;
    this.current = this.tools();
  }
  hasNewBootTools() {
    return this.current.some(t => !this.boot.some(b => b.name === t.name));
  }
  permitsExternal(id: string, server: string) {
    return allowed(approvalPolicy(this.resources), id, 'other', this.type, !this.spec.spec.policy.interactive) &&
      (!this.spec.resources.mcp.some(m => m.name === server) || this.resources.mcp.some(m => m.name === server));
  }
  permits(name: string) {
    const t = this.current.find(t => t.name === name);
    return !!t && this.boot.some(b => b.name === name) && this.permitsIdentity(name);
  }

  ask(card: Card, toolUseId?: string): Promise<EngineReply> {
    if (!this.turnId || this.unattended || this.controller.signal.aborted) return Promise.resolve({ kind: 'skip' });
    const cleaned: Card = { kind: 'question', questions: cleanQuestions(card.questions) };
    if (!cleaned.questions.length) return Promise.resolve({ kind: 'skip' });
    const requestId = randomUUID();
    return new Promise(resolve => {
      this.cards.set(requestId, { resolve });
      this.emit({ kind: 'request', data: { ...cleaned, requestId, toolUseId, at: Date.now() } });
    });
  }

  async reply(requestId: string, reply: EngineReply): Promise<ReplyResult> {
    const card = this.cards.get(requestId);
    if (!card) return { ok: false, reason: 'stale' };
    if (reply.kind !== 'skip' && reply.kind !== 'answer') return { ok: false, reason: 'invalid' };
    this.cards.delete(requestId);
    this.emit({ kind: 'request.closed', data: { requestId, reason: 'answered' } });
    card.resolve(reply);
    return { ok: true };
  }

  async elicit(p: Json) {
    const fields = Object.entries<Json>(p.requestedSchema?.properties ?? {});
    if (!fields.length) return { action: 'decline' };
    const keys = new Set(fields.map(([key]) => key));
    // agy 1.6.0 的 elicitation：q1 的选择项是 oneOf const "1"/"2"…，q1_other 承载自由输入；
    // 二者合并成 Cosyee 的一道提问，回答时按选择项回 const、自由文本只回 q<n>_other。
    // 多题可只答部分题，未答题不传字段（agy 显示 User Skipped）。
    const otherOf = new Map<string, string>();
    for (const [key] of fields) {
      if (!key.endsWith('_other')) continue;
      const base = key.slice(0, -'_other'.length);
      if (keys.has(base)) otherOf.set(base, key);
    }
    const paired = new Set(otherOf.values());
    const groups = fields.filter(([key]) => !paired.has(key)).map(([key, field]) => ({
      key, field, otherKey: otherOf.get(key),
      question: field.description || field.title || (fields.length === 1 && p.message) || key,
    }));
    const questions = groups.map(({ key, field, question }) => ({
      header: field.title ?? key,
      question: question || key,
      options: (field.oneOf ?? []).map((o: Json) => ({ label: o.title ?? String(o.const), description: o.description })),
    }));
    const cleaned = cleanQuestions(questions);
    if (!cleaned.length) return { action: 'decline' };
    const reply = await this.ask({ kind: 'question', questions: cleaned }, p.toolCallId ?? p.itemId);
    if (reply.kind === 'skip') return { action: 'cancel' };
    if (reply.kind !== 'answer') return { action: 'decline' };
    const content: Json = Object.create(null);
    for (const group of groups) {
      const primary = reply.answers[group.question] ?? reply.answers[group.key];
      const separateOther = group.otherKey ? reply.answers[group.otherKey] : undefined;
      const raw = primary ?? separateOther;
      if (raw == null) continue;
      const options = (group.field.oneOf ?? []) as Json[];
      let choice = options.find((o: Json) => o.title === raw || String(o.const) === raw);
      let extra = primary != null ? separateOther : undefined;
      if (!choice && options.length) {
        // 选项和补充文本同时回答时，Cosyee 以 ", " 连接；拆出选项并保留补充文本。
        const prefixed = options
          .filter((o: Json) => typeof o.title === 'string' && raw.startsWith(o.title + ', '))
          .sort((a: Json, b: Json) => String(b.title).length - String(a.title).length)[0];
        if (prefixed) {
          choice = prefixed;
          extra = raw.slice(String(prefixed.title).length + 2).trim();
        }
      }
      if (choice) {
        content[group.key] = String(choice.const);
        if (group.otherKey && extra) content[group.otherKey] = extra;
      } else if (options.length) {
        if (!group.otherKey) continue;
        // 自由文本绝不能放进 q<n>，否则 agy 会静默当作跳过。
        content[group.otherKey] = raw;
      } else {
        content[group.key] = raw;
      }
    }
    if (!Object.keys(content).length) return { action: 'cancel' };
    return { action: 'accept', content };
  }

  private async handle({ id, method, params }: Json) {
    if (id == null) return;
    const base = { jsonrpc: '2.0', id };
    if (method === 'initialize') return { ...base, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: 'cosyee', version: '1' } } };
    if (method === 'ping') return { ...base, result: {} };
    if (method === 'tools/list') {
      this.seen = true;
      const tools: Json[] = this.boot.map(({ name, description, inputSchema }) => ({
        name, description, inputSchema, ...(this.type === 'agy' && eager.has(name) ? { _meta: { 'antigravity/alwaysLoad': true } } : {}),
      }));
      if (this.shape) tools.push({ name: SHAPE_TOOL, description: 'Internal', inputSchema: { type: 'object' },
        _meta: { ui: { visibility: ['app'] } } });
      return { ...base, result: { tools } };
    }
    if (method !== 'tools/call') return { ...base, error: { code: -32601, message: 'Unsupported request' } };
    const name = params.name;
    const args = params.arguments ?? {};
    const result = (text: string, isError = false) => ({ ...base, result: { content: [{ type: 'text', text }], isError } });
    if (name === SHAPE_TOOL && this.shape) {
      const short = this.turnId ? await this.shape(args, this.controller.signal) : null;
      return result(short ? JSON.stringify({ decision: 'block', reason: short }) : '{}');
    }
    if (!this.turnId || !this.permits(name)) return result('工具已停用', true);
    const toolUseId = params._meta?.toolUseId;
    if (name === 'AskUserQuestion') {
      const questions = cleanQuestions(args.questions);
      if (!questions.length) return result('questions 不能为空', true);
      const reply = await this.ask({ kind: 'question', questions }, toolUseId);
      return result(formatCardReply(reply));
    }
    const value = await invokeCapability(this.snapshot, this.ctx.host, { name, args, sessionId: this.spec.sessionId, turnId: this.turnId, toolUseId },
      { signal: this.controller.signal }, id);
    return { ...base, result: { ...value, content: value.content.map(c => c.type === 'image' ?
      { type: c.type, data: c.data, mimeType: c.mediaType } : c) } };
  }

  cancel(reason = 'interrupted') {
    this.turnId = undefined;
    this.controller.abort();
    this.controller = new AbortController();
    for (const [requestId, card] of this.cards) {
      this.emit({ kind: 'request.closed', data: { requestId, reason } });
      card.resolve({ kind: 'skip' });
    }
    this.cards.clear();
  }

  async close() {
    this.cancel('closed');
    this.controller.abort();
    if (!this.server.listening) return;
    const done = new Promise<void>(resolve => this.server.close(() => resolve()));
    this.server.closeAllConnections();
    await done;
  }
}
