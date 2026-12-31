import { normalizeAgyFile } from '@cosyee/shared';
// reducer 的核心：当前轮的「草稿」与簿记（Book）。
// 约定：对外的 applyXxx 都是不可变更新——先 openDraft 克隆最后一轮，在草稿上随意改，再 commit 生成新状态。
// 簿记只服务当前这一轮，开新轮时整体重置，所以克隆的开销不随会话长度增长。

import { AUTO_CONTINUE_TEXT, COMPACT_CHECK_PREFIX, IDLE_CHECK_PREFIX } from '@cosyee/shared';
import type { BackgroundTaskInfo, CosyeeUserEvent, SessionMeta, SkillLoad, Step, SubagentRun, ThinkingStep, ToolStep, Turn, TurnStatus } from '@cosyee/shared';
import { agentToolName, arr, DELEGATE_TOOL, isLocalCommand, isObj, peekJsonString, statusLine, str, textOf, toolSummary, tryParse } from './util';
import { normalizeForeignTool } from './foreignTool';
import { parseUserText } from '../composer';

/** 一个内容块（流式 index 对应的块）当前落在哪里 */
export interface BlockRef {
  /** 主代理为 ''，子代理为其 Agent 工具调用的 tool_use id */
  scope: string;
  kind: 'text' | 'thinking' | 'tool';
  /** answer：正在作为最终答复；step：已在 steps 里（idx；-1 表示空内容被丢弃） */
  where: 'answer' | 'step';
  idx: number;
  toolId?: string;
}

export interface Book {
  /** `${scope}|${messageId}:${index}` → 块位置 */
  blocks: Record<string, BlockRef>;
  /** `${scope}|${messageId}` → 已见到的完整 block 数（完整消息没有 index，按到达顺序对应流式 index） */
  seen: Record<string, number>;
  /** tool_use id → 位置；agent=true 表示这是主代理的子代理启动，对应 turn.subagents 而不是 steps；foreign 记录归一化前的原始工具名 */
  tools: Record<string, { scope: string; idx: number; agent?: true; foreign?: string }>;
  /** 流式工具输入的 JSON 片段缓冲，key 同 blocks */
  bufs: Record<string, string>;
  /** scope → 当前占据 turn.answer 的块 key */
  answerKey: Record<string, string>;
  /** scope → 当前仍在流式输出中的文本块 key（content_block_stop 或完整 assistant 消息到达时清除） */
  textStreaming: Record<string, string>;
  /** scope → 当前 message_start 的消息 id */
  curMsg: Record<string, string>;
  /** scope → 最近一个仍在流式的思考块 key（thinking_tokens 事件回填 tokens 用） */
  thinkingKey: Record<string, string>;
  /** 活跃的 CLI 后台任务表（task_id → 分类与描述） */
  bgTasks: Record<string, BackgroundTaskInfo>;
  /** result 时仍在运行的后台委派（含更早轮发起的）：等它们的完成通知续轮，期间整轮保持进行中 */
  bgDelegates: BackgroundTaskInfo[];
  /** 主代理本轮 CLI 内部「一回合」是否进行中（result 置 false，有主代理内容置 true） */
  inRound: boolean;
  /** 已收到成功的 result，但还有后台子代理/任务没结束，等它们结束再收尾 */
  pending: boolean;
  /** 匿名消息 id 计数 */
  seq: number;
  /** 历史回放用：最近一条条目的时间 */
  lastTs: number;
}

export interface ConvState {
  turns: Turn[];
  meta: SessionMeta;
  /** 当前轮的簿记；没有任何轮时为 null */
  book: Book | null;
  /** 分页加载时已加载第一轮在全量活跃分支里的 0-based 轮次下标（全量或从头开始时为 0 / 省略） */
  turnOffset?: number;
}

export interface Draft {
  turn: Turn;
  book: Book;
  now: number;
}

export function newBook(now = 0): Book {
  return {
    blocks: {},
    seen: {},
    tools: {},
    bufs: {},
    answerKey: {},
    textStreaming: {},
    curMsg: {},
    thinkingKey: {},
    bgTasks: {},
    bgDelegates: [],
    inRound: true,
    pending: false,
    seq: 0,
    lastTs: now,
  };
}

function cloneBook(b: Book): Book {
  return {
    ...b,
    blocks: { ...b.blocks },
    seen: { ...b.seen },
    tools: { ...b.tools },
    bufs: { ...b.bufs },
    answerKey: { ...b.answerKey },
    textStreaming: { ...b.textStreaming },
    curMsg: { ...b.curMsg },
    thinkingKey: { ...b.thinkingKey },
    bgTasks: { ...b.bgTasks },
    bgDelegates: b.bgDelegates.slice(),
  };
}

/** 克隆一轮（含 steps 里的对象与子代理的轮）；input / result 等深层内容只替换不修改，可共享 */
export function cloneTurn(t: Turn): Turn {
  return {
    ...t,
    steps: t.steps.map((s) => ({ ...s })) as Step[],
    subagents: t.subagents.map((r) => ({ ...r, turn: cloneTurn(r.turn) })),
    ...(t.skills ? { skills: t.skills.map((k) => ({ ...k })) } : {}),
    ...(t.waitingTasks ? { waitingTasks: t.waitingTasks.map((x) => ({ ...x })) } : {}),
    ...(t.persistentTasks ? { persistentTasks: t.persistentTasks.map((x) => ({ ...x })) } : {}),
  };
}

export const isActive = (t: Turn): boolean => t.status === 'understanding' || t.status === 'running';

// ───────────── 草稿的开合 ─────────────

/**
 * 批量应用期间（batch）本批次克隆出来的轮 / 簿记：外界看不到中间状态，之后的事件可以直接原地修改，
 * 不必每个事件都整份克隆一次（回放上万个流式事件时克隆是 O(n²)，切换到运行中的会话会卡几百毫秒）。
 */
let owned: WeakSet<object> | null = null;

/** 在 fn 内依次应用的事件共享草稿；fn 只能把最终状态交出去，不能保留中间状态。 */
export function batch<T>(fn: () => T): T {
  if (owned) return fn(); // 嵌套：沿用外层
  owned = new WeakSet();
  try {
    return fn();
  } finally {
    owned = null;
  }
}

/** 克隆最后一轮得到草稿；没有任何轮时返回 null。批量应用期间已克隆过的直接复用 */
export function openDraft(s: ConvState, now: number): Draft | null {
  const last = s.turns[s.turns.length - 1];
  if (!last) return null;
  if (owned) {
    const turn = owned.has(last) ? last : cloneTurn(last);
    const book = s.book && owned.has(s.book) ? s.book : s.book ? cloneBook(s.book) : newBook(now);
    owned.add(turn);
    owned.add(book);
    return { turn, book, now };
  }
  return { turn: cloneTurn(last), book: s.book ? cloneBook(s.book) : newBook(now), now };
}

export function commit(s: ConvState, d: Draft): ConvState {
  // 批量期间 turns 数组也只复制一次
  const turns = owned?.has(s.turns) ? s.turns : s.turns.slice();
  owned?.add(turns);
  turns[turns.length - 1] = d.turn;
  return s.turnOffset ? { turns, meta: s.meta, book: d.book, turnOffset: s.turnOffset } : { turns, meta: s.meta, book: d.book };
}

// ───────────── 轮的创建与收尾 ─────────────

export function makeTurn(
  index: number,
  text: string,
  at: number,
  extra?: { userId?: string; steer?: boolean; origin?: CosyeeUserEvent['origin']; fromPeer?: boolean; afterCompactCheck?: boolean },
): Turn {
  const { userText, attachments } = parseUserText(text);
  const origin = extra?.origin;
  const isContinue = origin === 'continue' || userText.trim() === AUTO_CONTINUE_TEXT;
  const isCompactCheck = origin === 'compact-check' || userText.startsWith(COMPACT_CHECK_PREFIX);
  const isIdleCheck = !isCompactCheck && (origin === 'idle-check' || userText.startsWith(IDLE_CHECK_PREFIX));
  const isCompactOrigin = origin === 'compact-request' || origin === 'compact-presend';
  const local = isCompactOrigin || isLocalCommand(text);
  const isCompactTurn = isCompactOrigin || (local && /^\/compact(?:\s|$)/i.test(userText.trim()));
  const statusText = isCompactCheck
    ? '压缩 1/2：整理纪要'
    : isCompactTurn
      ? extra?.afterCompactCheck
        ? '压缩 2/2：生成摘要'
        : '正在压缩上下文…'
      : '正在理解问题';
  const note: Turn['note'] = isContinue
    ? 'continue'
    : isCompactCheck
      ? 'compact-check'
      : isIdleCheck
        ? 'idle-check'
        : undefined;
  return {
    id: `t${index}`,
    ...(extra?.userId ? { userId: extra.userId } : {}),
    ...(extra?.fromPeer ? { fromPeer: true } : {}),
    ...(extra?.steer ? { steer: true } : {}),
    ...(local ? { local: true } : {}),
    ...(note ? { note } : {}),
    userText,
    attachments,
    status: 'understanding',
    statusText,
    steps: [],
    answer: '',
    subagents: [],
    skills: [],
    startedAt: at,
  };
}

/** 结束一轮（含其中仍在运行的子代理）；原地修改，调用方保证传入的是草稿 */
export function finishTurn(t: Turn, status: Exclude<TurnStatus, 'understanding' | 'running' | 'unconfirmed'>, now: number, reason?: string): void {
  t.status = status;
  t.endedAt = now;
  delete t.waitingTasks;
  if (reason !== undefined) t.reason = reason;
  else delete t.reason;
  for (const s of t.steps) {
    if ((s.kind === 'tool' || s.kind === 'thinking') && s.streaming) delete s.streaming;
  }
  for (const r of t.subagents) {
    // 后台委派（background）不随主轮结束：它由委派任务快照或完成通知收尾
    if (r.status === 'running' && !r.background) {
      r.status = status === 'done' ? 'done' : 'error';
      finishTurn(r.turn, r.status, now, r.status === 'error' ? (reason ?? '已中断') : undefined);
    }
  }
}

/** 已经 done 的轮又收到实质事件（CLI 自动续轮，例如后台子代理完成后继续）：重新打开 */
export function reopen(d: Draft): void {
  if (d.turn.status === 'done') {
    d.turn.status = 'running';
    delete d.turn.endedAt;
    delete d.turn.reason;
    d.book.pending = false;
  }
}

/** 主代理有内容时调用：重开已结束的轮并标记回合进行中。子代理的内容不影响 inRound */
export function touch(d: Draft, scope: string): void {
  // 后台委派的进度可能在主轮结束之后才到：只更新它自己，不重开主轮
  if (scope !== '' && isDelegateRun(findRun(d, scope))) return;
  reopen(d);
  if (scope === '') {
    d.book.inRound = true;
    // 自动续轮开始了：不再处于等待后台任务的静默期
    delete d.turn.waitingTasks;
  }
}

/** 委派工具发起的子代理运行（含后台委派） */
export const isDelegateRun = (r: SubagentRun | undefined): boolean => r?.delegate === true;

export const awaitedTasksOf = (b: Book): BackgroundTaskInfo[] =>
  Object.values(b.bgTasks).filter((t) => t.kind === 'awaited');

export const persistentTasksOf = (b: Book): BackgroundTaskInfo[] =>
  Object.values(b.bgTasks).filter((t) => t.kind === 'persistent');

/** 把簿记里的后台任务同步到当前轮（等待态写 waitingTasks，常驻任务写 persistentTasks） */
export function syncTurnBgTasks(d: Draft): void {
  const persistent = persistentTasksOf(d.book);
  if (persistent.length > 0) d.turn.persistentTasks = persistent;
  else delete d.turn.persistentTasks;

  if (d.book.pending && !d.book.inRound && isActive(d.turn)) {
    const awaited = awaitedTasksOf(d.book);
    const base =
      awaited.length > 0
        ? awaited
        : d.turn.subagents
            .filter((r) => r.status === 'running' && !r.background)
            .map((r): BackgroundTaskInfo => ({
              id: r.taskId || r.toolUseId,
              kind: 'awaited',
              description: r.title || r.subagentType || '子代理',
            }));
    const ids = new Set(base.map((x) => x.id));
    const list = [...base, ...d.book.bgDelegates.filter((x) => !ids.has(x.id))];
    if (list.length > 0) d.turn.waitingTasks = list.map((x) => ({ ...x }));
    else delete d.turn.waitingTasks;
  } else {
    delete d.turn.waitingTasks;
  }
}

/**
 * 所有轮里仍在运行的后台委派（按 toolUseId 去重；后台委派的进度会复制进当前轮，取最新那份）。
 * latest：当前轮的草稿，代替 turns 里的最后一轮。
 */
export function runningBgDelegates(turns: readonly Turn[], latest?: Turn): BackgroundTaskInfo[] {
  const list = latest ? [...turns.slice(0, -1), latest] : turns;
  const byId = new Map<string, BackgroundTaskInfo>();
  for (const t of list) {
    for (const r of t.subagents) {
      if (!r.background || !isDelegateRun(r)) continue;
      if (r.status === 'running') byId.set(r.toolUseId, { id: r.toolUseId, kind: 'awaited', description: r.title || r.subagentType || '委派' });
      else byId.delete(r.toolUseId);
    }
  }
  return [...byId.values()];
}

/**
 * 有 result 之后、等结果类（awaited）后台任务全部结束且没有新回合时，收尾；只剩常驻任务直接收尾。
 * 后台委派（bgDelegates）同样算等结果：完成通知注入后 CLI 续轮，续轮的 result 再收尾，只交付一次。
 */
export function maybeFinishPending(d: Draft): void {
  const b = d.book;
  if (!b.pending || b.inRound || awaitedTasksOf(b).length > 0 || b.bgDelegates.length > 0) {
    syncTurnBgTasks(d);
    return;
  }
  if (d.turn.subagents.some((r) => r.status === 'running' && !r.background)) {
    syncTurnBgTasks(d);
    return;
  }
  if (!isActive(d.turn)) {
    syncTurnBgTasks(d);
    return;
  }
  finishTurn(d.turn, 'done', d.now);
  b.pending = false;
  syncTurnBgTasks(d);
}

// ───────────── 定位 ─────────────

export function getTurn(d: Draft, scope: string): Turn | undefined {
  if (scope === '') return d.turn;
  return d.turn.subagents.find((r) => r.toolUseId === scope)?.turn;
}

export function findRun(d: Draft, toolUseId: string): SubagentRun | undefined {
  return d.turn.subagents.find((r) => r.toolUseId === toolUseId);
}

function markRunning(t: Turn): void {
  if (t.status === 'understanding') t.status = 'running';
}

// ───────────── 文字 ─────────────

/** 把正在占据 answer 的文字收进 steps（之后又出现了工具/思考/新一段文字） */
export function flushAnswer(d: Draft, scope: string): void {
  const key = d.book.answerKey[scope];
  if (key === undefined) return;
  delete d.book.answerKey[scope];
  delete d.book.textStreaming[scope];
  const t = getTurn(d, scope);
  if (!t) return;
  const ref = d.book.blocks[key];
  const base: BlockRef = ref ?? { scope, kind: 'text', where: 'answer', idx: -1 };
  if (t.answer.trim() === '') {
    t.answer = '';
    d.book.blocks[key] = { ...base, where: 'step', idx: -1 };
    return;
  }
  const idx = t.steps.length;
  t.steps.push({ kind: 'text', text: t.answer });
  t.answer = '';
  d.book.blocks[key] = { ...base, where: 'step', idx };
}

export function ensureText(d: Draft, scope: string, key: string): BlockRef | null {
  const t = getTurn(d, scope);
  if (!t) return null;
  const ex = d.book.blocks[key];
  if (ex && ex.kind === 'text') return ex;
  flushAnswer(d, scope);
  const ref: BlockRef = { scope, kind: 'text', where: 'answer', idx: -1 };
  d.book.blocks[key] = ref;
  d.book.answerKey[scope] = key;
  t.answer = '';
  return ref;
}

/** 写入文字块内容：set 覆盖（完整消息），append 追加（text_delta）。同时更新状态行文字 */
export function writeText(d: Draft, key: string, ref: BlockRef, text: string, mode: 'set' | 'append'): void {
  const t = getTurn(d, ref.scope);
  if (!t) return;
  let full: string;
  if (ref.where === 'answer') {
    if (d.book.answerKey[ref.scope] !== key) return;
    t.answer = mode === 'set' ? text : t.answer + text;
    full = t.answer;
  } else {
    const st = t.steps[ref.idx];
    if (!st || st.kind !== 'text') return;
    st.text = mode === 'set' ? text : st.text + text;
    full = st.text;
  }
  const line = statusLine(full);
  if (line) {
    t.statusText = line;
    markRunning(t);
  }
}

export function endText(d: Draft, key: string): void {
  const ref = d.book.blocks[key];
  if (!ref || ref.kind !== 'text') return;
  if (d.book.textStreaming[ref.scope] === key) delete d.book.textStreaming[ref.scope];
}

// ───────────── 思考 ─────────────

export function ensureThinking(d: Draft, scope: string, key: string, streaming: boolean): BlockRef | null {
  const t = getTurn(d, scope);
  if (!t) return null;
  const ex = d.book.blocks[key];
  if (ex && ex.kind === 'thinking') return ex;
  flushAnswer(d, scope);
  const step: ThinkingStep = { kind: 'thinking', text: '' };
  if (streaming) step.streaming = true;
  const idx = t.steps.length;
  t.steps.push(step);
  const ref: BlockRef = { scope, kind: 'thinking', where: 'step', idx };
  d.book.blocks[key] = ref;
  if (streaming) d.book.thinkingKey[scope] = key;
  markRunning(t);
  return ref;
}

export function thinkingStep(d: Draft, ref: BlockRef): ThinkingStep | undefined {
  const st = getTurn(d, ref.scope)?.steps[ref.idx];
  return st && st.kind === 'thinking' ? st : undefined;
}

export function endThinking(d: Draft, key: string): void {
  const ref = d.book.blocks[key];
  if (!ref || ref.kind !== 'thinking') return;
  const st = thinkingStep(d, ref);
  if (st) delete st.streaming;
  if (d.book.thinkingKey[ref.scope] === key) delete d.book.thinkingKey[ref.scope];
}

// ───────────── 工具与子代理 ─────────────

function addSubagent(d: Draft, id: string, input: unknown): void {
  if (findRun(d, id)) return;
  const o = isObj(input) ? input : {};
  const run: SubagentRun = {
    toolUseId: id,
    title: str(o.description),
    status: 'running',
    // ensureTool 已先 flushAnswer，之前的文字都在 steps 里
    afterStep: d.turn.steps.length,
    turn: {
      id: `sub-${id}`,
      userText: str(o.prompt),
      attachments: [],
      status: 'understanding',
      statusText: '正在理解问题',
      steps: [],
      answer: '',
      subagents: [],
      skills: [],
      startedAt: d.now,
    },
  };
  run.delegate = true;
  if (str(o.type)) run.subagentType = str(o.type);
  d.turn.subagents.push(run);
}

export function ensureTool(d: Draft, scope: string, key: string, id: string, name: string, input: unknown, streaming: boolean, rawTool?: string): void {
  const t = getTurn(d, scope);
  if (!t) return;
  name = agentToolName(name);
  const ex = d.book.tools[id];
  if (ex) {
    d.book.blocks[key] = { scope: ex.scope, kind: 'tool', where: 'step', idx: ex.idx, toolId: id };
    if (!ex.agent && !ex.foreign) {
      const st = getTurn(d, ex.scope)?.steps[ex.idx];
      if (st && st.kind === 'tool') {
        if (name && st.name !== name) {
          st.name = name;
          st.summary = toolSummary(st.name, st.input);
        }
        if (rawTool && !st.rawTool) st.rawTool = rawTool;
      }
    }
    return;
  }
  flushAnswer(d, scope);
  markRunning(t);
  if (scope === '' && name === DELEGATE_TOOL && !(isObj(input) && input.mode === 'independent')) {
    addSubagent(d, id, input);
    d.book.tools[id] = { scope, idx: -1, agent: true };
    d.book.blocks[key] = { scope, kind: 'tool', where: 'step', idx: -1, toolId: id };
    return;
  }
  const foreign = normalizeForeignTool(name, input);
  const stepName = foreign ? foreign.name : name;
  const stepInput = foreign ? foreign.input : normalizeAgyFile(name, input);
  if (stepName === 'Skill') addSkillLoad(t, id, stepInput);
  const idx = t.steps.length;
  const step: ToolStep = { kind: 'tool', id, name: stepName, input: stepInput, summary: toolSummary(stepName, stepInput) };
  const effectiveRaw = rawTool || (foreign ? name : '');
  if (effectiveRaw) step.rawTool = effectiveRaw;
  if (streaming) step.streaming = true;
  t.steps.push(step);
  d.book.tools[id] = foreign ? { scope, idx, foreign: name } : { scope, idx };
  d.book.blocks[key] = { scope, kind: 'tool', where: 'step', idx, toolId: id };
}

/** 工具输入有了新值（完整对象，或流式期间尚不能解析的原始字符串） */
export function setToolInput(d: Draft, id: string, input: unknown): void {
  const ref = d.book.tools[id];
  if (!ref) return;
  if (ref.agent) {
    const run = findRun(d, id);
    const o = isObj(input) ? input : null;
    if (!run || !o) return;
    // 流式开始时还没有 mode；独立会话只保留工具步骤，不进入主轮等待名单。
    if (o.mode === 'independent') {
      d.turn.subagents = d.turn.subagents.filter(r => r.toolUseId !== id);
      const idx = d.turn.steps.length;
      d.turn.steps.push({ kind: 'tool', id, name: DELEGATE_TOOL, input, summary: toolSummary(DELEGATE_TOOL, input) });
      d.book.tools[id] = { scope: ref.scope, idx };
      return;
    }
    if (str(o.description)) run.title = str(o.description);
    if (str(o.type)) run.subagentType = str(o.type);
    if (str(o.prompt)) run.turn.userText = str(o.prompt);
    return;
  }
  const st = getTurn(d, ref.scope)?.steps[ref.idx];
  if (st && st.kind === 'tool') {
    const mapped = ref.foreign ? normalizeForeignTool(ref.foreign, input) : null;
    if (mapped) st.name = mapped.name;
    const nextInput = mapped ? mapped.input : normalizeAgyFile(st.name, input);
    st.input = nextInput;
    st.summary = toolSummary(st.name, nextInput);
    if (st.name === 'Skill' && isObj(nextInput)) {
      const k = findSkill(getTurn(d, ref.scope), id);
      if (k) fillSkillInput(k, nextInput);
    }
  }
}

/** 去掉尾部空白后最后一个字符是否为 } */
function endsWithBrace(s: string): boolean {
  for (let i = s.length - 1; i >= 0; i--) {
    const c = s.charCodeAt(i);
    if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) continue;
    return c === 0x7d;
  }
  return false;
}

/** 流式输入的 JSON 片段累积：能解析就用对象；Agent 的 description 尽早用正则抠出来 */
export function appendToolJson(d: Draft, key: string, id: string, partial: string): void {
  const buf = (d.book.bufs[key] ?? '') + partial;
  d.book.bufs[key] = buf;
  const ref = d.book.tools[id];
  if (!ref) return;
  // 对象 JSON 一定以 } 结尾：其它时候不必尝试解析（每个片段都解析整个缓冲是 O(n²)）
  const parsed = endsWithBrace(buf) ? tryParse(buf) : undefined;
  if (isObj(parsed)) {
    setToolInput(d, id, parsed);
    return;
  }
  if (ref.agent) {
    const run = findRun(d, id);
    if (run && !run.title) {
      const desc = peekJsonString(buf, 'description');
      if (desc) run.title = desc;
    }
    return;
  }
  setToolInput(d, id, buf);
}

export function endTool(d: Draft, key: string): void {
  const ref = d.book.blocks[key];
  if (!ref || ref.kind !== 'tool' || ref.toolId === undefined) return;
  const buf = d.book.bufs[key];
  if (buf !== undefined) {
    const parsed = tryParse(buf);
    if (isObj(parsed)) setToolInput(d, ref.toolId, parsed);
    delete d.book.bufs[key];
  }
  const tref = d.book.tools[ref.toolId];
  if (!tref) return;
  if (tref.agent) {
    const run = findRun(d, ref.toolId);
    if (run && !run.title) run.title = run.subagentType ?? 'AgentStart';
  } else {
    const st = getTurn(d, tref.scope)?.steps[tref.idx];
    if (st && st.kind === 'tool') delete st.streaming;
  }
}

/** 子代理结束（只作用于仍在 running 的） */
export function endSub(d: Draft, toolUseId: string, status: 'done' | 'error'): void {
  const run = findRun(d, toolUseId);
  if (!run || run.status !== 'running') return;
  run.status = status;
  finishTurn(run.turn, status, d.now, status === 'error' ? '出错了' : undefined);
}

function delegateReceipt(content: unknown) {
  const value = tryParse(textOf(content));
  if (!isObj(value) || value.status !== 'accepted') return;
  const conversationId = str(value.session_id).trim(), taskId = str(value.task_id).trim();
  if (conversationId.startsWith('dlg_') && taskId) return { conversationId, taskId };
}

/** 终态后的 accepted 代表新工作；原回答留在上一子轮，不会填进新一代。 */
export function beginDelegateWork(turn: Turn, old: SubagentRun, taskId: string, text: string, at: number): void {
  if (old.taskId === taskId) return;
  const prev = cloneTurn(old.turn);
  if (isActive(prev)) finishTurn(prev, 'done', at);
  const prevTurns = [...(old.prevTurns ?? []), prev];
  const next: SubagentRun = {
    ...old, taskId, background: true, status: 'running', afterStep: turn.steps.length, prevTurns,
    turn: { ...makeTurn(0, text, at), id: `sub-${old.toolUseId}-${prevTurns.length}` },
  };
  delete next.delegateState;
  const i = turn.subagents.findIndex(r => r.toolUseId === old.toolUseId);
  if (i < 0) turn.subagents.push(next);
  else turn.subagents[i] = next;
}

export function acceptedAppend(step: ToolStep) {
  if (step.name !== 'mcp__cosyee__AgentAppend' || !step.result || step.result.isError || !isObj(step.input)) return;
  const receipt = delegateReceipt(step.result.content);
  if (receipt && receipt.conversationId === step.input.session_id) return { ...receipt, text: str(step.input.message) };
}

/** tool_result 回填。 */
export function applyToolResult(d: Draft, id: string, content: unknown, isError: boolean, turns: readonly Turn[] = []): void {
  const ref = d.book.tools[id];
  if (!ref) return;
  if (ref.agent) {
    const run = findRun(d, id);
    if (!run) return;
    // AgentStart 成功仅表示受理，等待任务快照或完成通知。
    if (!isError) {
      run.background = true;
      const receipt = delegateReceipt(content);
      if (receipt && (!run.taskId || run.taskId === receipt.taskId)) Object.assign(run, receipt);
      return;
    }
    if (run.turn.steps.length === 0 && !run.turn.answer.trim()) {
      run.turn.answer = textOf(content);
    }
    endSub(d, id, 'error');
    return;
  }
  const st = getTurn(d, ref.scope)?.steps[ref.idx];
  if (st && st.kind === 'tool') {
    st.result = { content, isError };
    delete st.streaming;
    const follow = ref.scope === '' && acceptedAppend(st);
    if (follow) {
      const find = (t: Turn) => t.subagents.find(r => r.delegate && r.conversationId === follow.conversationId);
      let old = find(d.turn);
      for (let i = turns.length - 1; !old && i >= 0; i--) old = find(turns[i]!);
      if (old) beginDelegateWork(d.turn, old, follow.taskId, follow.text, d.now);
    }
    if (st.name === 'Skill') {
      const k = findSkill(getTurn(d, ref.scope), id);
      if (k) {
        if (isError) {
          k.status = 'error';
          k.error = skillErrorText(content);
        } else {
          k.status = 'loaded';
          // kit 引擎（codex / agy / pi）的 Skill 结果是普通 tool_result，正文就在文本里，直接写入 body，避免面板回退去读磁盘
          if (k.body === undefined) applySkillBody(d, ref.scope, textOf(content), id);
        }
      }
    }
  }
}

// ───────────── 技能加载（Skill 工具 / 用户输入 /技能名） ─────────────

const SKILL_BODY_RE = /^Base directory for this skill:[ \t]*([^\r\n]*)(?:\r?\n\r?\n?|$)([\s\S]*)$/;
const TOOL_ERROR_RE = /<tool_use_error>([\s\S]*?)<\/tool_use_error>/;

function findSkill(t: Turn | undefined, id: string): SkillLoad | undefined {
  return t?.skills?.find((k) => k.id === id);
}

/** 把 Skill 工具的 input（skill / args）写进加载记录 */
function fillSkillInput(k: SkillLoad, input: Record<string, unknown>): void {
  if (str(input.skill)) k.name = str(input.skill);
  if (str(input.args)) k.args = str(input.args);
}

/** 模型调用 Skill 工具：在所属轮追加一条 loading 的加载记录（流式开始时 input 还是空的，之后由 setToolInput 补全） */
function addSkillLoad(t: Turn, id: string, input: unknown): void {
  const skills = (t.skills ??= []);
  if (skills.some((k) => k.id === id)) return;
  const k: SkillLoad = { id, name: '', source: 'model', status: 'loading', afterStep: t.steps.length };
  if (isObj(input)) fillSkillInput(k, input);
  skills.push(k);
}

/** 失败原因：去掉 <tool_use_error> 标签 */
function skillErrorText(content: unknown): string {
  const text = textOf(content);
  return (TOOL_ERROR_RE.exec(text)?.[1] ?? text).trim();
}

/** 用户输入 /技能名 参数：本轮追加一条 user 来源的记录（实时没有正文，历史由 applySkillBody 补上）；已有则返回原记录 */
export function addUserSkill(t: Turn, name: string, args: string): SkillLoad {
  const id = `user:${t.id}`;
  const skills = (t.skills ??= []);
  let k = skills.find((x) => x.id === id);
  if (!k) {
    k = { id, name, source: 'user', status: 'loaded', afterStep: 0 };
    if (args) k.args = args;
    skills.push(k);
  }
  return k;
}

/** 技能正文：user 消息里以「Base directory for this skill:」开头的文字 → { 目录, 正文 }；不是则 null */
export function parseSkillBody(text: string): { dir: string; body: string } | null {
  const m = SKILL_BODY_RE.exec(text);
  return m ? { dir: (m[1] ?? '').trim(), body: m[2] ?? '' } : null;
}

/**
 * 给模型调用的技能挂上正文。toolUseId（历史的 sourceToolUseID）指明所属调用；
 * 没有（实时）时归给该代理最近一个还在等正文的模型调用。找不到就忽略。
 */
export function applySkillBody(d: Draft, scope: string, text: string, toolUseId?: string): void {
  const parsed = parseSkillBody(text);
  if (!parsed) return;
  const t = getTurn(d, toolUseId ? (d.book.tools[toolUseId]?.scope ?? scope) : scope);
  const k = toolUseId
    ? findSkill(t, toolUseId)
    : [...(t?.skills ?? [])].reverse().find((x) => x.source === 'model' && x.status !== 'error' && x.body === undefined);
  if (!k) return;
  k.body = parsed.body;
  if (parsed.dir) k.dir = parsed.dir;
}

// ───────────── 完整 assistant 消息（实时与历史共用） ─────────────


/** 一条完整 assistant 消息：每个 block 按到达顺序对应流式 index，与已有的流式块合并而不是重复 */
export function applyAssistantMessage(d: Draft, scope: string, message: unknown): void {
  if (!isObj(message)) return;
  const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : arr(message.content);
  if (scope !== '' && str(message.model)) {
    const run = findRun(d, scope);
    if (run) run.model = str(message.model);
  }
  const mk = `${scope}|${str(message.id) || `anon-${d.book.seq++}`}`;
  for (const b of content) {
    if (!isObj(b)) continue;
    const n = d.book.seen[mk] ?? 0;
    d.book.seen[mk] = n + 1;
    const key = `${mk}:${n}`;
    if (b.type === 'text') {
      const text = str(b.text);
      if (!text && !d.book.blocks[key]) continue;
      const ref = ensureText(d, scope, key);
      if (ref) writeText(d, key, ref, text, 'set');
      if (d.book.textStreaming[scope] === key) delete d.book.textStreaming[scope];
    } else if (b.type === 'thinking') {
      const ref = ensureThinking(d, scope, key, false);
      const text = str(b.thinking);
      const st = ref && thinkingStep(d, ref);
      if (st && text) st.text = text;
    } else if (b.type === 'tool_use') {
      const id = str(b.id);
      if (!id) continue;
      ensureTool(d, scope, key, id, str(b.name), b.input ?? {}, false, str(b.rawTool));
      if (isObj(b.input)) setToolInput(d, id, b.input);
    }
  }
}

/** user 消息里的 tool_result 块（实时与历史共用）；返回是否含 tool_result */
export function applyToolResults(d: Draft, content: unknown, turns?: readonly Turn[]): boolean {
  let any = false;
  for (const b of arr(content)) {
    if (!isObj(b) || b.type !== 'tool_result') continue;
    const id = str(b.tool_use_id);
    if (!id) continue;
    applyToolResult(d, id, b.content, b.is_error === true, turns);
    any = true;
  }
  return any;
}
