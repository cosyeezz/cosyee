import { describe, expect, it } from 'vitest';
import { formatDelegateNotification, type DelegateJobInfo } from '@cosyee/shared';
import { applyDelegates, applyEvent, applyEvents, applyStatus, fromHistory, initState, prependHistory, recordFuller, subagentHistoryFromHistory, subagentTurnFromHistory, toolSummary, withRecord, type ConvState, type DelegateNoteAt } from './reducer';

// 后台委派（AgentStart / AgentAppend 续跑）：主轮结束不影响它，状态由任务快照或完成通知决定
const D = 'toolu_D';
const NOW = 2_000_000;
const user = (text: string, id?: string) => ({ type: 'cosyee_user', text, at: 1_000_000, ...(id ? { id } : {}) });
const call = (id = D, name = 'mcp__cosyee__AgentStart', input: unknown = { description: '重构登录页', prompt: '把登录页拆组件' }) => ({
  type: 'assistant',
  parent_tool_use_id: null,
  message: { id: `m-${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
});
const result = (text: string, id = D, isError = false) => ({
  type: 'user',
  parent_tool_use_id: null,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }], is_error: isError }] },
});
const bgResult = (id = D) => result(JSON.stringify({ session_id: 'dlg_1', task_id: 'task_1', status: 'accepted' }), id);
const done = { type: 'result', subtype: 'success', is_error: false };
/** 后台委派过程里的一段文字（parent_tool_use_id = delegate 调用） */
const progress = (text: string, id = D, mid = 'agy-1') => ({
  type: 'assistant',
  parent_tool_use_id: id,
  message: { id: `${mid}-${text}`, role: 'assistant', model: 'gemini-3-pro', content: [{ type: 'text', text }] },
});
const job = (over: Partial<DelegateJobInfo> = {}): DelegateJobInfo => ({
  toolUseId: D, taskId: 'task_1', conversationId: 'dlg_1', description: '重构登录页', background: true, state: 'running', startedAt: 1, pending: 0, tail: '', ...over,
});
const play = (events: unknown[], s: ConvState = initState()): ConvState => applyEvents(s, events, NOW);
const runOf = (s: ConvState, turn = s.turns.length - 1) => s.turns[turn]!.subagents.find((r) => r.toolUseId === D)!;

/** 后台启动后主轮 result 到达：主轮等后台委派（保持 running） */
const launchedAndWaiting = (): ConvState => play([user('后台做一下'), call(), bgResult(), { type: 'assistant', parent_tool_use_id: null, message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: '已在后台启动' }] } }, done]);
/** 主轮已结束（服务端放弃等待回到 idle，例如本轮请求了压缩 / 用户中断），后台委派仍在跑 */
const launchedAndDone = (): ConvState => applyStatus(launchedAndWaiting(), 'idle', undefined, NOW);

describe('后台委派：启动', () => {
  it('AgentStart 回执不结束子代理，也不当回答', () => {
    const s = play([user('x'), call(), bgResult()]);
    const run = runOf(s);
    expect(run).toMatchObject({ status: 'running', background: true, delegate: true });
    expect(run.subagentType).toBeUndefined();
    expect(run.turn.answer).toBe('');
    expect(run.turn.status).not.toBe('done');
  });

  it('独立会话启动不进入委派等待名单', () => {
    const s = play([user('x'), call(D, 'AgentStart', { mode: 'independent', description: '另开', prompt: '独立任务' })]);
    expect(s.turns[0]!.subagents).toEqual([]);
    expect(s.turns[0]!.steps).toContainEqual(expect.objectContaining({ name: 'mcp__cosyee__AgentStart' }));
  });

  it('主轮 result 后仍有后台委派在跑：主轮保持 running，状态行列出等待的委派', () => {
    const s = launchedAndWaiting();
    expect(s.turns[0]!.status).toBe('running');
    expect(s.turns[0]!.waitingTasks).toEqual([{ id: D, kind: 'awaited', description: '重构登录页' }]);
    expect(runOf(s)).toMatchObject({ status: 'running', background: true });
  });

  it('服务端回到 idle（放弃等待）时主轮收尾为 done，后台委派仍在运行', () => {
    const s = launchedAndDone();
    expect(s.turns[0]!.status).toBe('done');
    expect(s.turns[0]!.waitingTasks).toBeUndefined();
    expect(runOf(s)).toMatchObject({ status: 'running', background: true });
  });

  it('idle / exited 状态兜底不收尾后台委派', () => {
    const s = play([user('x'), call(), bgResult()]);
    const idle = applyStatus(s, 'idle', undefined, NOW);
    expect(idle.turns[0]!.status).toBe('done');
    expect(runOf(idle).status).toBe('running');
    const exited = applyStatus(s, 'exited', 'boom', NOW);
    expect(exited.turns[0]!.status).toBe('error');
    expect(runOf(exited).status).toBe('running');
  });

  it('已收到成功 result、只在等后台时进程退出：主轮按 done 收尾，不标出错', () => {
    const exited = applyStatus(launchedAndWaiting(), 'exited', 'boom', NOW);
    expect(exited.turns[0]!.status).toBe('done');
  });

  it('开新一轮时上一轮的后台委派不被收尾', () => {
    const s = play([user('x'), call(), bgResult(), user('再来一个')]);
    expect(s.turns).toHaveLength(2);
    expect(s.turns[0]!.status).toBe('done');
    expect(runOf(s, 0).status).toBe('running');
  });
});

describe('后台委派：主轮结束后的进度', () => {
  it('进度只更新子代理，不重开已结束的主轮', () => {
    const s0 = launchedAndDone();
    const s = play([progress('正在拆组件'), progress('拆完了')], s0);
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0]!.status).toBe('done');
    expect(s.turns[0]!.endedAt).toBe(s0.turns[0]!.endedAt);
    expect(s.book!.inRound).toBe(false);
    const run = runOf(s);
    expect(run.status).toBe('running');
    expect(run.turn.steps.length + (run.turn.answer ? 1 : 0)).toBeGreaterThan(0);
    expect(run.model).toBe('gemini-3-pro');
  });

  it('流式进度同样不重开主轮', () => {
    const sub = (event: unknown) => ({ type: 'stream_event', parent_tool_use_id: D, api_message_id: 'agy-s', event });
    const s = play(
      [
        sub({ type: 'message_start', message: { id: 'agy-s' } }),
        sub({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
        sub({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '流式输出' } }),
      ],
      launchedAndDone(),
    );
    expect(s.turns[0]!.status).toBe('done');
    expect(runOf(s).turn.answer).toBe('流式输出');
  });

  it('子代理自己的 tool_result 也不重开主轮', () => {
    const s = play(
      [
        progress('x'),
        { type: 'user', parent_tool_use_id: D, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'agy_1', content: '{}', is_error: false }] } },
      ],
      launchedAndDone(),
    );
    expect(s.turns[0]!.status).toBe('done');
  });

  it('后台委派在更早的轮里：进度复制进当前轮，当前轮结束后不被它重开', () => {
    const s1 = play([user('x'), call(), bgResult(), done, user('第二问'), { type: 'assistant', parent_tool_use_id: null, message: { id: 'm9', role: 'assistant', content: [{ type: 'text', text: '好' }] } }, done]);
    // 更早轮里的后台委派同样让当前轮等待（例如压缩后的续接轮）
    expect(s1.turns[1]!.status).toBe('running');
    expect(s1.turns[1]!.waitingTasks?.map((x) => x.id)).toEqual([D]);
    const s0 = applyStatus(s1, 'idle', undefined, NOW);
    expect(s0.turns[1]!.status).toBe('done');
    const s = play([progress('后台又吐了一段')], s0);
    expect(s.turns).toHaveLength(2);
    expect(s.turns[1]!.status).toBe('done');
    expect(runOf(s, 1)).toMatchObject({ status: 'running', background: true });
    expect(runOf(s, 0).status).toBe('running');
  });

  it('AgentAppend 续跑已结束的委派：同一个子代理回到运行中并标为后台，主轮不动', () => {
    const s0 = applyDelegates(launchedAndDone(), [job({ state: 'done' })], NOW);
    expect(runOf(s0)).toMatchObject({ status: 'done' });
    const s = play([progress('续跑的输出')], s0);
    expect(runOf(s)).toMatchObject({ status: 'running', background: true });
    expect(s.turns[0]!.status).toBe('done');
  });

  it('停止 / 超时后才到的收尾事件（文本块结束、工具「已中断」）不让已结束的委派回到运行中', () => {
    const stream = (event: unknown) => ({ type: 'stream_event', parent_tool_use_id: D, api_message_id: 'agy-t1', event });
    const running = play([
      user('x'), call(),
      stream({ type: 'message_start', message: { id: 'agy-t1', model: 'gemini' } }),
      stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '等脚本跑完' } }),
    ]);
    expect(runOf(running).status).toBe('running');
    const closers = [
      stream({ type: 'content_block_stop', index: 0 }),
      { type: 'user', parent_tool_use_id: D, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'agy_x', content: '已中断', is_error: true }] } },
    ];
    // 未受理的工具请求失败后，迟到的收尾事件不能重开任务。
    const timedOut = play([result('timed out after 3600s', D, true)], running);
    expect(runOf(play(closers, timedOut))).toMatchObject({ status: 'error', turn: { status: 'error' } });
    expect(runOf(play(closers, timedOut)).background).toBeUndefined();
    // 先到任务快照（已停止），再到收尾事件；主轮已进入下一轮也一样
    const stopped = applyDelegates(play([bgResult()], running), [job({ state: 'stopped', endedAt: 5 })], NOW);
    expect(runOf(play(closers, stopped)).status).toBe('done');
    const next = play([done, user('下一句')], stopped);
    expect(play(closers, next).turns[1]!.subagents).toEqual([]);
    expect(runOf(play(closers, next), 0).status).toBe('done');
    // 真正的续跑（有新内容）仍然回到运行中
    expect(runOf(play([...closers, stream({ type: 'message_start', message: { id: 'agy-t2' } })], stopped))).toMatchObject({ status: 'running', background: true });
  });

  it('完成通知触发的续轮：同一轮继续，先前文字转为过程，只交付一次', () => {
    const s0 = launchedAndWaiting();
    // 委派做完（快照先到）：主轮仍在等续轮，不提前收尾，等待列表清空
    const s1 = applyDelegates(s0, [job({ state: 'done', endedAt: 5 })], NOW);
    expect(s1.turns[0]!.status).toBe('running');
    expect(runOf(s1).status).toBe('done');
    expect(s1.turns[0]!.waitingTasks).toBeUndefined();
    // 通知注入后 CLI 续轮
    const s = play(
      [{ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'm-n' } } }, { type: 'assistant', parent_tool_use_id: null, message: { id: 'm-n', role: 'assistant', content: [{ type: 'text', text: '后台那边做完了' }] } }, done],
      s1,
    );
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0]!.status).toBe('done');
    expect(s.turns[0]!.answer).toBe('后台那边做完了');
    expect(s.turns[0]!.steps.some((x) => x.kind === 'text' && x.text === '已在后台启动')).toBe(true);
  });
});

describe('applyDelegates：任务快照', () => {
  it('done：子代理 done，回答为空时用 tail 补', () => {
    const s = applyDelegates(launchedAndDone(), [job({ state: 'done', tail: '最终回答', endedAt: 5 })], NOW);
    const run = runOf(s);
    expect(run).toMatchObject({ status: 'done', background: true });
    expect(run.turn).toMatchObject({ status: 'done', answer: '最终回答' });
  });

  it('已有回答不覆盖；stopped 回答为空时加（已停止）前缀；error 记原因', () => {
    const withAnswer = applyDelegates(play([progress('过程中的回答')], launchedAndDone()), [job({ state: 'done', tail: '别的' })], NOW);
    expect(runOf(withAnswer).turn.answer).not.toBe('别的');
    const stopped = applyDelegates(launchedAndDone(), [job({ state: 'stopped', tail: '做到一半' })], NOW);
    expect(runOf(stopped)).toMatchObject({ status: 'done' });
    expect(runOf(stopped).turn.answer).toBe('（已停止）做到一半');
    const err = applyDelegates(launchedAndDone(), [job({ state: 'error', tail: '', error: 'agy 崩了' })], NOW);
    expect(runOf(err)).toMatchObject({ status: 'error' });
    expect(runOf(err).turn.reason).toBe('agy 崩了');
  });

  it('更新所有轮里的同名副本', () => {
    const s0 = play([user('x'), call(), bgResult(), done, user('第二问'), done]);
    const s1 = play([progress('又一段')], s0); // 复制进第二轮
    expect(s1.turns[1]!.subagents).toHaveLength(1);
    const s = applyDelegates(s1, [job({ state: 'done', tail: '好了' })], NOW);
    expect(runOf(s, 0).status).toBe('done');
    expect(runOf(s, 1).status).toBe('done');
    expect(runOf(s, 0).turn.answer).toBe('好了');
  });

  it('迟到的 running 快照不能复活同代已结束任务或未受理的请求', () => {
    const finished = applyDelegates(launchedAndDone(), [job({ state: 'done', tail: 'a' })], NOW);
    const again = applyDelegates(finished, [job({ state: 'running' })], NOW);
    expect(again).toBe(finished);
    expect(runOf(again)).toMatchObject({ status: 'done', turn: { status: 'done', answer: 'a' } });
    const rejected = play([user('x'), call(), result('未受理', D, true), done]);
    expect(runOf(applyDelegates(rejected, [job({ state: 'running', background: false })], NOW)).status).toBe('error');
  });

  it('快照缺项是未确认，保留已有回答、不再等待；等待受理与已结束的不受影响', () => {
    const running = play([progress('已有进度')], launchedAndWaiting());
    const lost = applyDelegates(running, [], NOW);
    expect(runOf(lost)).toMatchObject({ status: 'unconfirmed', taskId: 'task_1', turn: { status: 'unconfirmed', answer: '已有进度' } });
    expect(runOf(lost).turn.endedAt).toBeUndefined();
    expect(runOf(lost).turn.reason).toBeUndefined();
    expect(lost.turns[0]!.waitingTasks).toBeUndefined();
    expect(lost.book?.bgDelegates).toEqual([]);
    expect(applyDelegates(lost, [], NOW)).toBe(lost);
    expect(runOf(running).status).toBe('running');
    const again = applyDelegates(lost, [job({ taskId: 'task_1', state: 'resuming' })], NOW);
    expect(runOf(again)).toMatchObject({ status: 'running', delegateState: 'resuming', turn: { answer: '已有进度' } });
    expect(again.turns[0]!.waitingTasks?.map(x => x.id)).toEqual([D]);
    const fg = play([user('x'), call()]);
    expect(runOf(applyDelegates(fg, [], NOW)).status).toBe('running');
    const ended = applyDelegates(launchedAndDone(), [job({ state: 'done', tail: 'a' })], NOW);
    expect(runOf(applyDelegates(ended, [], NOW)).status).toBe('done');
  });

  it('没有变化时原样返回，且不改动传入的状态（不可变）', () => {
    const s = launchedAndDone();
    const before = JSON.stringify(s);
    const same = applyDelegates(s, [job()], NOW);
    expect(same).toBe(s);
    applyDelegates(s, [job({ state: 'done', tail: 'x' })], NOW);
    expect(JSON.stringify(s)).toBe(before);
    const x = applyDelegates(s, [job({ state: 'done', tail: 'x' })], NOW);
    expect(applyDelegates(x, [job({ state: 'done', tail: 'x' })], NOW)).toBe(x);
  });

  it('resuming / paused 独立写入 delegateState，同时保持 status=running（未结束）语义，并支持状态流转与幂等', () => {
    const s0 = launchedAndDone();
    const paused = applyDelegates(s0, [job({ state: 'paused' })], NOW);
    expect(runOf(paused)).toMatchObject({ status: 'running', delegateState: 'paused' });
    expect(applyDelegates(paused, [job({ state: 'paused' })], NOW)).toBe(paused);

    const resuming = applyDelegates(paused, [job({ state: 'resuming' })], NOW);
    expect(runOf(resuming)).toMatchObject({ status: 'running', delegateState: 'resuming' });
    expect(applyDelegates(resuming, [job({ state: 'resuming' })], NOW)).toBe(resuming);

    const backRunning = applyDelegates(resuming, [job({ state: 'running' })], NOW);
    expect(runOf(backRunning).status).toBe('running');
    expect(runOf(backRunning).delegateState).toBeUndefined();

    const stopped = applyDelegates(resuming, [job({ state: 'stopped', tail: '中止' })], NOW);
    expect(runOf(stopped)).toMatchObject({ status: 'done', delegateState: 'stopped' });
    expect(applyDelegates(stopped, [job({ state: 'stopped', tail: '中止' })], NOW)).toBe(stopped);

    const finished = applyDelegates(resuming, [job({ state: 'done', tail: '完成' })], NOW);
    expect(runOf(finished).status).toBe('done');
    expect(runOf(finished).delegateState).toBeUndefined();
  });

  it('受理回执到达前可更新 paused，但失败的启动请求不会复活', () => {
    const fgRunning = play([user('x'), call()]);
    const fgPaused = applyDelegates(fgRunning, [job({ state: 'paused', background: false })], NOW);
    expect(runOf(fgPaused)).toMatchObject({ status: 'running', delegateState: 'paused' });
    const fgDone = play([user('x'), call(), result('启动失败', D, true), done]);
    expect(applyDelegates(fgDone, [job({ state: 'resuming', background: false })], NOW)).toBe(fgDone);
  });
});

describe('后台委派：完成通知', () => {
  const idNote = (status: 'done' | 'error' | 'stopped', result = '') =>
    formatDelegateNotification({ conversationId: 'dlg_1', taskId: 'task_1', toolUseId: D, status, description: '重构登录页', resultId: 'res_1', result });
  const note = () => idNote('done');
  const histEntries = (text: string) => [
    { type: 'user', timestamp: '2026-11-16T10:00:00.000Z', sessionId: 'S', message: { role: 'user', content: '后台做一下' } },
    { ...call(), timestamp: '2026-11-16T10:00:01.000Z' },
    { ...bgResult(), timestamp: '2026-11-16T10:00:02.000Z' },
    { type: 'system', subtype: 'turn_duration', durationMs: 3000, timestamp: '2026-11-16T10:00:03.000Z' },
    { type: 'user', timestamp: '2026-11-16T10:05:00.000Z', message: { role: 'user', content: text } },
  ];

  const deliver = (s: ConvState, text: string) => applyEvent(s, { type: 'user', message: { role: 'user', content: text } }, NOW);

  it('缺项后迟到的成功、失败和停止通知覆盖所有同代副本，保留真实进度', () => {
    const copied = play([user('第二问'), progress('真实进度')], launchedAndDone());
    const missing = applyDelegates(copied, [], NOW);
    for (const status of ['done', 'error', 'stopped'] as const) {
      const real = deliver(missing, idNote(status, '真实超时'));
      for (const t of real.turns) {
        expect(t.subagents[0]?.status).toBe(status === 'error' ? 'error' : 'done');
        expect(t.subagents[0]?.turn.reason).toBe(status === 'error' ? '真实超时' : undefined);
      }
      expect(runOf(real).turn.answer).toBe('真实进度');
      expect(applyDelegates(real, [], NOW)).toBe(real);
    }
  });

  it('SDK 未传调用号：按受理回执区分并行任务，恢复快照并接收终态', () => {
    const lost = applyDelegates(launchedAndDone(), [], NOW);
    const current = job({ toolUseId: '' });
    const other = job({ toolUseId: '', taskId: 'task_2', conversationId: 'dlg_2', state: 'error' });
    const active = applyDelegates(lost, [other, current], NOW);
    expect(runOf(active)).toMatchObject({ status: 'running', toolUseId: D, taskId: 'task_1' });
    expect(runOf(applyDelegates(active, [{ ...current, state: 'done' }, other], NOW)).status).toBe('done');
    const text = note().replace(`tool_use_id: ${D}`, 'tool_use_id: ');
    expect(runOf(deliver(active, text)).status).toBe('done');
    expect(runOf(fromHistory(histEntries(text)))).toMatchObject({ status: 'done', toolUseId: D });
    expect(applyDelegates(lost, [{ ...current, conversationId: 'dlg_other' }], NOW)).toBe(lost);
    expect(applyDelegates(lost, [current, current], NOW)).toBe(lost);
    const pending = play([user('等待受理'), call()]);
    expect(runOf(applyDelegates(pending, [current], NOW)).taskId).toBeUndefined();
  });

  it('缺任务号的快照不能凭调用号结算当前任务', () => {
    const s = launchedAndDone();
    expect(applyDelegates(s, [job({ taskId: undefined, state: 'done', tail: '误投' })], NOW)).toBe(s);
  });

  it('调用号复用时旧通知不能绑定待受理请求，同批快照按任务号而不是顺序分配', () => {
    const first = launchedAndDone();
    const pending = play([user('新请求'), call()]);
    const both = { ...pending, turns: [...first.turns, ...pending.turns] };
    const stale = deliver(both, note());
    expect(runOf(stale, 0).status).toBe('done');
    expect(runOf(stale).taskId).toBeUndefined();
    const old = job({ state: 'done', tail: '旧结果' });
    const fresh = job({ taskId: 'task_2', conversationId: 'dlg_2', state: 'done', tail: '新结果' });
    for (const rows of [[old, fresh], [fresh, old]]) {
      const updated = applyDelegates(both, rows, NOW);
      expect(runOf(updated, 0)).toMatchObject({ taskId: 'task_1', turn: { answer: '旧结果' } });
      expect(runOf(updated)).toMatchObject({ taskId: 'task_2', conversationId: 'dlg_2', turn: { answer: '新结果' } });
    }
    expect(applyDelegates(first, [job({ conversationId: 'dlg_other', state: 'done' })], NOW)).toBe(first);
  });

  it('跨轮新任务只接受本代快照和通知，与之前的真实失败互不覆盖', () => {
    const previous = deliver(launchedAndDone(), idNote('error', '旧工作失败'));
    const next = play([user('继续'), call('A2', 'AgentAppend', { session_id: 'dlg_1', message: '新任务' }),
      result(JSON.stringify({ session_id: 'dlg_1', task_id: 'task_2', status: 'accepted' }), 'A2')], previous);
    expect(runOf(next)).toMatchObject({ status: 'running', taskId: 'task_2' });
    const stale = deliver(next, note());
    expect(runOf(stale).status).toBe('running');
    const current = applyDelegates(next, [job({ taskId: 'task_2', state: 'done', tail: '新结果' })], NOW);
    expect(runOf(current)).toMatchObject({ status: 'done', turn: { answer: '新结果' } });
    expect(runOf(current, 0)).toMatchObject({ status: 'error', taskId: 'task_1', turn: { reason: '旧工作失败' } });
    expect(runOf(deliver(next, note().replace('task_1', 'task_2'))).status).toBe('done');
  });

  it('历史：通知不开新轮，按 toolUseId 落定对应子代理，不填入结果正文', () => {
    const h = fromHistory(histEntries(note()));
    expect(h.turns).toHaveLength(1);
    const run = runOf(h);
    expect(run).toMatchObject({ status: 'done' });
    expect(run.turn.answer).toBe('');
  });

  it('只带 result_id 的通知：落定状态，流式收到的回答保留；出错写原因', () => {
    const live = (text: string) =>
      runOf(applyEvent(play([progress('流式回答')], launchedAndDone()), { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: text } }, NOW));
    const ok = live(idNote('done', '不会出现在通知里'));
    expect(ok.status).toBe('done');
    expect(ok.turn.answer).toBe('流式回答');
    const err = live(idNote('error', '卡住了'));
    expect(err).toMatchObject({ status: 'error' });
    expect(err.turn.reason).toBe('卡住了');
    expect(runOf(fromHistory(histEntries(idNote('done')))).status).toBe('done');
    expect(runOf(fromHistory(histEntries(idNote('stopped')))).turn.answer).toBe('（已停止）');
    expect(runOf(fromHistory(histEntries(idNote('error', '卡住了')))).turn.reason).toBe('卡住了');
  });

  it('历史：没有通知时后台委派保持运行（主轮 done 也不收尾）', () => {
    const h = fromHistory(histEntries('随便说一句').slice(0, 4));
    expect(h.turns[0]!.status).toBe('done');
    expect(runOf(h)).toMatchObject({ status: 'running', background: true });
  });

  it('历史：error / stopped', () => {
    const e = fromHistory(histEntries(idNote('error', 'agy 退出码 1')));
    expect(runOf(e)).toMatchObject({ status: 'error' });
    const st = fromHistory(histEntries(idNote('stopped')));
    expect(runOf(st).status).toBe('done');
    expect(runOf(st).turn.answer).toBe('（已停止）');
    const empty = fromHistory(histEntries(idNote('done')));
    expect(runOf(empty).status).toBe('done');
  });

  it('历史：通知夹在后续轮之间也只落定运行，不产生用户轮', () => {
    const h = fromHistory([
      ...histEntries('占位').slice(0, 4),
      { type: 'user', timestamp: '2026-11-16T10:04:00.000Z', message: { role: 'user', content: '第二问' } },
      { type: 'user', timestamp: '2026-11-16T10:05:00.000Z', message: { role: 'user', content: [{ type: 'text', text: note() }] } },
    ]);
    expect(h.turns.map((t) => t.userText)).toEqual(['后台做一下', '第二问']);
    expect(runOf(h, 0).status).toBe('done');
  });

  it('分页：委派调用在更早一页、通知在后面的页（中途 compact / 续问），翻页拼接后落定，不再一直运行', () => {
    const olderPage = histEntries('占位').slice(0, 4);
    const newerPage = [
      { type: 'user', timestamp: '2026-11-16T10:04:00.000Z', message: { role: 'user', content: '第二问' } },
      { type: 'user', timestamp: '2026-11-16T10:05:00.000Z', message: { role: 'user', content: [{ type: 'text', text: idNote('done') }] } },
    ];
    const notes: DelegateNoteAt[] = [];
    const first = fromHistory(newerPage, { turnOffset: 1, notesOut: notes });
    expect(notes.map((x) => x.n.toolUseId)).toEqual([D]);
    // 不带通知（旧行为）：更早一页的委派停在运行中
    expect(runOf(prependHistory(first, olderPage, 0), 0).status).toBe('running');
    const olderNotes: DelegateNoteAt[] = [];
    const merged = prependHistory(first, olderPage, 0, notes, olderNotes);
    expect(merged.turns.map((t) => t.userText)).toEqual(['后台做一下', '第二问']);
    const run = runOf(merged, 0);
    expect(run.status).toBe('done');
    expect(run.turn.status).toBe('done');
    expect(run.turn.endedAt).toBe(Date.parse('2026-11-16T10:05:00.000Z'));
    expect(olderNotes).toEqual([]);
  });

  it('历史：执行中送达的通知存成 queued_command 附件，同样落定、不开轮', () => {
    for (const prompt of [note(), [{ type: 'text', text: note() }]]) {
      const h = fromHistory([
        ...histEntries('占位').slice(0, 3),
        { type: 'attachment', timestamp: '2026-11-16T10:00:02.500Z', attachment: { type: 'queued_command', commandMode: 'prompt', prompt } },
        ...histEntries('占位').slice(3, 4),
      ]);
      expect(h.turns).toHaveLength(1);
      expect(runOf(h)).toMatchObject({ status: 'done' });
      expect(runOf(h).turn.answer).toBe('');
    }
  });

  it('实时：通知 user 事件落定运行，不开轮', () => {
    const s = applyEvent(launchedAndDone(), { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: note() } }, NOW);
    expect(s.turns).toHaveLength(1);
    expect(runOf(s)).toMatchObject({ status: 'done' });
    expect(runOf(s).turn.answer).toBe('');
  });
});

describe('后台委派：用过程记录补全', () => {
  const rec = () => subagentTurnFromHistory(
    [
      { type: 'assistant', timestamp: '2026-11-16T10:00:01.000Z', message: { id: 'a', role: 'assistant', content: [{ type: 'text', text: '先看看' }] } },
      { type: 'assistant', timestamp: '2026-11-16T10:00:02.000Z', message: { id: 'b', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'run', input: {} }] } },
      { type: 'user', timestamp: '2026-11-16T10:00:03.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
      { type: 'assistant', timestamp: '2026-11-16T10:00:04.000Z', message: { id: 'c', role: 'assistant', content: [{ type: 'text', text: '做完了' }] } },
    ],
    { title: 'x', toolUseId: D },
  );

  it('历史里没有步骤：补上步骤，页面上的结果更长就保留', () => {
    const base = runOf(launchedAndDone());
    const done = { ...base, status: 'done' as const, turn: { ...base.turn, status: 'done' as const, answer: '通知里的结果', steps: [] } };
    expect(recordFuller(done, rec())).toBe(true);
    const r = withRecord(done, rec());
    expect(r.turn.steps.map((s) => s.kind)).toEqual(['text', 'tool']);
    expect(r.turn.answer).toBe('通知里的结果');
    expect(r.turn.userText).toBe(done.turn.userText);
  });

  it('通知不带正文：最终结果取自记录；快照截过的尾部也换成完整的；停止保留前缀，出错保留原因', () => {
    const base = runOf(launchedAndDone());
    const at = (status: 'done' | 'error', answer: string) => ({ ...base, status, turn: { ...base.turn, status, answer, steps: [] } });
    const text = { ...rec(), steps: [], answer: '很长的完整回答' }; // 纯文字任务：没有步骤
    expect(withRecord(at('done', ''), text).turn.answer).toBe('很长的完整回答');
    expect(withRecord(at('done', '完整回答'), text).turn.answer).toBe('很长的完整回答');
    expect(withRecord(at('done', '（已停止）'), text).turn.answer).toBe('（已停止）很长的完整回答');
    expect(withRecord(at('error', '卡住了'), text).turn.answer).toBe('卡住了');
    const full = at('done', '很长的完整回答');
    expect(withRecord(full, text)).toBe(full);
  });

  it('运行中：记录更全时连正在写的文字一起用；实时的不比记录少就用实时的', () => {
    const base = runOf(launchedAndDone());
    const live = { ...base, status: 'running' as const, turn: { ...base.turn, status: 'running' as const, steps: [], answer: '半' } };
    expect(withRecord(live, rec()).turn.answer).toBe('做完了');
    const full = { ...live, turn: { ...live.turn, steps: rec().steps, answer: '做完了，再补一句' } };
    expect(withRecord(full, rec())).toBe(full);
  });
});

describe('delegate 配套工具是普通工具步骤', () => {
  it('AgentAppend / AgentCancel / AgentList 不进子代理，摘要带会话 id 短写与消息摘录', () => {
    const cid = 'a1b2c3d4-0000-4000-8000-000000000000';
    const s = play([
      user('x'),
      call('S1', 'mcp__cosyee__AgentAppend', { session_id: cid, message: '再加上单测', mode: 'steer' }),
      call('S2', 'mcp__cosyee__AgentCancel', { session_id: cid, task_id: 'task_123' }),
      call('S3', 'mcp__cosyee__AgentList', {}),
    ]);
    expect(s.turns[0]!.subagents).toHaveLength(0);
    const tools = s.turns[0]!.steps.filter((x) => x.kind === 'tool');
    expect(tools.map((t) => t.kind === 'tool' && t.summary)).toEqual([
      'AgentAppend: a1b2c3d4 · 再加上单测',
      'AgentCancel: a1b2c3d4 · task_123',
      'AgentList',
    ]);
    expect(toolSummary('mcp__cosyee__AgentResult', { result_id: `res_${'a1b2c3d4'.repeat(4)}` })).toBe('AgentResult: a1b2c3d4');
    expect(toolSummary('mcp__cosyee__AgentAppend', { message: '只有消息' })).toBe('AgentAppend: 只有消息');
  });
});

describe('委派子代理工具归一化', () => {
  it('实时事件：read_file 归一化为 Read，带 file_path 与格式化摘要', () => {
    const s = play(
      [
        {
          type: 'assistant',
          parent_tool_use_id: D,
          message: {
            id: 'agy-1',
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'agy_D_1', name: 'read_file', input: { Path: 'F:\\a.ts' } }],
          },
        },
      ],
      launchedAndDone(),
    );
    const step = runOf(s).turn.steps[0];
    expect(step).toMatchObject({
      kind: 'tool',
      name: 'Read',
      input: { file_path: 'F:\\a.ts' },
      summary: 'Read: F:\\a.ts',
    });
  });

  it('过程记录：subagentTurnFromHistory 里的 run_command 归一化为 Bash', () => {
    const t = subagentTurnFromHistory(
      [
        {
          type: 'assistant',
          timestamp: '2026-11-16T10:00:01.000Z',
          message: {
            id: 'a',
            role: 'assistant',
            content: [{ type: 'tool_use', id: 't1', name: 'run_command', input: { CommandLine: 'npm test', toolSummary: 'Run tests' } }],
          },
        },
      ],
      { title: 'x', toolUseId: D },
    );
    expect(t.steps[0]).toMatchObject({
      kind: 'tool',
      name: 'Bash',
      input: { command: 'npm test', description: 'Run tests' },
      summary: 'Bash: npm test',
    });
  });
});

describe('委派追加消息：多轮', () => {
  const T = (s: string) => `2026-11-16T10:00:${s}.000Z`;
  const ent = (type: 'user' | 'assistant', sec: string, text: string, extra: Record<string, unknown> = {}) => ({
    type,
    timestamp: T(sec),
    message: type === 'user' ? { role: 'user', content: [{ type: 'text', text }] } : { id: `m${sec}`, role: 'assistant', content: [{ type: 'text', text }] },
    ...extra,
  });
  const entries = [
    ent('user', '00', '把登录页拆组件'),
    ent('assistant', '01', '好的，开始'),
    ent('user', '02', '再加个测试', { steer: true }),
    ent('assistant', '03', '加好了'),
    ent('user', '04', '最后改下文案', { steer: false }),
    ent('assistant', '05', '改完了'),
  ];

  it('history：后续 user 文本开新轮，末轮是 turn，其余进 prevTurns；steer 沿用记录字段', () => {
    const h = subagentHistoryFromHistory(entries, { title: '重构登录页', toolUseId: D });
    expect(h.prevTurns?.map((t) => t.userText)).toEqual(['把登录页拆组件', '再加个测试']);
    expect(h.prevTurns?.map((t) => !!t.steer)).toEqual([false, true]);
    expect(h.prevTurns?.every((t) => t.status === 'done')).toBe(true);
    expect(h.turn.userText).toBe('最后改下文案');
    expect(h.turn.steer).toBeUndefined();
    expect(h.turn.answer).toBe('改完了');
    expect(h.turn.id).toBe(`sub-${D}-2`);
    expect(h.prevTurns![0]!.id).toBe(`sub-${D}`);
  });

  it('history：只有一轮时没有 prevTurns；running 时末轮保持未结束', () => {
    const one = subagentHistoryFromHistory(entries.slice(0, 2), { title: 't', toolUseId: D, running: true });
    expect(one.prevTurns).toBeUndefined();
    expect(one.turn.status).not.toBe('done');
    const multi = subagentHistoryFromHistory(entries, { title: 't', toolUseId: D, running: true });
    expect(multi.prevTurns?.every((t) => t.status === 'done')).toBe(true);
    expect(multi.turn.status).not.toBe('done');
  });

  const scoped = (text: string, steer: boolean) => ({
    type: 'user',
    parent_tool_use_id: D,
    steer,
    message: { role: 'user', content: [{ type: 'text', text }] },
  });

  it('live：委派的 scoped 纯文本 user 事件收尾当前轮并开新轮，后续事件落在新轮', () => {
    const s = play([user('x'), call(), bgResult(), progress('第一段'), scoped('插一句', true), progress('第二段', D, 'agy-2')]);
    const run = runOf(s);
    expect(run.prevTurns).toHaveLength(1);
    expect(run.prevTurns![0]!.status).toBe('done');
    expect(JSON.stringify(run.prevTurns![0]!)).toContain('第一段');
    expect(run.turn).toMatchObject({ userText: '插一句', steer: true });
    expect(JSON.stringify(run.turn)).toContain('第二段');
    expect(JSON.stringify(run.turn)).not.toContain('第一段');
    const s2 = play([scoped('排队的', false), progress('第三段', D, 'agy-3')], s);
    const r2 = runOf(s2);
    expect(r2.prevTurns).toHaveLength(2);
    expect(r2.turn.steer).toBeUndefined();
    expect(r2.turn.userText).toBe('排队的');
    expect(new Set([...r2.prevTurns!, r2.turn].map((t) => t.id)).size).toBe(3);
  });

  it('live：无对应委派的 scoped user 文本、空文本、tool_result 都不开新轮', () => {
    const orphan = play([user('x'), scoped('x', false)]);
    expect(orphan.turns[0]!.subagents).toEqual([]);
    const s = play([user('x'), call(), bgResult(), scoped('   ', true), { type: 'user', parent_tool_use_id: D, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'z', content: 'ok' }] } }]);
    expect(runOf(s).prevTurns).toBeUndefined();
  });

  const hist = () => subagentHistoryFromHistory(entries, { title: '重构登录页', toolUseId: D });
  const base = () => runOf(launchedAndWaiting());

  it('withRecord：记录轮数多于页面时以记录为准，首轮 userText 保留页面（tool_use 的 prompt）', () => {
    const h = hist();
    const live = base();
    expect(recordFuller(live, h.turn, h.prevTurns)).toBe(true);
    const r = withRecord(live, h.turn, { prevTurns: h.prevTurns });
    expect(r.prevTurns).toHaveLength(2);
    expect(r.prevTurns![0]!.userText).toBe(live.turn.userText);
    expect(r.prevTurns![1]!.userText).toBe('再加个测试');
    expect(r.turn.userText).toBe('最后改下文案');
    expect(r.turn.answer).toBe('改完了');
  });

  it('withRecord：页面已有更多轮（记录还没写到）保留页面；轮数相同时旧轮记录更全才换，末轮保留实时状态', () => {
    const h = hist();
    const live = { ...base(), prevTurns: [h.prevTurns![0]!, h.prevTurns![1]!], turn: { ...h.turn, status: 'running' as const, answer: '实时半' } };
    const short = subagentHistoryFromHistory(entries.slice(0, 2), { title: 't', toolUseId: D });
    expect(recordFuller(live, short.turn, short.prevTurns)).toBe(false);
    expect(withRecord(live, short.turn, { prevTurns: short.prevTurns })).toBe(live);
    // 轮数相同、记录不比页面少：原样返回，末轮仍是实时的
    const same = { ...live, status: 'running' as const };
    expect(withRecord(same, h.turn, { prevTurns: h.prevTurns })).toBe(same);
    // 旧轮页面上被截空，记录更全：只换步骤 / 回答，保留页面上的 userText / steer
    const thin = { ...same, prevTurns: [h.prevTurns![0]!, { ...h.prevTurns![1]!, steps: [], answer: '' }] };
    const r = withRecord(thin, h.turn, { prevTurns: h.prevTurns });
    expect(r.prevTurns![1]!.answer).toBe('加好了');
    expect(r.prevTurns![1]!.steer).toBe(true);
    expect(r.turn).toBe(thin.turn);
  });
});
