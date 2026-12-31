// 主会话与子代理系统提示词拼装。agy / pi / codex 主会话额外读取技能与项目记忆。
import fs from 'node:fs';
import { hostToolEntry } from '../engine/tools/registry.js';
import { mainPolicies, interactionLines, eventText } from '../promptEngineering/catalog.js';
import path from 'node:path';
import { builtinSkills, listDiskSkills, skillDescription } from '../skillsDisk.js';
import type { EngineId } from '../engine/types.js';
import { baseClaudeHome, builtinResourceRoot, projectsDir } from '../paths.js';
import { encodeCwdCandidates } from '../engine/shared/pathIds.js';
import { adapterPolicy } from '../engine/adapters/declarations.js';
import { engineTools, BUILTIN_SKILLS, type SkillMode, type PromptEditable, type PromptSegment, type PromptSourceKind } from '@cosyee/shared';
import { AGY_DELEGATE_SYSTEM_PROMPT } from '../accounts/agy-prompt.js';
import { BUILTIN_AGENTS } from '../delegate/agents.js';
import { renderGuidance } from '../delegate/texts.js';
import { delegateTools, type DelegateTools } from '../promptEngineering/delegateGuidance.js';
import { cavemanLine, type CavemanLevel } from '../toolkit/caveman.js';

/** 主会话【回复】块的固定行（精简规则按 caveman 档位追加在末尾） */
export const REPLY_PROMPT = [
  '【回复】',
  '- 引用文件用 Markdown 链接 [文件名](路径)，绝对路径、正斜杠；指定行写成 (路径:行号)；路径含空格用 <> 包住；文件链接不放进反引号。',
  '- 让用户执行的命令放进标了 shell 语言的代码块（如 ```powershell）。',
].join('\n');

/** 主会话【工作方式】块的各行常量（按纪要工具可用性取行） */
export const WORK_PROMPT = {
  heading: '【工作方式】',
  discuss: '- 讨论：按主题分类讲清楚；某一类里有需要用户选的，就地写出选项和推荐，不集中罗列到末尾。',
  decision:
    '- 留档：有新的要求、决定或重要结论时，用 record_decision 直接追加一句简短、独立可懂的自然语言。',
} as const;

export function enabledDelegateCoreAgents(disabled: readonly string[] = []): Set<string> {
  return new Set(BUILTIN_AGENTS.map(a => a.name).filter(name => !disabled.includes(name)));
}

export interface SkillScope {
  /** Supplied by the host for engines with the existing Skill handler. */
  capabilities?: import('../capabilities/session.js').CapabilitySession;
  cwd?: string;
  configDir?: string;
  pluginDir?: string;
  /** 会话的有效映射，含手动、重叠和强制关闭的技能。 */
  skillOverrides?: Readonly<Record<string, SkillMode>>;
}

export function visibleSkills(scope: SkillScope) {
  const skills = new Map<string, string>();
  const plugin = scope.pluginDir ?? builtinResourceRoot();
  for (const s of builtinSkills(plugin)) skills.set(s.name, s.dir);
  for (const s of listDiskSkills(scope.configDir ?? baseClaudeHome(), scope.cwd ?? null)) {
    if (!skills.has(s.name)) skills.set(s.name, s.dir);
  }
  return Array.from(skills, ([name, dir]) => ({ name, dir }))
    .filter(({ name }) => (scope.skillOverrides?.[name] ?? (BUILTIN_SKILLS.includes(name) ? 'on' : 'off')) === 'on')
    .map(({ name, dir }) => ({ name, dir, description: skillDescription(dir) ?? '' }));
}

export interface MainPromptOptions extends SkillScope {
  engine?: EngineId;
  executionMode?: 'standard' | 'ultra';
  decisionTool: boolean;
  interactionAllowed?: (name: string) => boolean;
  notesPrompt?: string;
  delegate: { enabled: ReadonlyMap<string, string>; template: string; tools?: DelegateTools } | null;
  /** readGlobalInjection('main') 结果 */
  global: string;
  caveman: CavemanLevel | null;
  peer: string;
  report: string;
}

export interface DelegatePromptOptions {
  agentName: string;
  agentPrompt: string;
  agentSource: { kind: PromptSourceKind; ref: string };
  notes: string;
  /** readGlobalInjection('sub') 结果 */
  global: string;
  report: string;
  /** 可选；传 'agy' 时前置后端自带段供面板展示（运行时拼接由引擎 agy 适配器负责，agentSystemPrompt 不传以免重复） */
  backend?: string;
}

function editableOfSource(kind: PromptSourceKind): PromptEditable {
  if (kind === 'factory') return 'evolve';
  if (kind === 'user') return 'direct';
  return kind;
}

/** 拼装主会话追加系统提示词各段：回复 → 主代理职责 → 工作方式 → 委派及模式 → 用户偏好 → 跨机委派 → 问题上报 */
export function assembleMainPrompt(opts: MainPromptOptions): PromptSegment[] {
  const segs: PromptSegment[] = [];
  const policies = mainPolicies(opts.executionMode ?? 'standard', Array.from(opts.delegate?.enabled.keys() ?? []));

  const replyText = opts.caveman ? `${REPLY_PROMPT}\n${cavemanLine(opts.caveman)}` : REPLY_PROMPT;
  segs.push({
    id: 'main:reply',
    title: '回复',
    text: replyText,
    source: { kind: 'code', ref: 'server/src/systemPrompt/assemble.ts:REPLY_PROMPT' },
    ...(opts.caveman ? { condition: '开启回复精简时' } : {}),
    editable: 'code',
  });

  segs.push({
    id: 'main:delivery', title: '主代理职责', text: policies.delivery,
    source: { kind: 'code', ref: 'server/src/systemPrompt/mainPolicies.ts:DELIVERY_POLICY' },
    editable: 'code',
  });

  const workLines: string[] = [WORK_PROMPT.heading, WORK_PROMPT.discuss];
  if (opts.notesPrompt) workLines.push(opts.notesPrompt);
  else if (opts.notesPrompt === undefined && opts.decisionTool) workLines.push(WORK_PROMPT.decision);
  segs.push({
    id: 'main:work',
    title: '工作方式',
    text: workLines.join('\n'),
    source: { kind: 'code', ref: 'server/src/systemPrompt/assemble.ts:WORK_PROMPT' },
    editable: 'code',
  });

  if (opts.delegate !== null) {
    const tools = opts.delegate.tools ?? delegateTools(opts.engine ?? 'claude', () => true);
    const guidance = renderGuidance(opts.delegate.template, opts.delegate.enabled, tools);
    if (guidance) {
      segs.push({
        id: 'main:delegate',
        title: '委派',
        text: guidance,
        source: { kind: 'factory', ref: 'delegate/prompts/guidance.md' },
        condition: '委派工具启用时',
        editable: 'evolve',
      });
      if (policies.ultra) {
        segs.push({
          id: 'main:ultra', title: 'Ultra 模式', text: policies.ultra,
          source: { kind: 'code', ref: 'server/src/systemPrompt/mainPolicies.ts:ULTRA_POLICY' },
          condition: 'Ultra 模式且委派已启用并有可用角色时', editable: 'code',
        });
      }
    }
  }

  const global = opts.global.trim();
  if (global) {
    segs.push({
      id: 'main:global',
      title: '用户偏好',
      text: global,
      source: { kind: 'user', ref: 'hello/global.md' },
      condition: '配置了主会话用户偏好时',
      editable: 'direct',
    });
  }

  const peer = opts.peer.trim();
  if (peer) {
    segs.push({
      id: 'main:peer',
      title: '跨机委派',
      text: peer,
      source: { kind: 'code', ref: 'server/src/claude/manager.ts:peerPromptOf' },
      condition: '跨机委派会话',
      editable: 'code',
    });
  }

  const report = opts.report.trim();
  if (report) {
    segs.push({
      id: 'main:report',
      title: '问题上报',
      text: report,
      source: { kind: 'code', ref: 'server/src/delegate/texts.ts:execIssueText' },
      condition: '开启自我优化时',
      editable: 'code',
    });
  }

  if (opts.engine && engineTools(opts.engine).route !== 'sdk') {
    const prompt = adapterPolicy(opts.engine)?.prompt;
    const kit = prompt?.prefix ?? 'mcp__cosyee__';
    const prefix = kit || 'mcp__cosyee__';
    for (const seg of segs) {
      if (seg.id === 'main:work') {
        seg.text = seg.text.replace(/(?:mcp__cosyee__|\b)(record_decision|request_compaction)\b/g, prefix + '$1');
      }
    }
    const tools: Record<string, string> = {};
    for (const name of ['AskUserQuestion', 'Skill']) {
      if (hostToolEntry(name)?.bridgeExcludeEngines?.includes(opts.engine)) continue;
      if (opts.interactionAllowed?.(name) !== false) tools[name] = kit + name;
    }
    const lines = interactionLines('engine-tools', tools);
    if (prompt?.agentRestriction) lines.push(prompt.agentRestriction);
    // Kiro CLI 还不能按会话核对技能，不列出来。
    const skills = prompt?.omitSkills || !tools.Skill ? [] : visibleSkills(opts);
    if (skills.length) {
      lines.push(...interactionLines('visible-skills', tools));
      for (const skill of skills) lines.push('- ' + skill.name + ' ' + skill.description);
    }
    if (opts.cwd) {
      for (const key of encodeCwdCandidates(opts.cwd)) {
        const index = path.join(projectsDir(), key, 'memory', 'MEMORY.md');
        try {
          const memory = fs.readFileSync(index, 'utf8').trim();
          if (memory) lines.push(eventText('interaction/memory', 'system', 'main', { 'fact:path': index }), memory);
          break;
        } catch { /* 尚未建立索引或盘符大小写不同 */ }
      }
    }
    segs.push({
      id: 'main:engine', title: '引擎工具与记忆', text: lines.join('\n'),
      source: { kind: 'code', ref: 'server/src/systemPrompt/assemble.ts:assembleMainPrompt' },
      editable: 'code',
    });
  }
  return segs;
}

/** 拼装子代理系统提示词各段：[后端前置（仅面板传 backend='agy' 时）] → 代理正文 → 通用说明 → 用户偏好（子） → 问题上报 */
export function assembleDelegatePrompt(opts: DelegatePromptOptions): PromptSegment[] {
  const segs: PromptSegment[] = [];

  const preview = adapterPolicy(opts.backend)?.prompt?.delegatePreview;
  if (preview) segs.push(preview(AGY_DELEGATE_SYSTEM_PROMPT));

  const agentPrompt = opts.agentPrompt.trim();
  if (agentPrompt) {
    segs.push({
      id: 'sub:agent',
      title: opts.agentName ? `代理正文（${opts.agentName}）` : '代理正文',
      text: agentPrompt,
      source: opts.agentSource,
      editable: editableOfSource(opts.agentSource.kind),
    });
  }

  const notes = opts.notes.trim();
  if (notes) {
    segs.push({
      id: 'sub:notes',
      title: '通用说明',
      text: notes,
      source: { kind: 'factory', ref: 'delegate/prompts/system-notes.md' },
      editable: 'evolve',
    });
  }

  const global = opts.global.trim();
  if (global) {
    segs.push({
      id: 'sub:global',
      title: '用户偏好',
      text: global,
      source: { kind: 'user', ref: 'hello/global.md' },
      condition: '配置了子代理用户偏好时',
      editable: 'direct',
    });
  }

  const report = opts.report.trim();
  if (report) {
    segs.push({
      id: 'sub:report',
      title: '问题上报',
      text: report,
      source: { kind: 'code', ref: 'server/src/delegate/texts.ts:execIssueText' },
      condition: '开启自我优化时',
      editable: 'code',
    });
  }

  return segs;
}

/** 用空行拼接各段正文 */
export function joinPromptSegments(segs: readonly PromptSegment[]): string {
  return segs.map((s) => s.text).join('\n\n');
}
