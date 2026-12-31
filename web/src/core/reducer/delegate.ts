// 后台委派的收尾：委派任务快照（delegates）与完成通知（delegate-notification）。
// 后台委派不随主轮结束，它的最终状态只来自这两处。同一个 delegate 调用在多轮里可能有多份副本
// （resolveRun 把旧轮的子代理复制进当前轮），受理后按本次 taskId 更新所有同代副本。
// 对外函数都是不可变更新：没变化的轮 / 运行保持原引用。

import type { CachePoint, DelegateJobInfo, DelegateJobState, DelegateNotification, SubagentRun, Turn } from '@cosyee/shared';
import '../delegateState';
import { cloneTurn, finishTurn, isActive, runningBgDelegates, syncTurnBgTasks, type ConvState } from './core';
import { mergeCachePoints } from './cacheHit';

/** 停止的任务：回答为空时给尾部加这个前缀，让人看出不是正常做完 */
export const STOPPED_PREFIX = '（已停止）';

function matches(run: SubagentRun, source: { toolUseId: string; taskId?: string; conversationId?: string }, known: boolean): boolean {
  if (!run.delegate || !source.taskId) return false;
  if (run.conversationId && source.conversationId && run.conversationId !== source.conversationId) return false;
  // SDK 可能不传原生调用号。已受理的任务可由回执中的会话号和任务号共同确认。
  if (run.taskId && run.conversationId && run.conversationId === source.conversationId) return run.taskId === source.taskId;
  return !!source.toolUseId && run.toolUseId === source.toolUseId &&
    (run.taskId === source.taskId || (!known && !run.taskId && !run.background && run.status === 'running'));
}

// 同一调用号可能被后续请求复用；已归属旧轮的任务不能抢先绑定新请求。
function knownTasks(turns: Turn[]): Set<string> {
  const ids = new Set<string>();
  for (const t of turns) for (const r of t.subagents) if (r.delegate && r.taskId) ids.add(r.taskId);
  return ids;
}

function unconfirmed(run: SubagentRun): SubagentRun {
  if (!run.background || run.status !== 'running') return run;
  const turn = { ...run.turn, status: 'unconfirmed' as const };
  delete turn.endedAt;
  delete turn.reason;
  const next: SubagentRun = { ...run, status: 'unconfirmed', turn };
  delete next.delegateState;
  return next;
}

interface Settle {
  status: 'done' | 'error';
  /** 回答为空时用它补；空串表示不补 */
  answer: string;
  reason?: string;
  /** stopped 落定到 status='done' 时保留细化状态，供卡片区分已停止与已完成 */
  delegateState?: DelegateJobState;
}

const isDelegate = (r: SubagentRun): boolean => r.delegate === true;

/**
 * 停止 → done（回答带前缀，delegateState='stopped'）；其它按字面。text 为空时 answer 为空（不覆盖已有内容）。
 * fill：回答为空时是否仍要给「已停止」留个标记（快照用；完成通知的结果为空就不动回答）
 */
function settleOf(state: 'done' | 'error' | 'stopped', text: string, error?: string, fill = false): Settle {
  if (state === 'error') return { status: 'error', answer: text, reason: error || '出错了' };
  if (state === 'stopped') return { status: 'done', answer: text ? STOPPED_PREFIX + text : fill ? STOPPED_PREFIX : '', delegateState: 'stopped' };
  return { status: 'done', answer: text };
}

/** 仅在草稿上落定；通知没有正文，不能覆盖流式回答。 */
function settle(run: SubagentRun, st: Settle, now: number): void {
  run.status = st.status;
  if (st.delegateState) run.delegateState = st.delegateState;
  else delete run.delegateState;
  if (st.answer && !run.turn.answer.trim()) run.turn.answer = st.answer;
  finishTurn(run.turn, st.status, now, st.status === 'error' ? st.reason : undefined);
}

/** 运行是否已经处在目标状态（避免无谓的克隆 / 重复刷新） */
function settled(run: SubagentRun, st: Settle): boolean {
  if (run.status !== st.status || run.turn.status !== st.status) return false;
  if (run.delegateState !== st.delegateState || run.turn.reason !== st.reason) return false;
  return !(st.answer && !run.turn.answer.trim() && run.turn.answer !== st.answer);
}

/**
 * 委派状态变了：若主轮正等后台委派（result 已到、pending），刷新簿记里的后台委派与状态行的等待列表。
 * 委派都结束了也不在这里收尾——完成通知注入后 CLI 会续轮，由续轮的 result（或服务端回到 idle）收尾，只交付一次。
 */
function refreshWaiting(s: ConvState, turns: Turn[], now: number): ConvState {
  const last = turns[turns.length - 1];
  if (turns === s.turns || !s.book?.pending || !last || !isActive(last)) return turns === s.turns ? s : { ...s, turns };
  const book = { ...s.book, bgDelegates: runningBgDelegates(turns) };
  const turn: Turn = { ...last };
  syncTurnBgTasks({ turn, book, now });
  return { ...s, turns: [...turns.slice(0, -1), turn], book };
}

function mapTurns(turns: Turn[], fn: (r: SubagentRun) => SubagentRun): Turn[] {
  let out: Turn[] | null = null;
  turns.forEach((t, i) => {
    let subs: SubagentRun[] | null = null;
    t.subagents.forEach((r, j) => {
      const n = fn(r);
      if (n === r) return;
      subs ??= t.subagents.slice();
      subs[j] = n;
    });
    if (!subs) return;
    out ??= turns.slice();
    out[i] = { ...t, subagents: subs };
  });
  return out ?? turns;
}

/**
 * 应用委派任务快照（ServerMsg.delegates，完整快照）：
 * - 快照里有的：标记 background；running → 运行中；done / stopped → done；error → error，回答为空时用 tail 补；
 * - 近期表可能淘汰历史任务，缺项只标为状态未确认，不生成错误或结束时间。
 * 只在本次订阅已收到 delegates 消息之后调用。
 */
export function applyDelegates(s: ConvState, jobs: DelegateJobInfo[], now: number = Date.now()): ConvState {
  const known = knownTasks(s.turns);
  const byId = new Map<string, DelegateJobInfo[]>();
  const byTask = new Map<string, DelegateJobInfo[]>();
  for (const job of jobs) {
    const rows = byId.get(job.toolUseId);
    if (rows) rows.push(job);
    else byId.set(job.toolUseId, [job]);
    if (job.taskId) {
      const tasks = byTask.get(job.taskId);
      if (tasks) tasks.push(job);
      else byTask.set(job.taskId, [job]);
    }
  }
  const turns = mapTurns(s.turns, (run) => {
    if (!isDelegate(run)) return run;
    const rows = (run.taskId ? byTask.get(run.taskId) : undefined) ?? byId.get(run.toolUseId);
    if (!rows) return unconfirmed(run);
    const candidates = rows.filter(j => matches(run, j, !!j.taskId && known.has(j.taskId)));
    if (candidates.length !== 1) return run;
    const job = candidates[0]!;
    const bg = job.background && !run.background;
    const bind = job.taskId && !run.taskId ? { taskId: job.taskId, conversationId: run.conversationId ?? job.conversationId } : null;
    if (job.state === 'running' || job.state === 'resuming' || job.state === 'paused') {
      // 前台调用不「复活」（主轮中断时它已被收尾为出错）；后台任务（含 AgentAppend 续跑）才回到未结束态
      if (!job.background && run.status !== 'running') return run;
      const nextDelegateState: DelegateJobState | undefined = job.state === 'running' ? undefined : job.state;
      if (run.status === 'done' || run.status === 'error') return run;
      if (run.status === 'running' && run.delegateState === nextDelegateState && !bg && !bind) return run;
      const c: SubagentRun = { ...run, ...bind, background: job.background || run.background, turn: cloneTurn(run.turn) };
      c.status = 'running';
      if (nextDelegateState) c.delegateState = nextDelegateState;
      else delete c.delegateState;
      c.turn.status = 'running';
      delete c.turn.endedAt;
      delete c.turn.reason;
      return c;
    }
    const st = settleOf(job.state, job.tail, job.error, true);
    if (!bg && !bind && settled(run, st)) return run;
    const c: SubagentRun = { ...run, ...bind, ...(job.background ? { background: true } : {}), turn: cloneTurn(run.turn) };
    settle(c, st, job.endedAt ?? now);
    return c;
  });
  return refreshWaiting(s, turns, now);
}

/** 现在的通知没有正文，出错时只有一行原因 */
function settleNote(n: DelegateNotification, fill = false): Settle {
  return settleOf(n.status, '', n.error, fill);
}

/** 一次后台委派完成通知：找到所有轮里同一任务的运行，落定状态（保留流式收到的回答） */
export function applyDelegateNotification(s: ConvState, n: DelegateNotification, now: number = Date.now()): ConvState {
  const st = settleNote(n);
  const known = knownTasks(s.turns).has(n.taskId);
  const turns = mapTurns(s.turns, (run) => {
    if (!matches(run, n, known)) return run;
    if (run.taskId && settled(run, st)) return run;
    const c: SubagentRun = { ...run, taskId: n.taskId, conversationId: n.conversationId, turn: cloneTurn(run.turn) };
    settle(c, st, now);
    return c;
  });
  return refreshWaiting(s, turns, now);
}

/** 一轮里有多少过程：先比步骤数，再比文字量 */
function fullness(t: Turn, withAnswer: boolean): [number, number] {
  let chars = withAnswer ? t.answer.length : 0;
  for (const s of t.steps) if (s.kind === 'text') chars += s.text.length;
  return [t.steps.length, chars];
}

/**
 * 服务端的过程记录是否比页面上的更全。页面中途刷新 / 重新加载历史后，之前的过程只在记录里；
 * 从头看到尾的委派页面上至少和记录一样全，直接用实时的（逐字流式）。
 */
export function recordFuller(run: SubagentRun, rec: Turn, recPrev?: readonly Turn[]): boolean {
  const pagePrev = run.prevTurns ?? [];
  const prev = recPrev ?? [];
  // 记录里的轮数不同：多于页面（页面漏了追加的消息）以记录为准；少于页面（记录还没写到）不采用
  if (prev.length !== pagePrev.length) return prev.length > pagePrev.length;
  if (prev.some((p, i) => prevFuller(pagePrev[i]!, p))) return true;
  return lastFuller(run, rec);
}

/** 末轮：记录的比页面上的更全 */
function lastFuller(run: SubagentRun, rec: Turn): boolean {
  const [a, b] = [fullness(rec, run.status === 'running'), fullness(run.turn, run.status === 'running')];
  return a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);
}

/** 已收尾的旧轮：记录里的比页面上的更全（比步骤数，再比文字量；旧轮没有流式答案） */
function prevFuller(page: Turn, rec: Turn): boolean {
  const [a, b] = [fullness(rec, true), fullness(page, true)];
  return a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);
}

/**
 * 记录里的轮数比页面多（页面漏了追加消息开的新轮，例如中途刷新）：各轮以记录为准，
 * 只保留首轮页面上的任务文字（来自 tool_use 的 prompt）；末轮按委派状态落定（出错保留页面的错误原因）。
 */
function withMoreTurns(
  run: SubagentRun,
  rec: Turn,
  recPrev: readonly Turn[],
  extra?: { cache?: readonly CachePoint[]; contextWindow?: number },
): SubagentRun {
  const all = [...recPrev, rec];
  const firstText = (run.prevTurns?.[0] ?? run.turn).userText;
  all[0] = { ...all[0]!, userText: firstText || all[0]!.userText };
  if (run.status === 'unconfirmed') {
    const last: Turn = { ...rec, status: 'unconfirmed' };
    delete last.reason;
    delete last.endedAt;
    all[all.length - 1] = last;
  } else if (run.status === 'error') {
    const last = all[all.length - 1]!;
    all[all.length - 1] = { ...last, status: 'error', ...(run.turn.endedAt !== undefined ? { endedAt: run.turn.endedAt } : {}), ...(run.turn.reason !== undefined ? { reason: run.turn.reason } : {}) };
  }
  const mergedCache = extra?.cache?.length ? mergeCachePoints(extra.cache, run.cache) : run.cache;
  const contextWindow = run.contextWindow ?? extra?.contextWindow;
  return {
    ...run,
    ...(mergedCache ? { cache: mergedCache } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    turn: all[all.length - 1]!,
    prevTurns: all.slice(0, -1),
  };
}

/** 用过程记录补全委派子代理：补步骤、正在写的文字、最终结果与历史用量；状态、任务文字仍以页面上的为准 */
export function withRecord(
  run: SubagentRun,
  rec: Turn,
  extra?: { cache?: readonly CachePoint[]; contextWindow?: number; prevTurns?: readonly Turn[] },
): SubagentRun {
  const recPrev = extra?.prevTurns ?? [];
  const pagePrev = run.prevTurns ?? [];
  if (recPrev.length > pagePrev.length) return withMoreTurns(run, rec, recPrev, extra);
  // 记录轮数少于页面（记录还没写到新一轮）：只看页面已有的各轮，末轮不动
  const sameCount = recPrev.length === pagePrev.length;
  const fuller = sameCount && lastFuller(run, rec);
  // 旧轮（已收尾）：记录更全的换成记录的，保留页面上的任务文字 / 标记
  let prevTurns = run.prevTurns;
  if (prevTurns && sameCount && recPrev.some((p, i) => prevFuller(prevTurns![i]!, p))) {
    prevTurns = prevTurns.map((t, i) => (prevFuller(t, recPrev[i]!) ? { ...t, steps: recPrev[i]!.steps, answer: recPrev[i]!.answer } : t));
  }
  const prevChanged = prevTurns !== run.prevTurns;
  const answer = !sameCount ? run.turn.answer : run.status === 'running' ? (fuller ? rec.answer : run.turn.answer) : finalAnswer(run, rec.answer);
  const mergedCache = extra?.cache?.length ? mergeCachePoints(extra.cache, run.cache) : run.cache;
  const cacheChanged = mergedCache !== run.cache;
  const contextWindow = run.contextWindow ?? extra?.contextWindow;
  const winChanged = contextWindow !== run.contextWindow;
  if (!fuller && !prevChanged && answer === run.turn.answer && !cacheChanged && !winChanged) return run;
  return {
    ...run,
    ...(prevChanged && prevTurns ? { prevTurns } : {}),
    ...(cacheChanged && mergedCache ? { cache: mergedCache } : {}),
    ...(winChanged && contextWindow !== undefined ? { contextWindow } : {}),
    ...(fuller || answer !== run.turn.answer ? { turn: { ...run.turn, ...(fuller ? { steps: rec.steps } : {}), answer } } : {}),
  };
}

/** 已结束的委派：完成通知不带正文，页面上的回答可能是空的或任务快照里截过的尾部，记录里的更长就用记录的 */
function finalAnswer(run: SubagentRun, rec: string): string {
  const cur = run.turn.answer;
  if (run.status === 'error') return cur || rec;
  const prefix = cur.startsWith(STOPPED_PREFIX) ? STOPPED_PREFIX : '';
  return rec.length > cur.length - prefix.length ? prefix + rec : cur;
}

/** 历史回放用：原地更新（turns 是正在构建的、没人持有引用的数组） */
export function settleFromNotification(turns: Turn[], n: DelegateNotification, at: number): void {
  const st = settleNote(n, true);
  const known = knownTasks(turns).has(n.taskId);
  for (const t of turns) {
    for (const run of t.subagents) {
      if (!matches(run, n, known)) continue;
      run.taskId = n.taskId;
      run.conversationId = n.conversationId;
      settle(run, st, at);
    }
  }
}
