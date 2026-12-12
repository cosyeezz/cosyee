// 会话流用到的纯函数（无 React 依赖，便于单测）。
import type { Attachment, StopInfo, SubagentConfig, SubagentRun, ToolStep, Turn } from '@cosyee/shared';
import { EFFORTS, modelLabel } from '@cosyee/shared';
import { toolLabel } from '../../core/reducer/util';

const pad2 = (n: number) => String(n).padStart(2, '0');

/** 用时：<60s「12 秒」，<1h「3 分 5 秒」，否则「1 小时 2 分」 */
export function formatDuration(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.round(ms / 1000) : 0;
  if (total < 60) return `${total} 秒`;
  if (total < 3600) return `${Math.floor(total / 60)} 分 ${total % 60} 秒`;
  return `${Math.floor(total / 3600)} 小时 ${Math.floor((total % 3600) / 60)} 分`;
}

/**
 * 倒计时剩余时长：<60s「12 秒」，<1h「3 分 5 秒」，否则「1 小时 2 分 3 秒」；
 * 已到点或无效值返回空串（调用方显示「即将自动重试」）。
 */
export function formatCountdown(retryAt: number, now: number = Date.now()): string {
  const diff = retryAt - now;
  if (!Number.isFinite(diff) || diff <= 0) return '';
  const total = Math.ceil(diff / 1000);
  if (total < 60) return `${total} 秒`;
  if (total < 3600) return `${Math.floor(total / 60)} 分 ${total % 60} 秒`;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h} 小时 ${m} 分 ${s} 秒`;
}

/** 本地时间 HH:mm */
export function formatClock(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * 具体时间戳：今天只写 HH:mm；今年其他日子「M月D日 HH:mm」；跨年「YYYY年M月D日 HH:mm」。
 * now 为「现在」，用于判断是否今天 / 今年。
 */
export function formatStamp(ts: number, now: number = Date.now()): string {
  const d = new Date(ts);
  const n = new Date(now);
  const clock = formatClock(ts);
  if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) return clock;
  const md = `${d.getMonth() + 1}月${d.getDate()}日`;
  return d.getFullYear() === n.getFullYear() ? `${md} ${clock}` : `${d.getFullYear()}年${md} ${clock}`;
}

/** 结束态文案：已完成 · HH:mm · 用时 3 分 5 秒（缺 endedAt 时省略对应部分；非今天带日期） */
export function formatDoneText(turn: Pick<Turn, 'startedAt' | 'endedAt'>, now: number = Date.now()): string {
  const parts = ['已完成'];
  if (turn.endedAt != null) {
    parts.push(formatStamp(turn.endedAt, now));
    if (turn.startedAt != null) parts.push(`用时 ${formatDuration(turn.endedAt - turn.startedAt)}`);
  }
  return parts.join(' · ');
}

export interface StatusLine {
  /** 对应图标 / 文字特效：active 为进行中（understanding / running 合并），其余为结束态 */
  kind: 'active' | 'done' | 'interrupted' | 'error';
  /**
   * 仅 active：understanding = 模型还没有任何文本（星轨 + 正在理解问题）；
   * text = 已有文本（神经脉冲 + 最近一段文本）；
   * waiting = result 已到、正在等结果类后台任务完成（雷达脉冲 + 等待后台：…）。思考 / 工具调用不改变它。
   */
  phase?: 'understanding' | 'text' | 'waiting';
  /** 主短语：active 时是「正在理解问题」或模型最近一段文本的首行（去 markdown）；结束态为固定措辞 */
  text: string;
  /** 暗色附加信息（时间、步数、用时、子代理进度、原因等），无则为空串 */
  meta: string;
  /** 悬停提示：完整原因等（可能比 meta 长） */
  title?: string;
}

export const UNDERSTANDING_TEXT = '正在理解问题';

/**
 * 一段模型文字 → 状态行里的单行纯文本：取首个非空行，跳过代码围栏 / 分隔线，
 * 去掉标题、引用、列表前缀与行内 markdown 符号（加粗 / 斜体 / 行内代码 / 链接），压缩空白。
 * 单行省略号交给 CSS，这里只按 max 兜底截断。
 */
export function plainFirstLine(text: string, max = 200): string {
  for (const raw of text.split(/\r?\n/)) {
    let s = raw.trim();
    if (!s || /^(```|~~~)/.test(s) || /^([-*_])(\s*\1){2,}$/.test(s)) continue;
    s = s
      .replace(/^#{1,6}\s+/, '')
      .replace(/^>\s?/, '')
      .replace(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/(\*\*|__)(.+?)\1/g, '$2')
      .replace(/(^|[\s(（])([*_])([^*_\s][^*_]*?)\2(?=$|[\s).,，。！？!?）])/g, '$1$3')
      .replace(/`+([^`]*)`+/g, '$1')
      .replace(/~~(.+?)~~/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
    if (!s) continue;
    return s.length > max ? s.slice(0, max) + '…' : s;
  }
  return '';
}

/**
 * 模型最近一段文本的单行形式：正在写的 answer 优先，否则 steps 里最后一段文字。
 * 思考 / 工具调用不参与——它们既不产生也不清掉文本。没有（或只有空白 / 纯符号）返回空串。
 */
export function latestTextLine(turn: Pick<Turn, 'answer' | 'steps'>): string {
  const fromAnswer = plainFirstLine(turn.answer);
  if (fromAnswer) return fromAnswer;
  for (let i = turn.steps.length - 1; i >= 0; i--) {
    const s = turn.steps[i]!;
    if (s.kind !== 'text') continue;
    const line = plainFirstLine(s.text);
    if (line) return line;
  }
  return '';
}

/**
 * 委派子代理的单行描述：一个「委派子代理：标题」，多个「委派 N 个子代理：A、B、C」。
 * 标题为空的不列出；没有子代理返回空串。
 */
export function delegationLine(subagents: Pick<SubagentRun, 'title'>[]): string {
  if (subagents.length === 0) return '';
  const titles = subagents.map((s) => plainFirstLine(s.title)).filter(Boolean).join('、');
  const head = subagents.length === 1 ? '委派子代理' : `委派 ${subagents.length} 个子代理`;
  return titles ? `${head}：${titles}` : head;
}

/**
 * 模型最近一次「输出」的单行形式：文字和委派子代理同等对待，谁新显示谁。
 * 正在写的 answer 一定最新；否则比较 steps 里最后一段文字的位置与最近一批委派的 afterStep
 * （同一条消息里并行发起的委派 afterStep 相同，合成一行）。都没有返回空串。
 */
export function latestOutputLine(turn: Pick<Turn, 'answer' | 'steps' | 'subagents'>): string {
  const fromAnswer = plainFirstLine(turn.answer);
  if (fromAnswer) return fromAnswer;
  let textIdx = -1;
  let textLine = '';
  for (let i = turn.steps.length - 1; i >= 0; i--) {
    const s = turn.steps[i]!;
    if (s.kind !== 'text') continue;
    const line = plainFirstLine(s.text);
    if (line) {
      textIdx = i;
      textLine = line;
      break;
    }
  }
  if (turn.subagents.length === 0) return textLine;
  const at = Math.max(...turn.subagents.map((r) => r.afterStep ?? -1));
  // afterStep = k 表示委派时已有 k 个步骤；之后的文字下标 ≥ k，所以 at > textIdx 才是委派更新
  if (textIdx >= 0 && at <= textIdx) return textLine;
  return delegationLine(turn.subagents.filter((r) => (r.afterStep ?? -1) === at));
}

/** 状态行短原因：取首个非空行，压缩空白，超长截断 */
export function shortReason(reason: string | undefined, max = 60): string {
  const line = (reason ?? '').split(/\r?\n/).find((l) => l.trim()) ?? '';
  const s = line.trim().replace(/\s+/g, ' ');
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/**
 * 状态行状态机。
 * 进行中只由模型最近一次「输出」决定——文字和委派子代理同等对待，新的替换旧的（见 latestOutputLine）；
 * 思考和普通工具调用不改变它：
 *   有输出 → phase=text，最近一段文字的首行，或最近一批委派的描述（见 delegationLine）；
 *   没有   → phase=understanding，「正在理解问题」。
 * 结束态：已完成（时间 · 共 N 步 · 用时）/ 已中断 / 出错了，meta 前带上结束的具体时间（非今天带日期）。
 * now 用于进行中的用时（组件每秒传入一次）和「是否今天」；结束态用 endedAt。
 */
export function getStatusLine(turn: Turn, now: number = Date.now()): StatusLine {
  const stamp = turn.endedAt != null ? formatStamp(turn.endedAt, now) : '';
  switch (turn.status) {
    case 'understanding':
    case 'running': {
      const parts = [formatDuration(now - turn.startedAt)];
      const sub = subagentProgress(turn.subagents);
      if (sub.total > 0 && !sub.allDone) parts.push(`子代理 ${sub.finished}/${sub.total}`);
      // result 已到、正在等结果类（awaited）后台任务：整轮保持进行中，状态行展示等待中的任务
      if (turn.waitingTasks && turn.waitingTasks.length > 0) {
        const latest = turn.waitingTasks[turn.waitingTasks.length - 1]!;
        const desc = plainFirstLine(latest.description, 80);
        const n = turn.waitingTasks.length;
        const text =
          n > 1
            ? desc
              ? `等待后台：${desc} 等 ${n} 个`
              : `等待 ${n} 个后台任务`
            : desc
              ? `等待后台：${desc}`
              : '等待后台任务';
        return { kind: 'active', phase: 'waiting', text, meta: parts.join(' · '), ...(desc ? { title: text } : {}) };
      }
      // 进行中的 /compact 本地轮（宿主触发或手动）：显示压缩文案
      if (isActiveCompactTurn(turn)) {
        return {
          kind: 'active',
          phase: 'understanding',
          text: compactTurnLabel(turn),
          meta: parts.join(' · '),
        };
      }
      // 进行中的压缩前整理轮：显示「压缩 1/2：整理纪要」
      if (turn.note === 'compact-check') {
        return {
          kind: 'active',
          phase: 'understanding',
          text: '压缩 1/2：整理纪要',
          meta: parts.join(' · '),
        };
      }
      // 委派子代理（Agent 工具调用）与文字同等对待：显示最新的那个，同样用文字图标
      const line = latestOutputLine(turn);
      return line
        ? { kind: 'active', phase: 'text', text: line, meta: parts.join(' · '), title: line }
        : { kind: 'active', phase: 'understanding', text: UNDERSTANDING_TEXT, meta: parts.join(' · ') };
    }
    case 'done': {
      const parts: string[] = [];
      if (stamp) parts.push(stamp);
      if (turn.steps.length > 0) parts.push(`共 ${turn.steps.length} 步`);
      if (turn.endedAt != null) parts.push(`用时 ${formatDuration(turn.endedAt - turn.startedAt)}`);
      if (turn.persistentTasks && turn.persistentTasks.length > 0) {
        const names = turn.persistentTasks.map((t) => plainFirstLine(t.description, 32)).filter(Boolean);
        const n = turn.persistentTasks.length;
        if (names.length === 0) {
          parts.push(n === 1 ? '后台任务运行中' : `${n} 个后台任务运行中`);
        } else if (n === 1) {
          parts.push(`后台：${names[0]} 运行中`);
        } else {
          parts.push(`后台：${names[0]} 等 ${n} 个运行中`);
        }
      }
      return { kind: 'done', text: '已完成', meta: parts.join(' · ') };
    }
    case 'interrupted': {
      // reducer 的默认原因就是「已中断」，与主短语重复时不再显示
      const r = shortReason(turn.reason);
      const meta = [stamp, r && r !== '已中断' ? r : ''].filter(Boolean).join(' · ');
      return { kind: 'interrupted', text: '已中断', meta, title: r && r !== '已中断' ? turn.reason : undefined };
    }
    case 'error': {
      const r = shortReason(turn.reason);
      const meta = [stamp, r && r !== '出错了' ? r : ''].filter(Boolean).join(' · ');
      return { kind: 'error', text: '出错了', meta, title: r && r !== '出错了' ? turn.reason : undefined };
    }
  }
}

/**
 * 状态行下方的交付文字。这里只放「交付」，不放执行过程：
 * 执行中一律为空——一段文字是过程叙述还是最终交付，只有回合结束才能回头确认（最后一段才是交付），
 * 边写边显示的话，后面一旦跟了工具调用就得撤掉，那段话会一闪而逝。过程由状态行（单行）与展开区承载。
 * 回合结束后：折叠 = answer，没有则 steps 里最后一段文字；展开时展开区已列出所有步骤，只给 answer，避免重复。
 */
export function getLiveText(turn: Pick<Turn, 'answer' | 'steps' | 'status'>, expanded: boolean): string {
  if (isTurnActive(turn)) return '';
  if (turn.answer) return turn.answer;
  if (expanded) return '';
  for (let i = turn.steps.length - 1; i >= 0; i--) {
    const s = turn.steps[i]!;
    if (s.kind === 'text' && s.text.trim()) return s.text;
  }
  return '';
}

/** 进行中的 /compact 轮（模型请求压缩、发送前压缩或手动 /compact）；压缩已完成或本轮已有模型内容时不再视作压缩占位 */
export function isActiveCompactTurn(
  turn: Pick<Turn, 'local' | 'status' | 'userText'> & Partial<Pick<Turn, 'compacted' | 'steps' | 'answer' | 'subagents'>>,
): boolean {
  return (
    turn.local === true &&
    isTurnActive(turn) &&
    !turn.compacted &&
    !turn.steps?.length &&
    !turn.answer &&
    !turn.subagents?.length &&
    /^\/compact(?:\s|$)/i.test(turn.userText.trim())
  );
}

/** 进行中的压缩轮文案：清单轮之后的压缩显示「压缩 2/2：生成摘要」，其余直接压缩显示「正在压缩上下文…」 */
export function compactTurnLabel(turn: Pick<Turn, 'statusText'>): string {
  return turn.statusText === '压缩 2/2：生成摘要' ? '压缩 2/2：生成摘要' : '正在压缩上下文…';
}

/**
 * 整轮不渲染：CLI 自己处理的本地命令（/compact、/model 等，见 reducer 的 isLocalCommand），
 * 且确认没有产生任何模型内容。带内容、进行中的压缩轮、以及续接系统提示轮一律不隐藏。
 */
export function isHiddenTurn(
  turn: Pick<Turn, 'local' | 'steps' | 'answer' | 'subagents' | 'skills'> & Partial<Pick<Turn, 'status' | 'userText' | 'note' | 'compacted'>>,
): boolean {
  if (turn.note === 'continue') return false;
  if (
    turn.status !== undefined &&
    turn.userText !== undefined &&
    isActiveCompactTurn({
      local: turn.local,
      status: turn.status,
      userText: turn.userText,
      compacted: turn.compacted,
      steps: turn.steps,
      answer: turn.answer,
      subagents: turn.subagents,
    })
  ) {
    return false;
  }
  return (
    turn.local === true &&
    turn.steps.length === 0 &&
    turn.answer === '' &&
    turn.subagents.length === 0 &&
    (turn.skills ?? []).length === 0
  );
}

/** 回合是否仍在进行 */
export const isTurnActive = (turn: Pick<Turn, 'status'>): boolean =>
  turn.status === 'understanding' || turn.status === 'running';

/** 是否在当前轮下方显示停止提示条：只要有 stop 记录且本轮不在执行中即显示（重连后不依赖 turn.status === 'error'） */
export function shouldShowStop(turn: Pick<Turn, 'status'>, stop: StopInfo | null | undefined): boolean {
  return !!stop && !isTurnActive(turn);
}

/** 工具结果内容（string / [{type:'text',text}] / 其他）转纯文本 */
export function toolContentToText(content: unknown): string {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          const o = item as Record<string, unknown>;
          if (o.type === 'text' && typeof o.text === 'string') return o.text;
          if (o.type === 'image') return '[图片]';
        }
        return safeStringify(item);
      })
      .join('\n');
  }
  if (typeof content === 'object') {
    const o = content as Record<string, unknown>;
    if (o.type === 'text' && typeof o.text === 'string') return o.text;
  }
  if (typeof content === 'number' || typeof content === 'boolean') return String(content);
  return safeStringify(content);
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v, null, 2) ?? String(v);
  } catch {
    return String(v);
  }
}

/** 截断长文本；max 以内原样返回 */
export function truncateText(text: string, max = 2000): { text: string; truncated: boolean; total: number } {
  if (text.length <= max) return { text, truncated: false, total: text.length };
  return { text: text.slice(0, max), truncated: true, total: text.length };
}

/** 工具输入：Shell 工具取 command 原样，其余 JSON 美化 */
export function describeToolInput(step: Pick<ToolStep, 'name' | 'input'>): { lang: string; text: string } {
  const input = step.input;
  if (['Bash', 'PowerShell', 'Cmd'].includes(step.name) && input && typeof input === 'object') {
    const cmd = (input as Record<string, unknown>).command;
    if (typeof cmd === 'string') return { lang: 'bash', text: cmd };
  }
  if (typeof input === 'string') return { lang: 'text', text: input };
  if (input === undefined) return { lang: 'json', text: '' };
  return { lang: 'json', text: safeStringify(input) };
}

/** 读写文件类工具：输入里的文件路径（用于让摘要里的路径可点击预览）；没有则 undefined */
const FILE_TOOLS = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
export function toolFilePath(step: Pick<ToolStep, 'name' | 'input'>): string | undefined {
  if (!FILE_TOOLS.has(step.name) || !step.input || typeof step.input !== 'object') return undefined;
  const o = step.input as Record<string, unknown>;
  const p = step.name === 'NotebookEdit' ? (o.notebook_path ?? o.file_path) : (o.file_path ?? o.path);
  return typeof p === 'string' && p.trim() ? p : undefined;
}

/** 思考折叠时的预览：压成单行并截前 n 个字符 */
export function thinkingPreview(text: string, n = 40): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > n ? flat.slice(0, n) + '…' : flat;
}

/** 子代理面板进度：finished 含 error */
export function subagentProgress(subagents: Pick<SubagentRun, 'status'>[]): {
  total: number;
  finished: number;
  allDone: boolean;
} {
  const total = subagents.length;
  const finished = subagents.filter((s) => s.status !== 'running').length;
  return { total, finished, allDone: total > 0 && finished === total };
}

export type UserSegment = { type: 'text'; text: string } | { type: 'attachment'; attachment: Attachment };

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 把 userText 里出现的占位名（file1 / img1 / folder1）切成文字段与附件段 */
export function splitUserText(text: string, attachments: Attachment[]): UserSegment[] {
  if (!attachments.length) return text ? [{ type: 'text', text }] : [];
  const byLabel = new Map(attachments.map((a) => [a.label, a]));
  // 长的在前，避免 file1 抢走 file10；两侧不能是字母数字，避免命中 myfile1
  const alt = [...byLabel.keys()].sort((a, b) => b.length - a.length).map(escapeRe).join('|');
  const re = new RegExp(`(?<![A-Za-z0-9_])(${alt})(?![A-Za-z0-9_])`, 'g');
  const out: UserSegment[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0;
    if (idx > last) out.push({ type: 'text', text: text.slice(last, idx) });
    out.push({ type: 'attachment', attachment: byLabel.get(m[1])! });
    last = idx + m[0].length;
  }
  if (last < text.length) out.push({ type: 'text', text: text.slice(last) });
  return out;
}

// ───────────── 子代理的模型 / 思考等级 ─────────────

/** 模型 id → 显示名：别名（sonnet）查表；完整 id（claude-sonnet-5-5、claude-haiku-4-5-20251001）拼成「Sonnet 5.5」 */
export function prettyModel(id: string | undefined): string {
  if (!id) return '';
  const known = modelLabel(id);
  if (known !== id) return known;
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/i.exec(id);
  if (!m) return id;
  const name = m[1][0].toUpperCase() + m[1].slice(1);
  return `${name} ${m[2]}${m[3] ? `.${m[3]}` : ''}`;
}

const EXTRA_EFFORT_NAMES: Record<string, string> = { none: '关闭', minimal: '极低', ultra: '极高' };
const effortName = (e: string): string => EFFORTS.find((x) => x.id === e)?.label ?? EXTRA_EFFORT_NAMES[e] ?? e;

export function effortText(effort: string | undefined): string {
  return effort ? `思考 ${effortName(effort)}` : '';
}

/** 子代理的模型 / 思考等级：实际值优先；委派只看服务端上报的路线，不读当前设置；原生还不知道时按类型用「子代理」设置里的值（fork 沿用主会话，设置不管它） */
export function runParams(run: SubagentRun, cfg?: SubagentConfig | null): { model?: string; effort?: string } {
  const { model, effort } = run;
  // 委派只看服务端上报的实际路线，无路线时不拿当前设置顶（设置改了以后，已派出的委派仍显示当时的配置）
  if (run.delegate === true) {
    if (run.route) return { model: model ?? run.route.model, effort: effort ?? run.route.effort };
    return { model, effort };
  }
  if (!cfg || run.subagentType === 'fork') return { model, effort };
  // 与服务端 PreToolUse 钩子一致：类型单独配置优先于原生默认值（subagent_type 缺省视为 general-purpose）
  const ov = cfg.native.agents?.[run.subagentType || 'general-purpose'];
  return { model: model ?? (ov?.model || cfg.native.model), effort: effort ?? (ov?.effort || cfg.native.effort) };
}

// ───────────── AskUserQuestion / ExitPlanMode 的展示 ─────────────

export interface AskQuestionView {
  question: string;
  header?: string;
  multiSelect: boolean;
  options: { label: string; description?: string }[];
}

/** AskUserQuestion 输入里的 questions（容错：缺字段 / 类型不对的项跳过） */
export function parseAskQuestions(input: unknown): AskQuestionView[] {
  const qs = input && typeof input === 'object' ? (input as Record<string, unknown>).questions : undefined;
  if (!Array.isArray(qs)) return [];
  const out: AskQuestionView[] = [];
  for (const q of qs) {
    if (!q || typeof q !== 'object') continue;
    const o = q as Record<string, unknown>;
    if (typeof o.question !== 'string' || !o.question.trim()) continue;
    const options = Array.isArray(o.options)
      ? o.options.flatMap((x) => {
          if (!x || typeof x !== 'object') return [];
          const p = x as Record<string, unknown>;
          return typeof p.label === 'string'
            ? [{ label: p.label, ...(typeof p.description === 'string' && p.description ? { description: p.description } : {}) }]
            : [];
        })
      : [];
    out.push({ question: o.question, header: typeof o.header === 'string' && o.header ? o.header : undefined, multiSelect: o.multiSelect === true, options });
  }
  return out;
}

/**
 * 从 CLI 的工具结果里解析答案：`... answered: "Q1"="A1", "Q2"="A2". You can now continue...`
 * 返回 问题原文 → 答案；解析不出返回 null（调用方回退显示原文）。
 */
export function parseAskAnswers(text: string): Record<string, string> | null {
  const out: Record<string, string> = {};
  const re = /"((?:[^"\\]|\\.)*)"\s*=\s*"((?:[^"\\]|\\.)*)"/g;
  const unesc = (s: string) => s.replace(/\\(.)/g, '$1');
  for (const m of text.matchAll(re)) out[unesc(m[1]!)] = unesc(m[2]!);
  return Object.keys(out).length ? out : null;
}

/** ExitPlanMode 输入里的 plan 文本 */
export function planOf(input: unknown): string {
  const p = input && typeof input === 'object' ? (input as Record<string, unknown>).plan : undefined;
  return typeof p === 'string' ? p : '';
}

/**
 * ExitPlanMode 的结果：已批准 / 未批准（带意见）；还没结果或无法判断返回 null。
 * 批准文案以 "User has approved" 开头；否认文案里用户意见跟在 "the user said:" 之后。
 */
export function planVerdict(text: string, isError: boolean): { approved: boolean; feedback?: string } | null {
  const t = text.trim();
  if (!t) return null;
  if (!isError && /approved/i.test(t)) return { approved: true };
  const m = /(?:the user said|user said|feedback)\s*:\s*([\s\S]+)$/i.exec(t);
  const feedback = (m ? m[1]! : t).trim();
  return { approved: false, feedback: feedback || undefined };
}

/** 工具步骤的一行摘要：这两个交互工具用专门措辞，其余沿用 step.summary（没有则工具名） */
export function toolLine(step: Pick<ToolStep, 'name' | 'input' | 'summary'>): string {
  if (step.name === 'AskUserQuestion') {
    const qs = parseAskQuestions(step.input);
    if (qs.length === 0) return step.summary || toolLabel(step.name);
    const first = plainFirstLine(qs[0]!.question, 80);
    return qs.length > 1 ? `提问：${first}（等 ${qs.length} 个问题）` : `提问：${first}`;
  }
  if (step.name === 'ExitPlanMode') {
    const line = plainFirstLine(planOf(step.input), 60);
    return line ? `计划：${line}` : '计划';
  }
  return step.summary || toolLabel(step.name);
}
