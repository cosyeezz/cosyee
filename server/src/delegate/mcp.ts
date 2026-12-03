// Cosyee 自己充当进程内（SDK 类型）MCP 服务器 "cosyee"，提供 delegate 系列工具。
// claude CLI 经 control_request(mcp_message) 把 JSON-RPC 转给我们，runner 负责收发，这里只管协议层；
// 工具逻辑与任务状态在 DelegateJobs（jobs.ts，由 Manager 持有，比 runner / CLI 进程活得久）。
import { DELEGATE_ROUTE_SUBTYPE, ISSUE_LAYERS, type IssueKind, type IssueLayer } from '@cosyee/shared';
import type { EvolveService } from '../evolve/service.js';
import { BUILTIN_AGENT_NAMES, isBuiltinTarget, OWN_TOOL_NAMES, REPORT_ISSUE_TOOL, SKILL_DIR_BY_NAME } from '../evolve/targets.js';
import type { Json } from '../transcript.js';
import { BUILTIN_AGENTS, type DelegateAgent, listAgents } from './agents.js';
import type { BackendResult, BackendRunOptions } from './backend.js';
import type { DelegateCtx, DelegateJobs } from './jobs.js';
import { applySchemaOverride, type ToolDef } from './schemaOverride.js';
import { guidanceTemplate, reportInvalidToolOverride, toolOverrides } from './texts.js';

export const MCP_SERVER = 'cosyee';
export const DELEGATE_TOOL_NAME = 'mcp__cosyee__delegate';
export const REQUEST_COMPACTION_TOOL_NAME = 'mcp__cosyee__request_compaction';
export const REPORT_ISSUE_TOOL_NAME = 'mcp__cosyee__report_issue';
export { REPORT_ISSUE_TOOL };

/** 直接加载，不经 ToolSearch */
const ALWAYS_LOAD = { 'anthropic/alwaysLoad': true };
const READ_ONLY = { readOnlyHint: true };

export const REQUEST_COMPACTION_TOOL = {
  name: 'request_compaction',
  description:
    'Compact this conversation into a summary to free context. After calling, end your turn with a one-line status; you will be prompted to continue from the summary.',
  inputSchema: {
    type: 'object',
    properties: {
      focus: {
        type: 'string',
        description: 'What the summary must keep: goal, decisions, files changed, open problems, next steps.',
      },
    },
    required: ['focus'],
  },
  _meta: ALWAYS_LOAD,
};

const FEATURED_AGENTS = ['research', 'verify', 'implement', 'ui-review'] as const;

/** delegate 的 agent 参数描述里由代码展开成可用类型列表的占位符（覆盖时必须保留） */
export const AGENT_LIST_PLACEHOLDER = '{{AGENT_LIST}}';
const AGENT_DESC_LISTED = [
  'Which agent runs it, by name. Required for a new task (no default); omit when continuing with conversation_id to keep its agent. Choose by what the task needs:',
  AGENT_LIST_PLACEHOLDER,
  'Other agents: see delegate_agents. Other machines (cross-machine collaboration) use the machine name as the agent name.',
].join('\n');
const AGENT_DESC_PLAIN =
  'Which agent runs it, by name. Required for a new task (no default); omit when continuing with conversation_id to keep its agent. See delegate_agents for the available agents.';

/** delegate 的出厂定义（agent 描述是带占位符的模板）：覆盖按它校验 */
const DELEGATE_TOOL_BASE = {
  name: 'delegate',
  description: [
    'Launch a delegate agent on a self-contained task in the same directory. It can read and edit files and run commands there.',
    '',
    '- It starts cold and cannot see this conversation, so the prompt must be complete.',
    '- Before each call, check whether it continues an earlier delegate task (a follow-up step, a fix or retry for the same problem, a question about its result, or a stopped/interrupted run). If it does, use delegate_send with that conversation_id instead of calling delegate again. Only a new, unrelated task gets a new delegate call, because a new call starts fresh and loses all earlier context.',
    "- The agent's final reply is not shown to the user: relay what matters, and review what it changed yourself.",
    '- Runs in the background by default: the call returns a conversation_id at once, so carry on with other work (or end your turn if there is none). On completion a <delegate-notification> with a result_id arrives automatically; read it with delegate_result when you are ready for it.',
    '- Independent delegates launched in the same message run in parallel.',
    '- Pass run_in_background: false only when your very next action depends on the result and nothing else could usefully happen meanwhile; the call then blocks and returns the final reply.',
    "- Never fabricate or predict a pending delegate's result. If the user asks before it arrives, say it is still running.",
    '- Delegates share your working tree: do not edit the files a background one is working on, and give parallel delegates disjoint files.',
    '- For other machines (cross-machine collaboration), the agent name is the machine name; see delegate_agents.',
  ].join('\n'),
  inputSchema: {
    type: 'object',
    properties: {
      description: { type: 'string', description: 'Short 3-6 word label shown in the UI' },
      prompt: { type: 'string', description: 'Complete, self-contained instructions: the goal, the relevant files and any not to touch, acceptance criteria, and what to report back' },
      agent: { type: 'string', description: AGENT_DESC_LISTED },
      conversation_id: { type: 'string', description: 'Continue an earlier delegate conversation for the same task (preferred over a new delegate call). Leave it out only for an unrelated new task' },
      run_in_background: { type: 'boolean', description: 'Default true: return at once and get notified when the task finishes. false blocks until it is done' },
      skills: {
        type: 'array',
        items: { type: 'string' },
        description:
          "Skills to give the delegate, by the names you know them by. Each one's instructions are appended to the first message of a new delegate conversation (ignored when continuing an existing one). The delegate has no other skills, so pass any the task needs",
      },
    },
    required: ['description', 'prompt'],
  },
  annotations: READ_ONLY,
  _meta: ALWAYS_LOAD,
};

/** base：出厂定义，或套过覆盖的同结构定义 */
export function delegateTool(agents: DelegateAgent[], base: typeof DELEGATE_TOOL_BASE = DELEGATE_TOOL_BASE) {
  const featured = FEATURED_AGENTS.map((name) => agents.find((a) => a.name === name)).filter(
    (a): a is DelegateAgent => !!a,
  );
  const agent = base.inputSchema.properties.agent;
  const description = featured.length
    ? agent.description.replace(AGENT_LIST_PLACEHOLDER, () => featured.map((a) => `- ${a.name}: ${a.description}`).join('\n'))
    : AGENT_DESC_PLAIN;
  return {
    ...base,
    inputSchema: { ...base.inputSchema, properties: { ...base.inputSchema.properties, agent: { ...agent, description } } },
  };
}

export const DELEGATE_TOOL = delegateTool(BUILTIN_AGENTS);

export const DELEGATE_SEND_TOOL = {
  name: 'delegate_send',
  description: [
    'Send a message to an existing delegate conversation, keeping its context.',
    '',
    "- Running, mode steer (default): interrupts the agent's current turn and immediately re-prompts it with your message. Its history is kept; a tool call in progress gets up to 30 seconds to finish, then is aborted. If the turn cannot be interrupted yet (still starting up, or waiting for a free slot), the message is queued instead; the reply says which happened.",
    '- Running, mode queue: runs after the current turn ends; the final result contains every reply. Messages still queued when the delegate stops or fails are listed in its result as unsent.',
    '- Finished or stopped: resumes the conversation in the background, and you are notified when it finishes.',
    '',
    'Returns immediately. Your plain text output is not visible to the agent; to send it a correction or more work, call this rather than launching a new delegate.',
  ].join('\n'),
  inputSchema: {
    type: 'object',
    properties: {
      conversation_id: { type: 'string', description: 'conversation_id of the delegate conversation' },
      message: { type: 'string', description: 'The follow-up instructions' },
      mode: { type: 'string', enum: ['steer', 'queue'], description: 'How to deliver to a running delegate; default steer' },
    },
    required: ['conversation_id', 'message'],
  },
  annotations: READ_ONLY,
  _meta: ALWAYS_LOAD,
};

export const DELEGATE_STOP_TOOL = {
  name: 'delegate_stop',
  description: [
    '- Stops a running delegate by its conversation_id, foreground or background',
    '- Returns the tail of what it produced so far plus a result_id; read the full partial output with delegate_result. Files it already changed stay changed',
    '- No completion notification follows; resume it later with delegate_send',
  ].join('\n'),
  inputSchema: {
    type: 'object',
    properties: { conversation_id: { type: 'string', description: 'conversation_id of the delegate conversation' } },
    required: ['conversation_id'],
  },
  annotations: READ_ONLY,
  _meta: ALWAYS_LOAD,
};

export const DELEGATE_RESULT_TOOL = {
  name: 'delegate_result',
  description: [
    'Read the full result of a finished background delegate by the result_id in its <delegate-notification>.',
    '',
    '- A result_id exists only once the delegate has finished, so this cannot check progress: wait for the notification.',
    '- The notification carries only the id so it does not derail you: read the result when you reach the point of using it, and before you report on or build upon that work.',
    '- Long results come in parts: pass the offset it gives you to continue.',
  ].join('\n'),
  inputSchema: {
    type: 'object',
    properties: {
      result_id: { type: 'string', description: 'result_id from the completion notification' },
      offset: { type: 'number', description: 'Character position to start from; default 0' },
    },
    required: ['result_id'],
  },
  annotations: READ_ONLY,
  _meta: ALWAYS_LOAD,
};

export const DELEGATE_AGENTS_TOOL = {
  name: 'delegate_agents',
  description: 'List the agents delegate can run and what each one is for. Optional query filters by name or description.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Optional filter matching agent name or description' },
    },
  },
  annotations: READ_ONLY,
};

export const DELEGATE_TOOLS = [DELEGATE_TOOL, DELEGATE_SEND_TOOL, DELEGATE_STOP_TOOL, DELEGATE_RESULT_TOOL, DELEGATE_AGENTS_TOOL];
/** 带 mcp__cosyee__ 前缀的完整工具名（放行权限用） */
export const DELEGATE_TOOL_NAMES = DELEGATE_TOOLS.map((t) => `mcp__${MCP_SERVER}__${t.name}`);
/** 跟随 delegate 一起启停的辅助工具（不允许单独停用） */
export const DELEGATE_AUX_TOOL_NAMES: readonly string[] = DELEGATE_TOOL_NAMES.filter((n) => n !== DELEGATE_TOOL_NAME);

/**
 * 仅与 Claude 原生子代理 / Agent Teams 相关的内置工具：
 * - Agent（别名 Task）：启动原生子代理（整条停用后 CLI 会恢复内置 WebFetch）
 * - SendMessage / ListAgents（别名 ListPeers）：给原生子代理 / teammates 发消息、列出它们
 * - TeamCreate / TeamDelete：旧版 CLI 的 Agent Teams 工具（保留兼容）
 * 注意：TaskStop、Monitor 等后台 Bash 也会用到的工具不能加入。
 */
export const NATIVE_SUBAGENT_TOOLS: readonly string[] = [
  'Agent',
  'SendMessage',
  'ListAgents',
  'TeamCreate',
  'TeamDelete',
];

export const DELEGATE_WARN_SUBTYPE = 'cosyee_delegate_warn';

/** 委派过程里的非致命告警（落盘进过程记录，便于排查 set_model 失败 / 零用量沉默等） */
export function delegateWarnEvent(toolUseId: string, message: string, at: number = Date.now()): Json {
  return {
    type: 'system',
    subtype: DELEGATE_WARN_SUBTYPE,
    parent_tool_use_id: toolUseId,
    message,
    at,
  };
}

/** 告诉前端某次子代理调用实际用的模型 / 强度（调用参数里看不到补上的默认值） */
export function agentParamsEvent(toolUseId: string, model: string | null | undefined, effort: string | null | undefined): Json {
  return { type: 'system', subtype: 'cosyee_agent_params', tool_use_id: toolUseId, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

/** 委派实际用的后端 / 账号 / 模型 / 强度（DelegateRunRoute 的事件形状） */
export function delegateRouteEvent(
  toolUseId: string,
  r: {
    backend: string;
    accountId: string;
    model?: string | null;
    effort?: string | null;
    /** 配置的路线没能开始、换了默认重跑（skipped = 一开始就判为不可用、没去跑）：原因与原来的后端 / 账号 / 模型 */
    fallback?: { reason: string; from: { backend: string; accountId: string; model: string | null }; to: 'default' | 'accountDefault'; skipped?: boolean };
  },
): Json {
  return {
    type: 'system',
    subtype: DELEGATE_ROUTE_SUBTYPE,
    tool_use_id: toolUseId,
    backend: r.backend,
    account_id: r.accountId,
    ...(r.model ? { model: r.model } : {}),
    ...(r.effort ? { effort: r.effort } : {}),
    ...(r.fallback
      ? {
          fallback: {
            reason: r.fallback.reason,
            to: r.fallback.to,
            ...(r.fallback.skipped ? { skipped: true } : {}),
            from: { backend: r.fallback.from.backend, account_id: r.fallback.from.accountId, ...(r.fallback.from.model ? { model: r.fallback.from.model } : {}) },
          },
        }
      : {}),
  };
}

export type RunFn = (o: BackendRunOptions) => Promise<BackendResult>;

const toolError = (text: string): Json => ({ content: [{ type: 'text', text }], isError: true });

export interface CosyeeMcpExtraTool {
  def: Json;
  call(args: Json, meta: { toolUseId: string | undefined }): Promise<Json>;
}

function validReportTargetsHint(): string {
  const skills = Object.keys(SKILL_DIR_BY_NAME)
    .map((n) => `skill:cosyee:${n}`)
    .join(', ');
  const agents = BUILTIN_AGENT_NAMES.map((n) => `agent:${n}`).join(', ');
  const tools = OWN_TOOL_NAMES.map((n) => `tool:${n}`).join(', ');
  return [
    'Valid built-in targets:',
    `- Skills: ${skills}`,
    `- Agents: ${agents}`,
    '- Delegate: delegate:guidance, delegate:progress, config:delegate',
    `- Tools: ${tools}`,
  ].join('\n');
}

const ISSUE_LAYER_SET: ReadonlySet<string> = new Set(ISSUE_LAYERS);

/** 构造 report_issue 额外工具（延迟加载，不含 ALWAYS_LOAD；供 Runner 注册到 CosyeeMcp.extra） */
export function createReportIssueTool(
  evolve: Pick<EvolveService, 'reportIssue'> | undefined,
  sessionId: string,
): CosyeeMcpExtraTool {
  return {
    def: REPORT_ISSUE_TOOL as unknown as Json,
    call: async (args) => {
      if (!evolve) return toolError('Issue reporting service is not available.');
      const target = typeof args?.target === 'string' ? args.target.trim() : '';
      if (!isBuiltinTarget(target)) {
        return toolError(
          `Invalid target "${target}". Only built-in targets can be reported (not third-party skills/tools or evolve itself).\n${validReportTargetsHint()}`,
        );
      }
      const kind = typeof args?.kind === 'string' ? args.kind.trim() : '';
      const title = typeof args?.title === 'string' ? args.title.trim() : '';
      let layer: IssueLayer | undefined;
      if (args?.layer !== undefined) {
        if (typeof args.layer !== 'string') {
          return toolError(`Invalid layer "${String(args.layer)}". Must be one of: ${ISSUE_LAYERS.join(', ')}.`);
        }
        const rawLayer = args.layer.trim();
        if (rawLayer) {
          if (!ISSUE_LAYER_SET.has(rawLayer)) {
            return toolError(`Invalid layer "${rawLayer}". Must be one of: ${ISSUE_LAYERS.join(', ')}.`);
          }
          layer = rawLayer as IssueLayer;
        }
      }
      const suggestion = typeof args?.suggestion === 'string' && args.suggestion.trim() ? args.suggestion.trim() : undefined;
      const severe = typeof args?.severe === 'boolean' ? args.severe : undefined;
      const evidence_note =
        typeof args?.evidence_note === 'string' && args.evidence_note.trim() ? args.evidence_note.trim() : undefined;
      const issue = evolve.reportIssue({
        target,
        kind: kind as IssueKind,
        title,
        ...(layer !== undefined ? { layer } : {}),
        ...(suggestion !== undefined ? { suggestion } : {}),
        ...(severe !== undefined ? { severe } : {}),
        ...(evidence_note !== undefined ? { evidence_note } : {}),
        sessionId,
      });
      if (!issue) {
        return {
          content: [{ type: 'text', text: 'Self-improvement is currently disabled; issue was not recorded.' }],
        };
      }
      return {
        content: [
          {
            type: 'text',
            text: `Recorded issue ${issue.id} for ${issue.target} (kind: ${issue.kind}, count: ${issue.count}${issue.severe ? ', severe' : ''}).`,
          },
        ],
      };
    },
  };
}

/** 套上 tools.json 里这个工具的覆盖；没有覆盖或覆盖不合法（上报）时用原定义 */
function overridden<T>(base: T, overrides: Record<string, unknown>, placeholders?: string[]): T {
  const def = base as unknown as ToolDef;
  if (!Object.hasOwn(overrides, def.name)) return base;
  const r = applySchemaOverride(def, overrides[def.name], placeholders ? { placeholders } : {});
  if (r.ok) return r.tool as unknown as T;
  reportInvalidToolOverride(def.name, r.errors);
  return base;
}

export class CosyeeMcp {
  private readonly jobs: DelegateJobs;
  private readonly ctx: () => DelegateCtx;
  private readonly getAgents: () => DelegateAgent[];
  private readonly extra: CosyeeMcpExtraTool[];
  /** 以下在构造时冻结，进程内不变（中途改会让提示词缓存整段失效）；新建实例才读新内容 */
  readonly guidance: string;
  private readonly delegateBase: typeof DELEGATE_TOOL_BASE;
  private readonly staticDefs: Json[];
  private readonly extraDefs: Json[];
  /** 进行中的 tools/call（前台调用）：JSON-RPC id -> 取消器 */
  private inflight = new Map<string, AbortController>();

  /** jobs：任务状态机（共享、长寿）；ctx：每次调用时读取工作目录 / 后端 / 默认模型 / 智能体范围；agents 缺省时每次 tools/list 按 ctx().agents 动态扫描 */
  constructor(o: {
    jobs: DelegateJobs;
    ctx: () => DelegateCtx;
    agents?: DelegateAgent[] | (() => DelegateAgent[]);
    extra?: CosyeeMcpExtraTool[];
  }) {
    this.jobs = o.jobs;
    this.ctx = o.ctx;
    this.extra = o.extra ?? [];
    this.guidance = guidanceTemplate();
    const overrides = toolOverrides();
    this.delegateBase = overridden(DELEGATE_TOOL_BASE, overrides, [AGENT_LIST_PLACEHOLDER]);
    this.staticDefs = DELEGATE_TOOLS.slice(1).map((t) => overridden<Json>(t, overrides));
    this.extraDefs = this.extra.map((e) => overridden<Json>(e.def, overrides));
    const raw = o.agents;
    this.getAgents =
      typeof raw === 'function'
        ? raw
        : Array.isArray(raw)
          ? () => raw
          : () => {
              try {
                return listAgents(this.ctx().agents);
              } catch {
                return BUILTIN_AGENTS;
              }
            };
  }

  async handle(msg: Json): Promise<Json> {
    const id = msg?.id;
    const method = msg?.method;
    const params: Json = msg?.params && typeof msg.params === 'object' ? msg.params : {};
    if (id === undefined || id === null) {
      // 通知：notifications/cancelled 中止对应调用，其余只确认
      if (method === 'notifications/cancelled') this.inflight.get(String(params.requestId))?.abort();
      return { jsonrpc: '2.0', id: 0, result: {} };
    }
    const ok = (result: Json): Json => ({ jsonrpc: '2.0', id, result });
    switch (method) {
      case 'initialize':
        return ok({
          protocolVersion: params.protocolVersion ?? '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: MCP_SERVER, version: '1' },
        });
      case 'tools/list':
        return ok({ tools: [delegateTool(this.getAgents(), this.delegateBase), ...this.staticDefs, ...this.extraDefs] });
      case 'tools/call':
        return ok(await this.call(id, params));
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${String(method)}` } };
    }
  }

  /** 中止所有进行中的调用（会话进程退出时）。只中止「等待」：后台任务本身继续跑 */
  abortAll(): void {
    for (const c of this.inflight.values()) c.abort();
  }

  private async call(id: string | number, params: Json): Promise<Json> {
    const name = String(params.name);
    const a: Json = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    const meta: Json = params._meta && typeof params._meta === 'object' ? params._meta : {};
    const toolUseId = typeof meta['claudecode/toolUseId'] === 'string' ? meta['claudecode/toolUseId'] : '';
    const extraTool = this.extra.find((e) => e.def?.name === name);
    if (extraTool) {
      try {
        return await extraTool.call(a, { toolUseId: toolUseId || undefined });
      } catch (e) {
        return toolError(e instanceof Error ? e.message : String(e));
      }
    }
    if (!DELEGATE_TOOLS.some((t) => t.name === name)) return toolError(`未知工具: ${name}`);
    const key = String(id);
    const ctl = new AbortController();
    this.inflight.set(key, ctl);
    try {
      return await this.jobs.callTool(name, a, this.ctx(), toolUseId, ctl.signal);
    } catch (e) {
      return toolError(e instanceof Error ? e.message : String(e));
    } finally {
      if (this.inflight.get(key) === ctl) this.inflight.delete(key);
    }
  }
}
