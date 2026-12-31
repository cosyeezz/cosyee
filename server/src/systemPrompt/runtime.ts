import fs from 'node:fs';
import path from 'node:path';
import type { PromptSegment, SkillMode, ToolPolicy } from '@cosyee/shared';
import { discoveryPrompt, searchTool } from '../capabilities/bridge.js';
import type { CapabilitySession } from '../capabilities/session.js';
import { reportPrompt } from '../claude/runnerTypes.js';
import { agentRoles, listAgents, roleFacts, type DelegateAgent } from '../delegate/agents.js';
import { guidanceTemplate } from '../delegate/texts.js';
import { delegateTools } from '../promptEngineering/delegateGuidance.js';
import { toolAllowed, toolCategory } from '../engine/resources/tools.js';
import { adapterPolicy } from '../engine/adapters/declarations.js';
import type { EngineId } from '../engine/types.js';
import { readGlobalInjection } from '../hello/global.js';
import { notesPrompt } from '../notes/index.js';
import { baseClaudeHome } from '../paths.js';
import type { CavemanLevel } from '../toolkit/caveman.js';
import {
  assembleMainPrompt,
  joinPromptSegments,
  type MainPromptOptions,
} from './assemble.js';

export interface MainPromptInput {
  engine: EngineId;
  executionMode?: MainPromptOptions['executionMode'];
  ephemeral?: boolean;
  /** 有效工具策略（与真实启动口径一致） */
  toolsPolicy: ToolPolicy;
  /**
   * 判断指定宿主工具是否可用（含定义存在、MCP 未移除、工具策略允许）。
   * 缺省时按 toolsPolicy 与工具分类判定。
   */
  toolAllowed?: (name: string) => boolean;
  agentBinding?: import('../engine/shared/agentToolNames.js').AgentBinding;
  /** 纪要目录或惰性获取回调；仅在 record_decision 允许时才求值 */
  notesDir?: string | (() => string | undefined);
  disabledAgents?: readonly string[];
  /** Authorized role snapshot used to build AgentStart.type. */
  agents?: readonly DelegateAgent[];
  peer?: string;
  caveman?: CavemanLevel | null;
  evolveEnabled?: boolean;
  cwd?: string;
  configDir?: string;
  pluginDir?: string;
  skillOverrides?: Readonly<Record<string, SkillMode>>;
  capabilities?: CapabilitySession;
}

export interface MainPromptResult {
  segments: PromptSegment[];
  text: string;
}

/** Codex 和 Pi 自己不读（或读不全）CLAUDE.md，由宿主附在提示词后面。 */
function claudeMemorySegments(engine: EngineId, cwd: string | undefined): PromptSegment[] {
  if (!cwd || !adapterPolicy(engine)?.prompt?.injectMemory) return [];
  const entries: ReadonlyArray<{ id: string; title: string; file: string }> = [
    { id: 'main:claude-md:global', title: '全局 CLAUDE.md', file: path.join(baseClaudeHome(), 'CLAUDE.md') },
    { id: 'main:claude-md:project', title: '项目 CLAUDE.md', file: path.join(cwd, 'CLAUDE.md') },
    { id: 'main:claude-md:project-local', title: '项目 .claude/CLAUDE.md', file: path.join(cwd, '.claude', 'CLAUDE.md') },
  ];
  const segments: PromptSegment[] = [];
  for (const item of entries) {
    try {
      const content = fs.readFileSync(item.file, 'utf8');
      if (content) {
        segments.push({
          id: item.id,
          title: item.title,
          text: content,
          source: { kind: 'user', ref: item.file },
          condition: 'Codex / Pi 附加 CLAUDE.md',
          editable: 'direct',
        });
      }
    } catch {
      /* 文件不存在时跳过 */
    }
  }
  return segments;
}

/** 主提示词唯一装配入口：准备输入并拼装各段，返回带来源标记的分段与全文。 */
export function composeMainPrompt(input: MainPromptInput): MainPromptResult {
  if (input.ephemeral) return { segments: [], text: '' };

  const allowed = input.toolAllowed ?? ((name: string) => toolAllowed(input.toolsPolicy, name, toolCategory(name)));
  const decisionTool = allowed('record_decision');
  const notesDir = allowed('record_decision')
    ? (typeof input.notesDir === 'function' ? input.notesDir() : input.notesDir)
    : undefined;

  const disabled = input.disabledAgents ?? [];
  const tools = input.agentBinding ? Object.fromEntries(input.agentBinding.entries.flatMap(e =>
    e.available && e.actual && allowed(e.logical) ? [[e.logical, e.actual]] : [])) : delegateTools(input.engine, allowed);
  const roles = tools.AgentStart && tools.AgentList
    ? agentRoles(input.agents ?? listAgents({ configDir: input.configDir ?? '', cwd: input.cwd ?? '', disabled }))
      .filter(a => !disabled.includes(a.name))
    : [];
  const options: MainPromptOptions = {
    engine: input.engine,
    executionMode: input.executionMode ?? 'standard',
    decisionTool,
    interactionAllowed: allowed,
    notesPrompt: notesDir ? notesPrompt(notesDir) : undefined,
    delegate: roles.length
      ? { enabled: new Map(roles.map(a => [a.name, roleFacts(a)])), template: guidanceTemplate(), tools }
      : null,
    global: readGlobalInjection('main'),
    caveman: input.caveman ?? null,
    peer: input.peer ?? '',
    report: reportPrompt(input.evolveEnabled ?? true),
    cwd: input.cwd,
    configDir: input.configDir,
    pluginDir: input.pluginDir,
    skillOverrides: input.skillOverrides,
  };

  const segments = assembleMainPrompt(options).filter((s) => s.id !== 'main:skills');

  const discovery = input.capabilities ? discoveryPrompt(input.capabilities, allowed(searchTool.name)) : '';
  if (discovery) {
    segments.push({
      id: 'main:discovery',
      title: '能力发现',
      text: discovery,
      source: { kind: 'code', ref: 'server/src/capabilities/bridge.ts:discoveryPrompt' },
      condition: '启用能力发现时',
      editable: 'code',
    });
  }

  segments.push(...claudeMemorySegments(input.engine, input.cwd));

  return { segments, text: joinPromptSegments(segments) };
}
