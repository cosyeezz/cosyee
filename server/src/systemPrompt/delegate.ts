// 委派会话系统提示词：新会话首轮组装时把各段原文存进过程记录，接口读回来按段展示。
import type { SpSegment, SystemPromptView } from '@cosyee/shared';
import { withStarts } from './segments.js';
import { frontmatterDescription, splitFrontmatter } from '../skillsDisk.js';
import {
  agentDesc,
  APP_REPORT_DESC,
  APP_REPORT_TITLE,
  DELEGATE_CONTEXT_DESC,
  DELEGATE_CONTEXT_TITLE,
  DELEGATE_NOTES_DESC,
  DELEGATE_NOTES_TITLE,
  DELEGATE_ROLE_TITLE,
  langOf,
  USER_GLOBAL_TITLE,
} from './describe.js';

export const DELEGATE_PROMPT_SUBTYPE = 'cosyee_delegate_prompt';

type Json = Record<string, any>;

export interface DelegatePromptParts {
  backend: string;
  /** 旧版委派指令开头的角色说明（已弃用，仅保留以兼容旧过程记录读取） */
  role?: string;
  agentName: string;
  /** 代理类型自己的提示词 */
  agentPrompt: string;
  /** 通用说明（systemNotesText） */
  notes: string;
  /** 子代理用户偏好（readGlobalInjection('sub')），没有则空 */
  global: string;
  /** 提示词尾部的「问题上报」段（自我优化开启时），没有则不传 */
  report?: string;
  /** 环境上下文前缀（taskContext），没有则空 */
  context: string;
  skills: Array<{ name: string; body: string }>;
}

/** 写进过程记录的事件；各段原文分开存 */
export function delegatePromptEvent(toolUseId: string, p: DelegatePromptParts): Json {
  return {
    type: 'system',
    subtype: DELEGATE_PROMPT_SUBTYPE,
    parent_tool_use_id: toolUseId,
    backend: p.backend,
    ...(p.role ? { role: p.role } : {}),
    agent: { name: p.agentName, prompt: p.agentPrompt },
    notes: p.notes,
    ...(p.global ? { global: p.global } : {}),
    ...(p.report ? { report: p.report } : {}),
    ...(p.context ? { context: p.context } : {}),
    skills: p.skills.map((s) => {
      const desc = frontmatterDescription(splitFrontmatter(s.body).head);
      return { name: s.name, body: s.body, ...(desc ? { description: desc } : {}) };
    }),
  };
}

/** 各后端的系统提示走哪条通道（一句话） */
const CHANNEL_NOTE: Record<string, { text: string; message: boolean }> = {
  claude: { text: 'Claude 通过 --append-system-prompt 追加', message: false },
  codex: { text: 'Codex 放进线程的 developerInstructions', message: false },
  codebuddy: { text: 'CodeBuddy 用 <system-instructions> 标签拼在首条消息前', message: true },
  dsh: { text: 'DeepSeek Harness 用 <delegate-instructions> 标签拼在首条消息前', message: true },
  pi: { text: 'Pi 写成文件交给它加载', message: false },
  kirocli: { text: 'Kiro CLI 通过 ACP 的 _meta 传入', message: false },
  agy: { text: 'Antigravity 通过 ACP _meta.antigravity.systemPrompt.append 传入', message: false },
};

/** 查询指定委派后端的系统提示发送通道说明 */
export function delegateChannelNote(backend: string): { text: string; message: boolean } {
  return CHANNEL_NOTE[backend] ?? { text: `${backend || '未知后端'} 系统提示通道未登记`, message: false };
}

export const DELEGATE_NONE_NOTE = '这次委派发生在记录功能上线之前';

type Draft = Omit<SpSegment, 'start'>;

function seg(s: Omit<Draft, 'lang'> & { lang?: 'en' | 'zh' }): Draft {
  const lang = s.lang ?? langOf(s.text);
  const out: Draft = { ...s, lang };
  if (lang === 'zh' && out.source !== 'skill' && out.source !== 'context') delete out.descZh;
  return out;
}

/** events：过程记录里的事件（已读出）；取第一条 cosyee_delegate_prompt */
export function delegateSystemPromptView(events: Json[] | null): SystemPromptView {
  const ev = events?.find((e) => e?.type === 'system' && e.subtype === DELEGATE_PROMPT_SUBTYPE);
  if (!ev) return { kind: 'delegate', status: 'none', note: DELEGATE_NONE_NOTE, versions: [] };
  const backend = typeof ev.backend === 'string' ? ev.backend : '';
  const ch = CHANNEL_NOTE[backend];
  const sysChannel: 'system' | 'message' = ch?.message ? 'message' : 'system';
  const segs: Draft[] = [];
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const role = str(ev.role);
  if (role) segs.push(seg({ id: 'app:role', title: DELEGATE_ROLE_TITLE, source: 'app', channel: sysChannel, text: role }));
  const agentName = str(ev.agent?.name);
  const agentPrompt = str(ev.agent?.prompt);
  if (agentPrompt) {
    segs.push(
      seg({
        id: 'app:agent',
        title: agentName ? `代理类型：${agentName}` : '代理类型提示',
        source: 'app',
        channel: sysChannel,
        text: agentPrompt,
        descZh: agentDesc(agentName),
      }),
    );
  }
  const notes = str(ev.notes);
  if (notes) segs.push(seg({ id: 'app:notes', title: DELEGATE_NOTES_TITLE, source: 'app', channel: sysChannel, text: notes, descZh: DELEGATE_NOTES_DESC }));
  const global = str(ev.global);
  if (global) segs.push(seg({ id: 'user:global', title: USER_GLOBAL_TITLE, source: 'user', channel: sysChannel, text: global }));
  const report = str(ev.report);
  if (report) segs.push(seg({ id: 'app:report', title: APP_REPORT_TITLE, source: 'app', channel: sysChannel, text: report, descZh: APP_REPORT_DESC }));
  const context = str(ev.context);
  if (context) {
    segs.push(seg({ id: 'context:env', title: DELEGATE_CONTEXT_TITLE, source: 'context', channel: 'message', text: context, lang: langOf(context), descZh: DELEGATE_CONTEXT_DESC }));
  }
  const skills = Array.isArray(ev.skills) ? ev.skills : [];
  for (const s of skills) {
    const name = str(s?.name);
    const body = str(s?.body);
    if (!name || !body) continue;
    const d = str(s.description);
    segs.push(seg({ id: `skill:${name}`, title: `Skill：${name}`, source: 'skill', channel: 'message', text: body, descZh: `按名注入的 skill：${name}${d ? `。${d}` : ''}` }));
  }
  const noteParts = [`${backend || '后端'} 自带的系统提示不在其中`];
  if (ch) noteParts.push(`本后端系统提示的通道：${ch.text}`);
  const at = typeof ev.at === 'number' ? ev.at : null;
  // 各段按组装时的写法用空行相连（delegateInstructions / agentSystemPrompt / taskContext / injectSkills 都是空行）
  const text = segs.map((s) => s.text).join('\n\n');
  return {
    kind: 'delegate',
    status: 'assembled',
    note: noteParts.join('；'),
    ...(backend ? { backend } : {}),
    versions: [{ hash: `delegate:${agentName || 'agent'}`, at, segments: withStarts(text, segs), text, chars: text.length }],
  };
}
