// 主会话与子代理系统提示词拼装。agy / pi / codex 主会话额外读取技能与项目记忆。
import fs from 'node:fs';
import path from 'node:path';
import { builtinSkills, listDiskSkills, skillDescription } from '../skillsDisk.js';
import type { EngineId } from '../engine/types.js';
import { baseClaudeHome, cosyeeHome, projectsDir } from '../paths.js';
import { encodeCwdCandidates } from '../engine/shared/pathIds.js';
import { BUILTIN_SKILLS, type SkillMode, type PromptEditable, type PromptSegment, type PromptSourceKind } from '@cosyee/shared';
import { AGY_DELEGATE_SYSTEM_PROMPT } from '../accounts/agy-prompt.js';
import { renderGuidance } from '../delegate/texts.js';
import { cavemanLine, type CavemanLevel } from '../toolkit/caveman.js';

/** 主会话【回复】块的固定行（精简规则按 caveman 档位追加在末尾） */
export const REPLY_PROMPT = [
  '【回复】',
  '- 引用文件用 Markdown 链接 [文件名](路径)，绝对路径、正斜杠；指定行写成 (路径:行号)；路径含空格用 <> 包住；文件链接不放进反引号。',
  '- 让用户执行的命令放进标了 shell 语言的代码块（如 ```powershell）。',
].join('\n');

/** 主会话【工作方式】块的各行常量（按 planMode / intentTools 开关取行） */
export const WORK_PROMPT = {
  heading: '【工作方式】',
  discuss: '- 讨论：按主题分类讲清楚；某一类里有需要用户选的，就地写出选项和推荐，不集中罗列到末尾。',
  intent:
    '- 意图确认：开始执行前调用 confirm_intent，分条复述对需求的理解；倒计时内用户可纠正，超时按原理解执行。需要讨论取舍时先讨论，定了再用 confirm_intent 复述结论。纯问答、用户的纠正或回答不调用。',
  planWithIntent:
    '- 计划模式：confirm_intent 通过后，凡是要改代码、配置的工作（含修复）直接进入计划模式写方案，方案会保存，丢了上下文也能接着做；几行以内的小改可跳过计划。方案卡倒计时内无反馈会自动执行。不为澄清而进入；方案被打回且还在讨论时，用文字讨论，定了再走一遍 confirm_intent 后重新提交。',
  planNoIntent:
    '- 计划模式：凡是要改代码、配置的工作（含修复）直接进入计划模式写方案，方案会保存，丢了上下文也能接着做；几行以内的小改可跳过计划。方案卡倒计时内无反馈会自动执行。不为澄清而进入；方案被打回且还在讨论时，用文字讨论，定了再重新提交。',
  planFormat: '- 方案格式：一句目标 → 改动清单表（改什么 / 为什么 / 代价）→ 细节 → 执行交接。',
  decision:
    '- 留档：当场用 record_decision 只记用户的选择与要求、否决的方案、拿到的 id、实测结论等决定性信息，不记实现细节。一行一条，不嵌套、不单列标题。先记再写回复。',
} as const;

// renderGuidance 只按内置角色名选择分工段，磁盘同名覆盖不改变角色是否启用。
const DELEGATE_CORE_AGENTS = ['research', 'verify', 'implement'] as const;

export function enabledDelegateCoreAgents(disabled: readonly string[] = []): Set<string> {
  return new Set(DELEGATE_CORE_AGENTS.filter(name => !disabled.includes(name)));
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
  const plugin = scope.pluginDir ?? path.join(cosyeeHome(), 'claude-plugin');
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
  planMode: boolean;
  intentTools: boolean;
  notesPrompt?: string;
  delegate: { enabled: ReadonlySet<string>; template: string } | null;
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

/** 拼装主会话追加系统提示词各段：回复 → 工作方式 → 委派 → 用户偏好 → 跨机委派 → 问题上报 */
export function assembleMainPrompt(opts: MainPromptOptions): PromptSegment[] {
  const segs: PromptSegment[] = [];

  const replyText = opts.caveman ? `${REPLY_PROMPT}\n${cavemanLine(opts.caveman)}` : REPLY_PROMPT;
  segs.push({
    id: 'main:reply',
    title: '回复',
    text: replyText,
    source: { kind: 'code', ref: 'server/src/systemPrompt/assemble.ts:REPLY_PROMPT' },
    ...(opts.caveman ? { condition: '开启回复精简时' } : {}),
    editable: 'code',
  });

  const workLines: string[] = [WORK_PROMPT.heading, WORK_PROMPT.discuss];
  if (opts.intentTools) workLines.push(WORK_PROMPT.intent);
  if (opts.planMode && opts.intentTools) workLines.push(WORK_PROMPT.planWithIntent);
  if (opts.planMode && !opts.intentTools) workLines.push(WORK_PROMPT.planNoIntent);
  if (opts.planMode) workLines.push(WORK_PROMPT.planFormat);
  if (opts.notesPrompt) workLines.push(opts.notesPrompt);
  else if (opts.notesPrompt === undefined && opts.intentTools) workLines.push(WORK_PROMPT.decision);
  segs.push({
    id: 'main:work',
    title: '工作方式',
    text: workLines.join('\n'),
    source: { kind: 'code', ref: 'server/src/systemPrompt/assemble.ts:WORK_PROMPT' },
    editable: 'code',
  });

  if (opts.delegate !== null) {
    const guidance = renderGuidance(opts.delegate.template, opts.delegate.enabled);
    if (guidance) {
      segs.push({
        id: 'main:delegate',
        title: '委派',
        text: guidance,
        source: { kind: 'factory', ref: 'delegate/prompts/guidance.md' },
        condition: '委派工具启用时',
        editable: 'evolve',
      });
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

  if (opts.engine && opts.engine !== 'claude') {
    const kit = opts.engine === 'agy' ? 'mcp_cosyee_' : opts.engine === 'pi' ? '' : 'mcp__cosyee__';
    const prefix = kit || 'mcp__cosyee__';
    for (const seg of segs) {
      if (seg.id === 'main:work' || seg.id === 'main:delegate') {
        seg.text = seg.text.replace(/(?:mcp__cosyee__|\b)(confirm_intent|record_decision|request_compaction|delegate(?:_send|_result|_stop|_agents)?)\b/g, prefix + '$1');
      }
    }
    const lines = [
      `用 ${kit}EnterPlanMode 进入计划模式，用 ${kit}ExitPlanMode 提交完整方案，用 ${kit}AskUserQuestion 提问。`,
      '工具返回等待用户回应时，结束本轮，收到下一轮结果后再继续。',
    ];
    if (opts.engine === 'agy') {
      lines.push('不要使用原生子代理，invoke_subagent 和 define_subagent 会被拒绝。委派请用 mcp_cosyee_delegate。');
    }
    // Kiro CLI 还不能按会话核对技能，不列出来。
    const skills = opts.engine === 'kirocli' ? [] : visibleSkills(opts);
    if (skills.length) {
      lines.push(`【可用技能】调用 ${kit}Skill 工具，传入完整技能名 skill 获取正文。`);
      for (const skill of skills) lines.push('- ' + skill.name + ' ' + skill.description);
    }
    if (opts.cwd) {
      for (const key of encodeCwdCandidates(opts.cwd)) {
        const index = path.join(projectsDir(), key, 'memory', 'MEMORY.md');
        try {
          const memory = fs.readFileSync(index, 'utf8').trim();
          if (memory) lines.push('【自动记忆】' + index, memory);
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

  if (opts.backend === 'agy') {
    segs.push({
      id: 'sub:backend',
      title: '后端前置（Antigravity）',
      text: AGY_DELEGATE_SYSTEM_PROMPT,
      source: { kind: 'backend', ref: 'server/src/accounts/agy-prompt.ts:AGY_DELEGATE_SYSTEM_PROMPT' },
      condition: 'Antigravity 后端',
      editable: 'backend',
    });
  }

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
