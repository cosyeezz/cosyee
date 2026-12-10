// 主会话与子代理系统提示词拼装的唯一来源（纯函数，不读文件；文件取值由调用方完成并传入）。
import type { PromptEditable, PromptSegment, PromptSourceKind } from '@cosyee/shared';
import { AGY_DELEGATE_SYSTEM_PROMPT } from '../accounts/agy-env.js';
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
    '- 计划模式：confirm_intent 通过后，凡是要改代码、配置的工作（含修复）直接进入计划模式写方案，方案会保存，丢了上下文也能接着做；几行以内的小改跳过。方案卡倒计时内无反馈会自动执行。不为澄清而进入；方案被打回且还在讨论时，用文字讨论，定了再走一遍 confirm_intent 后重新提交。',
  planNoIntent:
    '- 计划模式：凡是要改代码、配置的工作（含修复）直接进入计划模式写方案，方案会保存，丢了上下文也能接着做；几行以内的小改跳过。方案卡倒计时内无反馈会自动执行。不为澄清而进入；方案被打回且还在讨论时，用文字讨论，定了再重新提交。',
  planFormat: '- 方案格式：一句目标 → 改动清单表（改什么 / 为什么 / 代价）→ 细节 → 执行交接。',
  decision:
    '- 留档：讨论中每定下一项（用户的选择、新约束、纠正、否决的方案及理由），当场用 record_decision 记一条；推翻旧结论时新记一条并注明取代哪条。压缩后记录会自动带回。先调用 record_decision 再写回复，记完不另写「已记录」之类的确认语——回复写在最后一次工具调用之后才会作为交付展示。',
} as const;

export interface MainPromptOptions {
  planMode: boolean;
  intentTools: boolean;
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
  /** 可选；传 'agy' 时前置后端自带段供面板展示（运行时拼接由 agyAcp 负责，agentSystemPrompt 不传以免重复） */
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
  if (opts.intentTools) workLines.push(WORK_PROMPT.decision);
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
        condition: '委派模式启用时',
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
      source: { kind: 'backend', ref: 'server/src/accounts/agy-env.ts:AGY_DELEGATE_SYSTEM_PROMPT' },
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
