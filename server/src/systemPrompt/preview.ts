// 自我优化面板「Prompt」页预览：与运行时共用 assemble.ts / manager.appPromptParts / agentPromptSegments，不另写拼装逻辑。
import {
  DELEGATE_BACKEND_IDS,
  isDelegateBackendId,
  type DelegatePromptPreview,
  type GlobalPromptPreview,
  type MainPromptPreview,
  type PreviewSegment,
  type PreviewTool,
  type PromptSegment,
} from '@cosyee/shared';
import { SESSION_SEND_TOOL } from '../collab/sessionMsg.js';
import { agentPromptSegments, type DelegateAgent } from '../delegate/agents.js';
import {
  AGENT_LIST_PLACEHOLDER,
  applyToolOverride,
  CONFIRM_INTENT_TOOL,
  DELEGATE_AGENTS_TOOL,
  DELEGATE_RESULT_TOOL,
  DELEGATE_SEND_TOOL,
  DELEGATE_STOP_TOOL,
  DELEGATE_TOOL_BASE,
  RECORD_DECISION_TOOL,
  REQUEST_COMPACTION_TOOL,
} from '../delegate/mcp.js';
import type { ToolDef } from '../delegate/schemaOverride.js';
import { toolOverrides } from '../delegate/texts.js';
import { PREVIEW_MAIN_HOST_TOOLS } from '../engine/tools/registry.js';
import { currentEvolveWrapper } from '../evolve/skill.js';
import { readGlobalInjection } from '../hello/global.js';
import { delegateChannelNote } from './delegate.js';

export const MAIN_BACKEND_NOTE =
  '后端内置（Claude Code 自带系统提示与工具说明），第一次请求后可在会话的系统提示词里看到';

export class PromptPreviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PromptPreviewError';
  }
}

export interface PromptPreviewDeps {
  /** 主会话当前各段（通常为 manager.appPromptParts） */
  appPromptParts: (sessionId: string) => PromptSegment[];
  /** 可用子代理列表（含内置与磁盘自定义） */
  listAgents: () => readonly DelegateAgent[];
  /** 自我优化是否开启（与 jobs.ts 同源）；缺省为 false */
  evolveEnabled?: () => boolean;
  /** 自我优化包装脚本路径（测试可覆盖，默认 currentEvolveWrapper） */
  evolveWrapper?: () => string | null;
  /** tools.json 覆盖（测试可覆盖，默认 toolOverrides） */
  toolOverrides?: () => Record<string, unknown>;
}

const MAIN_SEG_TARGET: Readonly<Record<string, string>> = {
  'main:delegate': 'delegate:guidance',
  'main:global': 'global:injection',
};

interface MainToolSpec {
  def: ToolDef;
  condition?: string;
  placeholders?: string[];
  overridable: boolean;
  target?: string;
}

const PREVIEW_TOOL_DEFS: Readonly<Record<string, { def: ToolDef; placeholders?: string[] }>> = {
  delegate: { def: DELEGATE_TOOL_BASE as unknown as ToolDef, placeholders: [AGENT_LIST_PLACEHOLDER] },
  delegate_send: { def: DELEGATE_SEND_TOOL as unknown as ToolDef },
  delegate_stop: { def: DELEGATE_STOP_TOOL as unknown as ToolDef },
  delegate_result: { def: DELEGATE_RESULT_TOOL as unknown as ToolDef },
  delegate_agents: { def: DELEGATE_AGENTS_TOOL as unknown as ToolDef },
  request_compaction: { def: REQUEST_COMPACTION_TOOL as unknown as ToolDef },
  session_send: { def: SESSION_SEND_TOOL as unknown as ToolDef },
  confirm_intent: { def: CONFIRM_INTENT_TOOL as unknown as ToolDef },
  record_decision: { def: RECORD_DECISION_TOOL as unknown as ToolDef },
};

/** 主会话 cosyee MCP 工具清单，顺序与实际工具定义一致，从统一宿主工具登记表派生 */
const MAIN_TOOL_SPECS: readonly MainToolSpec[] = PREVIEW_MAIN_HOST_TOOLS.map((entry) => {
  const meta = PREVIEW_TOOL_DEFS[entry.name]!;
  return {
    def: meta.def,
    ...(meta.placeholders ? { placeholders: meta.placeholders } : {}),
    ...(entry.previewCondition ? { condition: entry.previewCondition } : {}),
    overridable: entry.overridable,
    ...(entry.promptTarget ? { target: entry.promptTarget } : {}),
  };
});

function effectiveToolDescription(spec: MainToolSpec, overrides: Record<string, unknown>): string {
  const { def, placeholders, overridable } = spec;
  if (!overridable) return def.description;
  return applyToolOverride(def, overrides, {
    ...(placeholders ? { placeholders } : {}),
    report: false,
  }).description;
}

/** 主会话系统提示词与 MCP 工具描述预览 */
export function mainPromptPreview(
  deps: Pick<PromptPreviewDeps, 'appPromptParts' | 'toolOverrides'>,
  sessionId: string | null,
): MainPromptPreview {
  const segments: PreviewSegment[] = deps.appPromptParts(sessionId ?? '').map((seg) => {
    const target = MAIN_SEG_TARGET[seg.id];
    return target ? { ...seg, target } : { ...seg };
  });
  const overrides = (deps.toolOverrides ?? toolOverrides)();
  const tools: PreviewTool[] = MAIN_TOOL_SPECS.map((spec) => ({
    name: spec.def.name,
    description: effectiveToolDescription(spec, overrides),
    ...(spec.target ? { target: spec.target } : {}),
    ...(spec.condition ? { condition: spec.condition } : {}),
  }));
  return {
    view: 'main',
    backendNote: MAIN_BACKEND_NOTE,
    segments,
    tools,
  };
}

/** 子代理系统提示词、发送通道与首条消息结构预览 */
export function delegatePromptPreview(
  deps: Pick<PromptPreviewDeps, 'listAgents' | 'evolveEnabled' | 'evolveWrapper'>,
  backend: string,
  agentName: string,
): DelegatePromptPreview {
  if (!isDelegateBackendId(backend)) {
    throw new PromptPreviewError(`未知委派后端: ${backend}`);
  }
  const agents = deps.listAgents();
  const agent = agents.find((a) => a.name === agentName);
  if (!agent) {
    throw new PromptPreviewError(`未知子代理: ${agentName}`);
  }
  const evolveCli = deps.evolveEnabled?.() ? (deps.evolveWrapper ?? currentEvolveWrapper)() : null;
  const channel = delegateChannelNote(backend);
  const subTarget = (id: string): string | undefined => {
    if (id === 'sub:agent') return `agent:${agent.name}`;
    if (id === 'sub:notes') return 'delegate:guidance';
    if (id === 'sub:global') return 'global:injection';
    return undefined;
  };
  const segments: PreviewSegment[] = agentPromptSegments(agent, evolveCli, backend).map((seg) => {
    const target = subTarget(seg.id);
    return target ? { ...seg, target } : { ...seg };
  });
  const firstMessage: { id: string; title: string; note?: string }[] = [
    ...(channel.message ? [{ id: 'system', title: '系统提示（本页上方各段）', note: channel.text }] : []),
    { id: 'env', title: '环境上下文', note: '工作目录、是否 git 仓库与安全提示（<system-reminder>）' },
    {
      id: 'instructions',
      title: '项目指令（CLAUDE.md、AGENTS.md）',
      note: agent.omitClaudeMd ? '当前代理已跳过（omitClaudeMd）' : '用户与项目指令文件（<system-reminder>）',
    },
    {
      id: 'git',
      title: 'git 状态',
      note: agent.omitGitStatus ? '当前代理已跳过（omitGitStatus）' : '分支、改动文件与最近提交快照（<system-reminder>）',
    },
    { id: 'date', title: '日期', note: '当前本地日期（<system-reminder>）' },
    { id: 'task', title: '任务正文', note: '主会话通过 delegate 传入的 prompt' },
    { id: 'skills', title: '自动注入的 skill', note: '代理自带或调用方指定的 skill 正文（<skill-content>）' },
  ];
  return {
    view: 'sub',
    backend,
    agent: agent.name,
    channel,
    segments,
    firstMessage,
    backends: [...DELEGATE_BACKEND_IDS],
    agents: agents.map((a) => ({ name: a.name, description: a.description })),
  };
}

/** 用户偏好（主会话 / 子代理）预览 */
export function globalPreview(readGlobal: (who: 'main' | 'sub') => string = readGlobalInjection): GlobalPromptPreview {
  return {
    view: 'pref',
    main: readGlobal('main'),
    sub: readGlobal('sub'),
  };
}
