import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { cosyeeUsageEvent, type CachePoint, type Turn } from '@cosyee/shared';
import { applyEvent, applyEvents, applyReplay, applyStatus, delegateRouteFromHistory, fromHistory, initState, rewindTo, subagentEffortFromHistory, subagentHistoryFromHistory, subagentTurnFromHistory, toolSummary, withRecord, type ConvState } from './reducer';
import { isCosyeeTool, toolLabel } from './reducer/util';
import { MAX_CACHE_POINTS, cachePointOf, pushCachePoint } from './reducer/cacheHit';
import { cliCostOf } from './reducer/live';
import { prependHistory } from './reducer';
import { historyNotices } from './reducer/history';

const FIX = path.resolve(__dirname, '../../../shared/fixtures');

function lines(name: string): unknown[] {
  return readFileSync(path.join(FIX, name), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

const user = (text: string) => ({ type: 'cosyee_user', text, at: 1_000_000 });

/**
 * 回放 stdout fixture。fixture 里没有 cosyee_user（后端合成的），这里在开头和 userAt 指定的行号前补。
 * users[0] 在最前，users[i>0] 插在 userAt[i-1] 行之前。
 */
function play(name: string, users: string[], userAt: number[] = []): ConvState {
  let s = initState();
  const ev = lines(name);
  ev.forEach((e, i) => {
    const k = userAt.indexOf(i);
    if (i === 0) s = applyEvent(s, user(users[0]), 1_000_000);
    if (k >= 0) s = applyEvent(s, user(users[k + 1]), 1_000_000);
    s = applyEvent(s, e, 2_000_000);
  });
  return s;
}

describe('分段历史系统提示', () => {
  const gap = (seq: number) => ({ type: 'system', subtype: 'segment_unavailable', seq, reason: 'missing', content: '不可信内容' });
  const question = (uuid: string) => ({ type: 'user', uuid, message: { content: uuid } });
  it('不同根的消息均保留，连续占位不增加轮次或改写答复', () => {
    const state = fromHistory([question('a'), { type: 'assistant', uuid: 'reply', parentUuid: 'a',
      message: { content: [{ type: 'text', text: '答复' }] } }, gap(1), gap(1), gap(2), question('b')]);
    expect(state.turns.map(t => [t.id, t.userText, t.answer])).toEqual([['t0', 'a', '答复'], ['t1', 'b', '']]);
    expect(historyNotices(state.meta)).toEqual([
      { seq: 1, beforeTurn: 1, text: '第 2 段历史不可用' }, { seq: 2, beforeTurn: 1, text: '第 3 段历史不可用' },
    ]);
  });
  it('只有提示也能前插，重叠页按段去重，不污染实时簿记', () => {
    const only = fromHistory([gap(0), gap(-1), gap(1.5)]);
    expect(only.turns).toEqual([]);
    expect(historyNotices(only.meta)).toEqual([{ seq: 0, beforeTurn: 0, text: '第 1 段历史不可用' }]);
    const latest = fromHistory([question('b'), gap(3)], { turnOffset: 1 });
    const page = prependHistory(latest, [gap(2)], 1);
    const all = prependHistory(page, [question('a'), gap(2)], 0);
    expect(historyNotices(all.meta)?.map(n => [n.seq, n.beforeTurn])).toEqual([[2, 1], [3, 2]]);
    expect(historyNotices(latest.meta)).toHaveLength(1);
    expect(all.book).toBe(latest.book);
    expect(all.turns[1]).toBe(latest.turns[0]);
    expect(applyEvent(all, user('c'), 1_000_000).turns.at(-1)?.id).toBe('t2');
  });
});

describe('实时：basic-tool', () => {
  const s = play('basic-tool.jsonl', ['看一下']);
  const t = s.turns[0];
  it('一轮，结束为 done，有答复', () => {
    expect(s.turns).toHaveLength(1);
    expect(t.status).toBe('done');
    expect(t.answer.length).toBeGreaterThan(0);
    expect(t.endedAt).toBeDefined();
  });
  it('Bash 工具步骤带结果与摘要', () => {
    const bash = t.steps.find((x) => x.kind === 'tool' && x.name === 'Bash');
    expect(bash).toBeTruthy();
    if (bash?.kind === 'tool') {
      expect(bash.result).toBeDefined();
      expect(bash.result?.isError).toBe(false);
      expect(bash.summary.startsWith('Bash: ')).toBe(true);
      expect(bash.streaming).toBeFalsy();
    }
  });
  it('meta 来自 init', () => {
    expect(s.meta.sessionId).toBeTruthy();
    expect(s.meta.model).toBeTruthy();
    expect(Array.isArray(s.meta.tools)).toBe(true);
  });
  it('答复不重复（流式块与完整消息合并）', () => {
    const texts = [...t.steps.map((x) => (x.kind === 'text' ? x.text : '')), t.answer].filter(Boolean);
    expect(new Set(texts).size).toBe(texts.length);
  });
});

describe('实时：thinking', () => {
  const s = play('thinking.jsonl', ['想一想']);
  const t = s.turns[0];
  it('产生 ThinkingStep，tokens 来自 thinking_tokens，已不在流式中', () => {
    const th = t.steps.find((x) => x.kind === 'thinking');
    expect(th).toBeTruthy();
    if (th?.kind === 'thinking') {
      expect(typeof th.tokens).toBe('number');
      expect(th.streaming).toBeFalsy();
    }
    expect(t.status).toBe('done');
    expect(t.answer.length).toBeGreaterThan(0);
  });
});

describe('实时：subagents（后台，含自动续轮）', () => {
  const s = play('subagents.jsonl', ['并行跑两个子代理']);
  const t = s.turns[0];
  it('只有一轮，最终 done，续轮不新开轮', () => {
    expect(s.turns).toHaveLength(1);
    expect(t.status).toBe('done');
  });
  it('两个子代理都 done，各自有 turn', () => {
    expect(t.subagents).toHaveLength(2);
    for (const sub of t.subagents) {
      expect(sub.status).toBe('done');
      expect(sub.title).toBeTruthy();
      expect(sub.turn.id).toBe(`sub-${sub.toolUseId}`);
      expect(sub.turn.status).toBe('done');
      expect(sub.turn.subagents).toHaveLength(0);
    }
  });
  it('主代理的 Agent 调用不在 steps 里，最终答复含总结', () => {
    expect(t.steps.some((x) => x.kind === 'tool' && (x.name === 'Agent' || x.name === 'Task'))).toBe(false);
    expect(t.answer).toContain('两个子代理都已完成');
  });
  it('第一个 result 时（后台子代理未完）不结束轮', () => {
    const ev = lines('subagents.jsonl');
    let cur = applyEvent(initState(), user('x'), 1);
    for (const e of ev.slice(0, 67)) cur = applyEvent(cur, e, 2);
    expect(cur.turns[0].status).not.toBe('done');
    expect(cur.turns[0].subagents.some((x) => x.status === 'running')).toBe(true);
  });
});

describe('实时：subagents-fg（前台）', () => {
  const s = play('subagents-fg.jsonl', ['前台子代理']);
  const t = s.turns[0];
  it('一轮 done，一个 done 子代理，子代理内有 Bash 工具', () => {
    expect(s.turns).toHaveLength(1);
    expect(t.status).toBe('done');
    expect(t.subagents).toHaveLength(1);
    const sub = t.subagents[0];
    expect(sub.status).toBe('done');
    const bash = sub.turn.steps.find((x) => x.kind === 'tool' && x.name === 'Bash');
    expect(bash).toBeTruthy();
    if (bash?.kind === 'tool') expect(bash.result?.isError).toBe(false);
    expect(t.answer.length).toBeGreaterThan(0);
  });
});

describe('实时：interrupt', () => {
  const s = play('interrupt.jsonl', ['先做点什么', '继续'], [22]);
  it('第一轮 interrupted，原因「已中断」，工具结果为错误', () => {
    expect(s.turns).toHaveLength(2);
    const a = s.turns[0];
    expect(a.status).toBe('interrupted');
    expect(a.reason).toBe('已中断');
    const tool = a.steps.find((x) => x.kind === 'tool');
    expect(tool).toBeTruthy();
    if (tool?.kind === 'tool') expect(tool.result?.isError).toBe(true);
  });
  it('第二轮 done', () => {
    expect(s.turns[1].status).toBe('done');
    expect(s.turns[1].userText).toBe('继续');
  });
});

describe('实时：多轮 fixture', () => {
  it('setmodel：三轮都 done，init 更新 meta 不新开轮', () => {
    const s = play('setmodel.jsonl', ['a', 'b', 'c'], [13, 27]);
    expect(s.turns.map((t) => t.status)).toEqual(['done', 'done', 'done']);
    expect(s.turns.map((t) => t.userText)).toEqual(['a', 'b', 'c']);
    expect(s.turns.every((t) => t.answer.length > 0)).toBe(true);
  });
  it('resume / cwdenc：单轮 done；effort：两轮 done', () => {
    for (const f of ['resume.jsonl', 'cwdenc.jsonl']) {
      const s = play(f, ['hi']);
      expect(s.turns).toHaveLength(1);
      expect(s.turns[0].status).toBe('done');
    }
    const e = play('effort.jsonl', ['a', 'b'], [18]);
    expect(e.turns.map((t) => t.status)).toEqual(['done', 'done']);
  });
});

describe('实时：流式细节与健壮性', () => {
  const ss = (event: unknown) => ({ type: 'stream_event', event, session_id: 's', parent_tool_use_id: null });
  it('文字流式增长，开始后状态由 understanding 变 running', () => {
    let s = applyEvent(initState(), user('hi'), 1);
    expect(s.turns[0].status).toBe('understanding');
    expect(s.turns[0].statusText).toBe('正在理解问题');
    s = applyEvent(s, ss({ type: 'message_start', message: { id: 'm1' } }));
    s = applyEvent(s, ss({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
    s = applyEvent(s, ss({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '第一行\n第二' } }));
    expect(s.turns[0].status).toBe('running');
    expect(s.turns[0].answer).toBe('第一行\n第二');
    s = applyEvent(s, ss({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '行' } }));
    expect(s.turns[0].answer).toBe('第一行\n第二行');
  });
  it('Read 流式更新和历史回放保留范围和附加字段', () => {
    const input = { Path: 'a.ts', offset: 2, limit: 8, extra: true };
    const block = { type: 'tool_use', id: 'r', name: 'Read', input };
    const expected = { summary: 'Read: a.ts', input: { file_path: 'a.ts', offset: 2, limit: 8, extra: true } };
    let s = applyEvent(initState(), user('hi'));
    s = applyEvent(s, ss({ type: 'message_start', message: { id: 'm' } }));
    s = applyEvent(s, ss({ type: 'content_block_start', index: 0, content_block: { ...block, input: {} } }));
    expect(s.turns[0].steps[0]).toMatchObject({ summary: 'Read' });
    s = applyEvent(s, ss({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }));
    expect(s.turns[0].steps[0]).toMatchObject(expected);
    const events = [user('hi'), { type: 'assistant', message: { id: 'm', role: 'assistant', content: [
      block, { type: 'tool_use', id: 't', name: 'update_steps', input: { steps: [{ title: 'a', status: 'done' }, { title: 'b' }] } },
    ] } }];
    for (const state of [applyEvents(initState(), events), applyReplay(initState(), events)]) {
      expect(state.turns[0].steps[0]).toMatchObject(expected);
      expect(state.turns[0].steps[1]).toMatchObject({ summary: 'TodoWrite: 1/2' });
    }
  });

  it('TodoWrite 只统计有效状态，缺省摘要不变', () => {
    expect(toolSummary('TodoWrite', { todos: [null, {}, { status: 'pending' }] })).toBe('TodoWrite: 0/1');
    for (const input of [undefined, {}, { todos: [] }, { todos: [null, {}] }]) expect(toolSummary('TodoWrite', input)).toBe('TodoWrite');
  });

  it('工具在文字之后出现：文字并入 steps，answer 清空；输入 JSON 流式拼接', () => {
    let s = applyEvent(initState(), user('hi'), 1);
    s = applyEvent(s, ss({ type: 'message_start', message: { id: 'm1' } }));
    s = applyEvent(s, ss({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
    s = applyEvent(s, ss({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '我来看看' } }));
    s = applyEvent(s, ss({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu1', name: 'Bash', input: {} } }));
    expect(s.turns[0].answer).toBe('');
    expect(s.turns[0].steps[0]).toEqual({ kind: 'text', text: '我来看看' });
    s = applyEvent(s, ss({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"command":"npm ' } }));
    s = applyEvent(s, ss({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'test"}' } }));
    const tool = s.turns[0].steps[1];
    expect(tool.kind).toBe('tool');
    if (tool.kind === 'tool') {
      expect(tool.streaming).toBe(true);
      expect(tool.input).toEqual({ command: 'npm test' });
      expect(tool.summary).toBe('Bash: npm test');
    }
    s = applyEvent(s, ss({ type: 'content_block_stop', index: 1 }));
    const t2 = s.turns[0].steps[1];
    if (t2.kind === 'tool') expect(t2.streaming).toBeFalsy();
  });
  it('不可变：旧状态不被修改', () => {
    const s0 = applyEvent(initState(), user('hi'), 1);
    const snap = JSON.stringify(s0.turns);
    const s1 = applyEvent(s0, ss({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'x' } }));
    expect(JSON.stringify(s0.turns)).toBe(snap);
    expect(s1).not.toBe(s0);
  });
  it('result is_error → error，reason 取 result 文案', () => {
    let s = applyEvent(initState(), user('hi'), 1);
    s = applyEvent(s, { type: 'result', subtype: 'error_during_execution', is_error: true, result: '炸了' }, 5);
    expect(s.turns[0].status).toBe('error');
    expect(s.turns[0].reason).toBe('炸了');
    expect(s.turns[0].endedAt).toBe(5);
  });
  it('未知/畸形事件：不抛错，返回同一引用', () => {
    const s = applyEvent(initState(), user('hi'), 1);
    const bad = [null, undefined, 42, 'x', [], {}, { type: 'nope' }, { type: 'system', subtype: 'zzz' }, { type: 'stream_event' }, { type: 'stream_event', event: { type: 'ping' } }, { type: 'rate_limit_event' }, { type: 'control_response' }];
    for (const e of bad) expect(applyEvent(s, e)).toBe(s);
    const empty = initState();
    expect(applyEvent(empty, { type: 'assistant', message: { id: 'm', content: [{ type: 'text', text: 'x' }] } })).toBe(empty);
  });
  it('新一条 cosyee_user 时上一轮仍未结束 → 收尾为 done', () => {
    let s = applyEvent(initState(), user('a'), 1);
    s = applyEvent(s, user('b'), 9);
    expect(s.turns.map((t) => t.status)).toEqual(['done', 'understanding']);
    expect(s.turns.map((t) => t.id)).toEqual(['t0', 't1']);
  });
});

describe('applyStatus', () => {
  it('exited：当前轮未结束 → error 带 reason', () => {
    const s = applyEvent(initState(), user('hi'), 1);
    const x = applyStatus(s, 'exited', 'boom', 7);
    expect(x.turns[0].status).toBe('error');
    expect(x.turns[0].reason).toBe('boom');
    expect(x.turns[0].endedAt).toBe(7);
    expect(applyStatus(s, 'exited', undefined, 7).turns[0].reason).toBe('会话进程已退出');
  });
  it('idle：当前轮未结束 → done；已结束的轮不动', () => {
    const s = applyEvent(initState(), user('hi'), 1);
    const x = applyStatus(s, 'idle', undefined, 7);
    expect(x.turns[0].status).toBe('done');
    expect(applyStatus(x, 'exited', 'boom')).toBe(x);
    const e = initState();
    expect(applyStatus(e, 'idle')).toBe(e);
  });
  it('running 状态不改动', () => {
    const s = applyEvent(initState(), user('hi'), 1);
    expect(applyStatus(s, 'running')).toBe(s);
  });
});

describe('历史：transcript-sample', () => {
  const s = fromHistory(lines('transcript-sample.jsonl'));
  it('只有真实用户消息成轮；meta/本地命令不成轮', () => {
    expect(s.turns).toHaveLength(1);
    const t = s.turns[0];
    expect(t.userText).toBe('只回复 ok');
    expect(t.status).toBe('done');
    expect(t.id).toBe('t0');
    expect(s.meta.sessionId).toBeTruthy();
  });
  it('turn_duration 结束该轮', () => {
    expect(s.turns[0].endedAt).toBe(Date.parse('2026-11-16T13:08:06.000Z'));
    expect(s.turns[0].startedAt).toBe(Date.parse('2026-11-16T13:07:00.714Z'));
  });
  it('Agent 调用成为子代理（done）', () => {
    const t = s.turns[0];
    expect(t.subagents).toHaveLength(1);
    expect(t.subagents[0].toolUseId).toBe('toolu_01FIXTUREAGENT0001');
    expect(t.subagents[0].status).toBe('done');
    expect(t.subagents[0].title).toBe('示例子代理');
  });
  it('running=true：最后一轮保持未结束', () => {
    const head = lines('transcript-sample.jsonl').slice(0, 8);
    expect(fromHistory(head, { running: true }).turns[0].status).not.toBe('done');
    expect(fromHistory(head).turns[0].status).toBe('done');
  });
});

describe('历史：手造条目', () => {
  it('斜杠命令还原、中断、meta.cwd', () => {
    const entries = [
      { type: 'user', timestamp: '2026-11-16T10:00:00.000Z', sessionId: 'S', cwd: 'C:\\p', message: { role: 'user', content: '<command-name>/compact</command-name>\n<command-args>保留要点</command-args>' } },
      { type: 'user', timestamp: '2026-11-16T10:00:01.000Z', message: { role: 'user', content: '跑一下' } },
      { type: 'assistant', timestamp: '2026-11-16T10:00:02.000Z', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'sleep 99' } }] } },
      { type: 'user', timestamp: '2026-11-16T10:00:03.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'rejected', is_error: true }] } },
      { type: 'user', timestamp: '2026-11-16T10:00:04.000Z', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } },
    ];
    const r = fromHistory(entries);
    expect(r.turns.map((t) => t.userText)).toEqual(['/compact 保留要点', '跑一下']);
    expect(r.turns[1].status).toBe('interrupted');
    expect(r.turns[1].reason).toBe('已中断');
    const tool = r.turns[1].steps[0];
    expect(tool.kind).toBe('tool');
    if (tool.kind === 'tool') {
      expect(tool.result?.isError).toBe(true);
      expect(tool.summary).toBe('Bash: sleep 99');
    }
    expect(r.meta.cwd).toBe('C:\\p');
    expect(r.meta.sessionId).toBe('S');
  });
  it('附件还原', () => {
    const entries = [{ type: 'user', timestamp: '2026-11-16T10:00:00.000Z', message: { role: 'user', content: '看 @"C:\\x\\a.png" 吧' } }];
    const t = fromHistory(entries).turns[0];
    expect(t.attachments).toHaveLength(1);
    expect(t.attachments[0].path).toBe('C:\\x\\a.png');
    expect(t.userText).not.toContain('@"');
  });
  it('空输入与畸形条目不抛错', () => {
    expect(fromHistory([]).turns).toEqual([]);
    expect(fromHistory([null, 1, 'x', {}, { type: 'user' }, { type: 'assistant' }]).turns).toEqual([]);
  });
  it('API 错误条目（isApiErrorMessage）将当前轮标记为 error 并保留原因，不混入答复；后续用户消息正常开新轮并 done', () => {
    const errText = "You've hit your 5-hour limit · resets 9pm";
    const errEntry = {
      type: 'assistant',
      isApiErrorMessage: true,
      timestamp: '2026-11-16T10:00:05.000Z',
      message: { id: 'm_err', role: 'assistant', content: [{ type: 'text', text: errText }] },
    };
    const failed = fromHistory([
      { type: 'user', timestamp: '2026-11-16T10:00:00.000Z', sessionId: 'S', message: { role: 'user', content: '帮我改代码' } },
      errEntry,
    ]);
    expect(failed.turns).toHaveLength(1);
    expect(failed.turns[0].status).toBe('error');
    expect(failed.turns[0].reason).toBe(errText);
    expect(failed.turns[0].endedAt).toBe(Date.parse('2026-11-16T10:00:05.000Z'));
    expect(failed.turns[0].answer).toBe('');
    expect(failed.turns[0].steps).toEqual([]);

    // 其后再有一条普通 user 消息 + assistant 回复：开新一轮且新一轮正常 done
    const recovered = fromHistory([
      { type: 'user', timestamp: '2026-11-16T10:00:00.000Z', sessionId: 'S', message: { role: 'user', content: '帮我改代码' } },
      errEntry,
      { type: 'user', timestamp: '2026-11-16T15:00:00.000Z', message: { role: 'user', content: '【自动重试】请继续' } },
      { type: 'assistant', timestamp: '2026-11-16T15:00:02.000Z', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: '已继续完成' }] } },
    ]);
    expect(recovered.turns).toHaveLength(2);
    expect(recovered.turns[0].status).toBe('error');
    expect(recovered.turns[0].reason).toBe(errText);
    expect(recovered.turns[1].userText).toBe('【自动重试】请继续');
    expect(recovered.turns[1].status).toBe('done');
    expect(recovered.turns[1].answer).toBe('已继续完成');
  });
});

describe('子代理历史', () => {
  const meta = JSON.parse(readFileSync(path.join(FIX, 'subagent-transcript.meta.json'), 'utf8')) as { description: string; toolUseId: string };
  const t: Turn = subagentTurnFromHistory(lines('subagent-transcript.jsonl'), { title: meta.description, toolUseId: meta.toolUseId });
  it('userText 为首条 prompt，id 以 sub- 开头', () => {
    expect(t.id).toBe(`sub-${meta.toolUseId}`);
    expect(t.userText).toContain('echo AAA');
    expect(t.status).toBe('done');
    expect(t.subagents).toEqual([]);
  });
  it('含 Bash 工具（结果 AAA）与最终答复', () => {
    const bash = t.steps.find((x) => x.kind === 'tool' && x.name === 'Bash');
    expect(bash).toBeTruthy();
    if (bash?.kind === 'tool') expect(JSON.stringify(bash.result?.content)).toContain('AAA');
    expect(t.answer).toContain('echo AAA');
  });
  it('没有 prompt 时用标题', () => {
    const only = lines('subagent-transcript.jsonl').filter((e) => (e as { type?: string }).type === 'assistant');
    expect(subagentTurnFromHistory(only, { title: '标题', toolUseId: 'x' }).userText).toBe('标题');
  });
});

describe('applyReplay', () => {
  const ev = lines('basic-tool.jsonl');
  const hist = (running: boolean) => fromHistory([
    { type: 'user', timestamp: '2026-11-16T10:00:00.000Z', sessionId: 'S', message: { role: 'user', content: '先前的问题' } },
    { type: 'assistant', timestamp: '2026-11-16T10:00:01.000Z', message: { id: 'm0', role: 'assistant', content: [{ type: 'text', text: '先前的答复' }] } },
    { type: 'user', timestamp: '2026-11-16T10:01:00.000Z', message: { role: 'user', content: '看一下' } },
    { type: 'assistant', timestamp: '2026-11-16T10:01:01.000Z', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: '半截' }] } },
  ], { running });
  const replay = [user('看一下'), ...ev];

  it('丢掉历史最后一轮，用 replay 重建；重复调用结果相同', () => {
    const h = hist(true);
    expect(h.turns).toHaveLength(2);
    const a = applyReplay(h, replay);
    expect(a.turns).toHaveLength(2);
    expect(a.turns[0].userText).toBe('先前的问题');
    expect(a.turns[1].userText).toBe('看一下');
    expect(a.turns[1].status).toBe('done');
    const c = applyReplay(a, replay);
    expect(c.turns).toHaveLength(2);
    expect(c.turns[1].status).toBe('done');
    expect(c.turns[1].answer).toBe(a.turns[1].answer);
  });
  it('replay 的用户消息与历史最后一轮不同 → 不丢轮', () => {
    const a = applyReplay(hist(true), [user('新问题'), ...ev]);
    expect(a.turns.map((t) => t.userText)).toEqual(['先前的问题', '看一下', '新问题']);
  });
  it('只有空闲时的零散事件（system/status）→ 不丢轮（只有一轮的会话不会变空）', () => {
    const one = fromHistory([
      { type: 'user', timestamp: '2026-11-16T10:00:00.000Z', sessionId: 'S', message: { role: 'user', content: '唯一的问题' } },
      { type: 'assistant', timestamp: '2026-11-16T10:00:01.000Z', message: { id: 'm0', role: 'assistant', content: [{ type: 'text', text: '答复' }] } },
    ]);
    const a = applyReplay(one, [{ type: 'system', subtype: 'status', status: null, permissionMode: 'plan' }]);
    expect(a.turns.map((t) => t.userText)).toEqual(['唯一的问题']);
  });
  it('空 replay 返回原状态；replay 后可继续实时事件', () => {
    const h = hist(true);
    expect(applyReplay(h, [])).toBe(h);
    const partial = applyReplay(h, replay.slice(0, 6));
    const more = applyEvent(partial, replay[6]);
    expect(more.turns).toHaveLength(2);
  });
});

describe('toolSummary', () => {
  it('常见工具', () => {
    expect(toolSummary('Bash', { command: 'npm test' })).toBe('Bash: npm test');
    expect(toolSummary('PowerShell', { command: 'ls' })).toBe('PowerShell: ls');
    expect(toolSummary('Read', { file_path: 'src/a.ts' })).toBe('Read: src/a.ts');
    expect(toolSummary('Edit', { file_path: 'src/b.ts', old_string: 'x' })).toBe('Edit: src/b.ts');
    expect(toolSummary('Grep', { pattern: 'foo' })).toBe('Grep: foo');
    expect(toolSummary('Agent', { description: '查一下', prompt: '...' })).toBe('Agent: 查一下');
    expect(toolSummary('WebFetch', { url: 'http://x' })).toBe('WebFetch: http://x');
    expect(toolSummary('SendMessage', { to: 'worker', summary: '修测试', message: '去把测试修好' })).toBe('SendMessage: worker · 修测试');
    expect(toolSummary('SendMessage', { to: 'worker', message: '继续' })).toBe('SendMessage: worker · 继续');
    expect(toolSummary('SendMessage', { to: 'main', message: '' })).toBe('SendMessage: main');
    expect(toolSummary('TaskStop', { task_id: 'a1b2' })).toBe('TaskStop: a1b2');
    expect(toolSummary('TaskOutput', { task_id: 'a1b2', block: true })).toBe('TaskOutput: a1b2');
    expect(toolSummary('mcp__cosyee__delegate', { description: '重构登录页', prompt: '把 …' })).toBe('delegate: 重构登录页');
    expect(toolSummary('mcp__cosyee__delegate_status', {})).toBe('delegate_status');
    expect(toolSummary('mcp__cosyee__record_decision', { text: '只用 npm' })).toBe('record_decision: 只用 npm');
    expect(toolSummary('mcp__cosyee__record_decision', { text: '第一条\n第二条' })).toBe('record_decision: 第一条 …');
    expect(toolSummary('mcp__cosyee__record_decision', { all: '- 整理第一条\n- 整理第二条' })).toBe('record_decision: - 整理第一条 …');
    expect(toolSummary('mcp__cosyee__record_decision', { all: '' })).toBe('record_decision');
    expect(toolSummary('SendToProject',{ project_name: 'Cosyee', attach_git_remote: true })).toBe('SendToProject: Cosyee');
  });
  it('isCosyeeTool / toolLabel 去掉 mcp__cosyee__ 前缀，外部 MCP 与内置工具原样', () => {
    expect(isCosyeeTool('mcp__cosyee__delegate')).toBe(true);
    expect(isCosyeeTool('mcp__github__search')).toBe(false);
    expect(toolLabel('mcp__cosyee__delegate')).toBe('delegate');
    expect(toolLabel('mcp__cosyee__delegate_send')).toBe('delegate_send');
    expect(toolLabel('mcp__github__search')).toBe('mcp__github__search');
    expect(toolLabel('Bash')).toBe('Bash');
  });
  it('多行取首行；过长截断；无参数只有名字；未知工具兜底', () => {
    expect(toolSummary('Bash', { command: 'echo a\necho b' })).toBe('Bash: echo a …');
    expect(toolSummary('Bash', { command: 'x'.repeat(300) }).length).toBeLessThanOrEqual(110);
    expect(toolSummary('Foo', {})).toBe('Foo');
    expect(toolSummary('Foo', null)).toBe('Foo');
    expect(toolSummary('Foo', { query: 'hi' })).toContain('hi');
  });
  it('命令以独立 @\' 或 @" 开头时跳过定界符取首个正文非空行，且不改原命令', () => {
    const raw1 = "@'\n\n  Get-ChildItem F:\\Cosyee\n  Write-Host done\n'@";
    expect(toolSummary('PowerShell', { command: raw1 })).toBe('PowerShell: Get-ChildItem F:\\Cosyee …');
    expect(toolSummary('Cmd', { command: '@"\r\n\r\n  dir /b\r\n"@' })).toBe('Cmd: dir /b …');
    expect(toolSummary('Bash', { command: "@'\necho single" })).toBe('Bash: echo single');
    // 非独立开头或空 here-string 不误跳过
    expect(toolSummary('PowerShell', { command: "@'inline\nsecond" })).toBe("PowerShell: @'inline …");
    expect(toolSummary('PowerShell', { command: "$x = @'\nbody\n'@" })).toBe("PowerShell: $x = @' …");
    expect(toolSummary('PowerShell', { command: "@'\n'@" })).toBe("PowerShell: @' …");
  });
  it('delegate_result 带正整数 offset 时按 0 基字符位置追加续读说明', () => {
    const rid = `res_${'a1b2c3d4'.repeat(4)}`;
    expect(toolSummary('mcp__cosyee__delegate_result', { result_id: rid })).toBe('delegate_result: a1b2c3d4');
    expect(toolSummary('mcp__cosyee__delegate_result', { result_id: rid, offset: 0 })).toBe('delegate_result: a1b2c3d4');
    expect(toolSummary('mcp__cosyee__delegate_result', { result_id: rid, offset: 1 })).toBe('delegate_result: a1b2c3d4 · 从第 2 个字符续读');
    expect(toolSummary('mcp__cosyee__delegate_result', { result_id: rid, offset: 20000 })).toBe('delegate_result: a1b2c3d4 · 从第 20001 个字符续读');
    expect(toolSummary('mcp__cosyee__delegate_result', { result_id: rid, offset: -5 })).toBe('delegate_result: a1b2c3d4');
  });
});

describe('并行 WebSearch 补齐与 delegate_result 独立调用（实时 + 历史回放）', () => {
  it('实时与历史回放均按 ID 原地更新 WebSearch→WebFetch，保持其它工具运行且不重复行', () => {
    const rawCmd = "@'\nGet-Process\n'@";
    const liveEvents = [
      user('查一下'),
      { type: 'stream_event', api_message_id: 'm1', event: { type: 'message_start', message: { id: 'm1' } } },
      { type: 'stream_event', api_message_id: 'm1', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'ws-1', name: 'WebSearch', input: {}, rawTool: 'web_search' } } },
      { type: 'stream_event', api_message_id: 'm1', event: { type: 'content_block_stop', index: 0 } },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'ws-1', name: 'WebSearch', input: {}, rawTool: 'web_search' }] } },
      { type: 'stream_event', api_message_id: 'm1', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'ws-2', name: 'WebSearch', input: {}, rawTool: 'web_search' } } },
      // ws-1 补传参数并结束，此时 ws-2 仍在运行
      { type: 'assistant', message: { id: 'm-patch-1', content: [{ type: 'tool_use', id: 'ws-1', name: 'WebFetch', input: { url: 'https://example.com' }, rawTool: 'web_search' }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ws-1', content: '', is_error: false }] } },
    ];
    let s = applyEvents(initState(), liveEvents, 1000);
    let tools = s.turns[0].steps.filter((st) => st.kind === 'tool');
    expect(tools).toHaveLength(2);
    expect(tools[0]).toMatchObject({ id: 'ws-1', name: 'WebFetch', input: { url: 'https://example.com' }, summary: 'WebFetch: https://example.com', rawTool: 'web_search', result: { content: '', isError: false } });
    expect(tools[1]).toMatchObject({ id: 'ws-2', name: 'WebSearch', streaming: true });
    expect(tools[1].result).toBeUndefined();

    // ws-2 完成 + PowerShell 保留原文 + 两次 delegate_result 保持独立不合并
    const tailEvents = [
      { type: 'stream_event', api_message_id: 'm1', event: { type: 'content_block_stop', index: 1 } },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'ws-2', name: 'WebSearch', input: { query: 'hello' }, rawTool: 'web_search' }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ws-2', content: '', is_error: false }] } },
      { type: 'assistant', message: { id: 'm2', content: [{ type: 'tool_use', id: 'ps-1', name: 'PowerShell', input: { command: rawCmd }, rawTool: 'exec_command' }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ps-1', content: 'ok', is_error: false }] } },
      { type: 'assistant', message: { id: 'm3', content: [{ type: 'tool_use', id: 'dr-1', name: 'mcp__cosyee__delegate_result', input: { result_id: 'res_a1b2c3d49999', offset: 0 } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'dr-1', content: 'part1', is_error: false }] } },
      { type: 'assistant', message: { id: 'm4', content: [{ type: 'tool_use', id: 'dr-2', name: 'mcp__cosyee__delegate_result', input: { result_id: 'res_a1b2c3d49999', offset: 20000 } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'dr-2', content: 'part2', is_error: false }] } },
      { type: 'result', subtype: 'success', is_error: false },
    ];
    s = applyEvents(s, tailEvents, 2000);
    tools = s.turns[0].steps.filter((st) => st.kind === 'tool');
    expect(tools).toHaveLength(5);
    expect(tools[1]).toMatchObject({ id: 'ws-2', name: 'WebSearch', input: { query: 'hello' }, summary: 'WebSearch: hello', result: { content: '', isError: false } });
    expect(tools[2]).toMatchObject({ id: 'ps-1', name: 'PowerShell', input: { command: rawCmd }, summary: 'PowerShell: Get-Process …', rawTool: 'exec_command' });
    expect(tools[3]).toMatchObject({ id: 'dr-1', summary: 'delegate_result: a1b2c3d4' });
    expect(tools[4]).toMatchObject({ id: 'dr-2', summary: 'delegate_result: a1b2c3d4 · 从第 20001 个字符续读' });

    // 转录回放（仅 user/assistant 条目）结果一致，无重复行
    const historyEntries = [
      { type: 'user', message: { role: 'user', content: '查一下' } },
      ...[...liveEvents, ...tailEvents].filter((e) => e.type === 'assistant' || e.type === 'user'),
    ];
    const replayed = fromHistory(historyEntries);
    const rTools = replayed.turns[0].steps.filter((st) => st.kind === 'tool');
    expect(rTools).toHaveLength(5);
    expect(rTools[0]).toMatchObject({ id: 'ws-1', name: 'WebFetch', input: { url: 'https://example.com' }, summary: 'WebFetch: https://example.com', rawTool: 'web_search' });
    expect(rTools[1]).toMatchObject({ id: 'ws-2', name: 'WebSearch', input: { query: 'hello' }, summary: 'WebSearch: hello', rawTool: 'web_search' });
    expect(rTools[2]).toMatchObject({ id: 'ps-1', name: 'PowerShell', input: { command: rawCmd }, summary: 'PowerShell: Get-Process …', rawTool: 'exec_command' });
    expect(rTools[3]).toMatchObject({ id: 'dr-1', summary: 'delegate_result: a1b2c3d4' });
    expect(rTools[4]).toMatchObject({ id: 'dr-2', summary: 'delegate_result: a1b2c3d4 · 从第 20001 个字符续读' });
  });
});

describe('实时：消息 id / steering / 中断', () => {
  const res = (extra: Record<string, unknown> = {}) => ({ type: 'result', subtype: 'success', is_error: false, ...extra });
  it('cosyee_user 带 id：新轮记 userId；mode=next 记 steer', () => {
    let s = applyEvent(initState(), { type: 'cosyee_user', text: '开始', id: 'u1', mode: 'start', at: 1 });
    s = applyEvent(s, { type: 'cosyee_user', text: '插话', id: 'u2', mode: 'next', at: 2 });
    s = applyEvent(s, { type: 'cosyee_user', text: '稍后', id: 'u3', mode: 'later', at: 3 });
    expect(s.turns.map((t) => [t.userId, t.steer ?? false, t.userText])).toEqual([
      ['u1', false, '开始'],
      ['u2', true, '插话'],
      ['u3', false, '稍后'],
    ]);
    // 上一轮仍在执行时被新轮收尾为 done
    expect(s.turns[0].status).toBe('done');
    expect(s.turns[1].status).toBe('done');
    expect(s.turns[2].status).toBe('understanding');
  });
  it('同 id 的 cosyee_user 不重复建轮', () => {
    let s = applyEvent(initState(), { type: 'cosyee_user', text: '插话', id: 'u1', mode: 'next', at: 1 });
    s = applyEvent(s, { type: 'cosyee_user', text: '插话', id: 'u1', mode: 'next', at: 2 });
    expect(s.turns).toHaveLength(1);
  });
  it('不带 id 的旧事件仍然每次开新轮、没有 userId', () => {
    let s = applyEvent(initState(), user('a'));
    s = applyEvent(s, user('a'));
    expect(s.turns).toHaveLength(2);
    expect(s.turns[0].userId).toBeUndefined();
    expect(s.turns[0].steer).toBeUndefined();
  });
  it('terminal_reason=aborted_tools / aborted_streaming 记为 interrupted 而不是 error', () => {
    for (const terminal of ['aborted_tools', 'aborted_streaming']) {
      let s = applyEvent(initState(), { type: 'cosyee_user', text: 'x', id: 'u1', mode: 'start', at: 1 });
      s = applyEvent(s, res({ is_error: true, subtype: 'error_during_execution', terminal_reason: terminal }), 5);
      expect(s.turns[0].status).toBe('interrupted');
    }
  });
});

describe('实时：result 已到、只剩后台任务', () => {
  const text = (t: string, id = 'm1') => ({ type: 'assistant', message: { id, role: 'assistant', content: [{ type: 'text', text: t }] } });
  const bashTool = (id: string, command: string, description: string, msgId = 'mt1') => ({
    type: 'assistant',
    message: { id: msgId, role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command, description } }] },
  });
  const bgTasks = (tasks: { task_id: string; task_type?: string; description?: string }[]) => ({
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks,
  });
  const res = { type: 'result', subtype: 'success', is_error: false };

  it('等结果（awaited）后台任务还在：轮保持 running 并记 waitingTasks；续轮完成后只交付一次', () => {
    let s = applyEvent(initState(), user('盯发版'), 1);
    s = applyEvent(s, bashTool('tu1', 'gh run watch 46124140079 --exit-status', '盯发版 CI'), 2);
    s = applyEvent(s, { type: 'system', subtype: 'task_started', task_id: 'gh1', tool_use_id: 'tu1', task_type: 'local_bash', description: '盯发版 CI' }, 3);
    s = applyEvent(s, text('已启动监听，完成后汇报', 'm1'), 4);
    s = applyEvent(s, res, 5);
    expect(s.turns[0].status).toBe('running');
    expect(s.turns[0].waitingTasks).toEqual([{ id: 'gh1', kind: 'awaited', description: '盯发版 CI' }]);
    expect(s.turns[0].persistentTasks).toBeUndefined();

    // 任务结束、CLI 自动续轮并最终汇报
    s = applyEvent(s, { type: 'system', subtype: 'task_notification', task_id: 'gh1', status: 'completed' }, 6);
    s = applyEvent(s, { type: 'system', subtype: 'init' }, 7);
    s = applyEvent(s, text('CI 全部通过', 'm2'), 8);
    expect(s.turns[0].status).toBe('running');
    expect(s.turns[0].waitingTasks).toBeUndefined();
    s = applyEvent(s, res, 9);
    expect(s.turns[0].status).toBe('done');
    expect(s.turns[0].waitingTasks).toBeUndefined();
    expect(s.turns[0].answer).toBe('CI 全部通过');
  });

  it('等结果（awaited）任务在未续轮时直接结束：收尾为 done', () => {
    let s = applyEvent(initState(), user('跑子代理'), 1);
    s = applyEvent(s, bgTasks([{ task_id: 'ag1', task_type: 'local_agent', description: '检查代码' }]), 2);
    s = applyEvent(s, text('稍候', 'm1'), 3);
    s = applyEvent(s, res, 4);
    expect(s.turns[0].status).toBe('running');
    expect(s.turns[0].waitingTasks).toEqual([{ id: 'ag1', kind: 'awaited', description: '检查代码' }]);
    s = applyEvent(s, bgTasks([]), 5);
    expect(s.turns[0].status).toBe('done');
    expect(s.turns[0].waitingTasks).toBeUndefined();
  });

  it('只剩常驻任务（如 npm run dev）：result 后直接 done，带 persistentTasks 提示；任务结束后提示消失', () => {
    let s = applyEvent(initState(), user('起开发服务器'), 1);
    s = applyEvent(s, bashTool('tu_dev', 'npm run dev', 'npm run dev'), 2);
    s = applyEvent(s, { type: 'system', subtype: 'task_started', task_id: 'dev1', tool_use_id: 'tu_dev', task_type: 'local_bash', description: 'npm run dev' }, 3);
    s = applyEvent(s, text('开发服务器已启动', 'm1'), 4);
    s = applyEvent(s, res, 5);
    expect(s.turns[0].status).toBe('done');
    expect(s.turns[0].waitingTasks).toBeUndefined();
    expect(s.turns[0].persistentTasks).toEqual([{ id: 'dev1', kind: 'persistent', description: 'npm run dev' }]);

    // 新开一轮时旧轮清除提示，常驻任务继承到新一轮
    s = applyEvent(s, user('看下端口'), 6);
    expect(s.turns[0].persistentTasks).toBeUndefined();
    s = applyEvent(s, text('在 5173 端口', 'm2'), 7);
    s = applyEvent(s, res, 8);
    expect(s.turns[1].status).toBe('done');
    expect(s.turns[1].persistentTasks).toEqual([{ id: 'dev1', kind: 'persistent', description: 'npm run dev' }]);

    // 常驻任务退出后提示消失；若 CLI 随之自动续轮，照常 reopen
    s = applyEvent(s, { type: 'system', subtype: 'task_notification', task_id: 'dev1', status: 'failed' }, 9);
    expect(s.turns[1].status).toBe('done');
    expect(s.turns[1].persistentTasks).toBeUndefined();
    s = applyEvent(s, text('开发服务器异常退出了', 'm3'), 10);
    expect(s.turns[1].status).toBe('running');
    s = applyEvent(s, res, 11);
    expect(s.turns[1].status).toBe('done');
  });

  it('没有后台任务：直接 done，不设标记', () => {
    let s = applyEvent(initState(), user('x'), 1);
    s = applyEvent(s, text('好了'), 2);
    s = applyEvent(s, res, 3);
    expect(s.turns[0].status).toBe('done');
    expect(s.turns[0].waitingTasks).toBeUndefined();
    expect(s.turns[0].persistentTasks).toBeUndefined();
  });
});

describe('applyReplay：带 id 的去重', () => {
  const ev = [
    { type: 'cosyee_user', text: '第一条', id: 'u1', mode: 'start', at: 1 },
    { type: 'cosyee_user', text: '插话', id: 'u2', mode: 'next', at: 2 },
  ];
  it('历史已含相同 userId 的轮：从那一轮起丢掉再重放，不重复', () => {
    const hist = fromHistory(lines('queue-a.transcript.jsonl'));
    const sid = hist.turns[1].userId!;
    const base = hist.turns.length;
    const s = applyReplay(hist, [{ type: 'cosyee_user', text: '另外请在最后说一句 STEER-OK', id: sid, mode: 'next', at: 9 }]);
    expect(s.turns).toHaveLength(base); // 丢掉 steer 轮及之后，再重放一轮
    expect(s.turns.filter((t) => t.userId === sid)).toHaveLength(1);
  });
  it('历史里没有该 id（还没落盘）：保留历史，重放追加', () => {
    let s = applyEvent(initState(), { type: 'cosyee_user', text: '旧', id: 'old', mode: 'start', at: 0 });
    s = applyReplay(s, ev);
    expect(s.turns.map((t) => t.userId)).toEqual(['old', 'u1', 'u2']);
  });
  it('重复调用结果相同', () => {
    const once = applyReplay(initState(), ev);
    const twice = applyReplay(once, ev);
    expect(twice.turns.map((t) => [t.userId, t.steer])).toEqual(once.turns.map((t) => [t.userId, t.steer]));
  });
});

describe('rewindTo', () => {
  it('删除目标轮及其后所有轮（含 steer）；找不到原样返回', () => {
    let s = initState();
    for (const [id, mode] of [['u1', 'start'], ['u2', 'next'], ['u3', 'later']] as const) {
      s = applyEvent(s, { type: 'cosyee_user', text: id, id, mode, at: 1 });
    }
    expect(rewindTo(s, 'u2').turns.map((t) => t.userId)).toEqual(['u1']);
    expect(rewindTo(s, 'u1').turns).toHaveLength(0);
    expect(rewindTo(s, 'nope')).toBe(s);
  });
});

describe('历史：queue-* 场景（steering / 分支过滤）', () => {
  const texts = (s: ConvState) => s.turns.map((t) => t.userText);
  it('queue-a：steering 单独成一轮，steer=true，userId=source_uuid，其后的输出归它', () => {
    const s = fromHistory(lines('queue-a.transcript.jsonl'));
    expect(s.turns).toHaveLength(2);
    expect(s.turns[0].userText).toContain('sleep 4');
    expect(s.turns[0].steer).toBeUndefined();
    expect(s.turns[0].userId?.startsWith('71e2f7')).toBe(true);
    expect(s.turns[1].userText).toBe('另外请在最后说一句 STEER-OK');
    expect(s.turns[1].steer).toBe(true);
    expect(s.turns[1].userId?.startsWith('83a245')).toBe(true);
    expect(s.turns[1].answer).toContain('3 次');
    expect(s.turns[0].status).toBe('done');
    expect(s.turns[1].status).toBe('done');
  });
  it('queue-b：follow-up 是普通用户轮，userId=entry.uuid', () => {
    const s = fromHistory(lines('queue-b.transcript.jsonl'));
    expect(texts(s)).toEqual([expect.stringContaining('sleep 4'), '请只回复 FOLLOW-OK，不要用工具。']);
    expect(s.turns.every((t) => !t.steer && t.userId)).toBe(true);
  });
  it('queue-f：rewind 废弃的两条分支（记住数字 2 / sleep 4）不出现', () => {
    const s = fromHistory(lines('queue-f.transcript.jsonl'));
    expect(texts(s)).toEqual(['记住数字 1，回复 OK', '我让你记住过哪些数字？只回答数字。', '我让你记住过哪些数字？以及我刚才让你做过什么事？一句话。']);
    expect(s.turns[2].answer).toContain('数字是 1');
  });
  it('queue-h：整支被 rewind 的旧根不出现，只剩新的一轮', () => {
    const s = fromHistory(lines('queue-h.transcript.jsonl'));
    expect(texts(s)).toEqual(['只回复 IDLE-NEXT-OK，不要用工具。']);
    expect(s.turns[0].answer).toBe('IDLE-NEXT-OK');
  });
  it('queue-d：被取消的消息只有 queue-operation，不出现在历史里', () => {
    const s = fromHistory(lines('queue-d.transcript.jsonl'));
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0].userText).toContain('sleep 4');
  });
  it('链断（父节点不在文件里）时不过滤', () => {
    const entries = lines('queue-f.transcript.jsonl') as Record<string, unknown>[];
    // 把最后一个带 uuid 的节点的 parentUuid 指向不存在的 uuid
    const lastIdx = entries.map((e) => typeof e.uuid === 'string').lastIndexOf(true);
    const broken = entries.map((e, i) => (i === lastIdx ? { ...e, parentUuid: 'missing-uuid' } : e));
    const s = fromHistory(broken);
    expect(s.turns.length).toBeGreaterThan(2); // 退化为不过滤：废弃分支也在
  });
  it('compact 边界：parentUuid 为空但 logicalParentUuid 接回压缩前，压缩前的轮保留', () => {
    const t = '2026-01-01T00:00:00Z';
    const u = (id: string, parent: string | null, text: string) => ({ type: 'user', uuid: id, parentUuid: parent, timestamp: t, message: { role: 'user', content: text } });
    const a = (id: string, parent: string, text: string) => ({ type: 'assistant', uuid: id, parentUuid: parent, timestamp: t, message: { id: 'm' + id, role: 'assistant', content: [{ type: 'text', text }] } });
    const entries = [
      u('1', null, '压缩前的问题'),
      a('2', '1', '答'),
      { type: 'system', subtype: 'compact_boundary', uuid: '3', parentUuid: null, logicalParentUuid: '2', timestamp: t },
      u('4', '3', '压缩后的问题'),
      a('5', '4', '答2'),
    ];
    expect(fromHistory(entries).turns.map((x) => x.userText)).toEqual(['压缩前的问题', '压缩后的问题']);
  });
  it('并行工具的兄弟 tool_result（不在最终链上）不被误删', () => {
    const t = '2026-01-01T00:00:00Z';
    const entries = [
      { type: 'user', uuid: 'u', parentUuid: null, timestamp: t, message: { role: 'user', content: '并行' } },
      { type: 'assistant', uuid: 'a1', parentUuid: 'u', timestamp: t, message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'a' } }] } },
      { type: 'assistant', uuid: 'a2', parentUuid: 'a1', timestamp: t, message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'b' } }] } },
      { type: 'user', uuid: 'r1', parentUuid: 'a1', timestamp: t, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ra' }] } },
      { type: 'user', uuid: 'r2', parentUuid: 'a2', timestamp: t, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'rb' }] } },
      { type: 'assistant', uuid: 'a3', parentUuid: 'r2', timestamp: t, message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: '好' }] } },
    ];
    const s = fromHistory(entries);
    const tools = s.turns[0].steps.filter((x) => x.kind === 'tool');
    expect(tools).toHaveLength(2);
    expect(tools.every((x) => x.kind === 'tool' && x.result)).toBe(true);
  });
});

describe('缓存命中率走势', () => {
  const t = '2026-01-01T00:00:00Z';
  const usage = (input: number, create: number, read: number) => ({ input_tokens: input, cache_creation_input_tokens: create, cache_read_input_tokens: read, output_tokens: 5 });
  const asst = (id: string, u: unknown, extra: Record<string, unknown> = {}) => ({
    type: 'assistant', timestamp: t, ...extra,
    message: { id, role: 'assistant', content: [{ type: 'text', text: 'x' }], ...(u === undefined ? {} : { usage: u }) },
  });
  const hist = (...a: unknown[]) => [{ type: 'user', timestamp: t, message: { role: 'user', content: '问' } }, ...a];

  it('历史：命中率 = read / (input + create + read)，同一 message.id 分多行只算一次', () => {
    const s = fromHistory(hist(asst('m1', usage(10, 90, 900)), asst('m1', usage(10, 90, 900)), asst('m2', usage(0, 0, 100))));
    expect(s.meta.cache?.map((p) => [p.id, Math.round(p.rate)])).toEqual([['m1', 90], ['m2', 100]]);
    expect(s.meta.cache?.[0]).toMatchObject({ input: 10, create: 90, read: 900, turn: 0 });
  });
  it('历史：分母为 0、没有 usage、子代理（sidechain）都不记', () => {
    const s = fromHistory(hist(asst('m1', usage(0, 0, 0)), asst('m2', undefined), asst('m3', usage(1, 1, 1), { isSidechain: true }), asst('m4', usage(50, 0, 50))));
    expect(s.meta.cache?.map((p) => p.id)).toEqual(['m4']);
  });
  it('实时：主线程累计，子代理（parent_tool_use_id 为字符串）不记，同 id 去重', () => {
    let s = applyEvent(initState(), user('问'), 1_000_000);
    s = applyEvent(s, asst('m1', usage(10, 0, 90), { parent_tool_use_id: null }), 2_000_000);
    s = applyEvent(s, asst('m1', usage(10, 0, 90), { parent_tool_use_id: null }), 2_000_000);
    s = applyEvent(s, asst('sub', usage(10, 0, 90), { parent_tool_use_id: 'toolu_x' }), 2_000_000);
    s = applyEvent(s, asst('m2', usage(40, 60, 0), { parent_tool_use_id: null }), 2_000_000);
    expect(s.meta.cache?.map((p) => [p.id, Math.round(p.rate)])).toEqual([['m1', 90], ['m2', 0]]);
  });
  it('replay 与历史重叠不重复；rewind 丢掉被回退的轮的点', () => {
    const base = fromHistory([
      { type: 'user', timestamp: t, message: { role: 'user', content: '一' } }, asst('m1', usage(0, 0, 10)),
      { type: 'user', timestamp: t, message: { role: 'user', content: '二' } }, asst('m2', usage(0, 10, 0)),
    ]);
    expect(base.meta.cache?.map((p) => [p.id, p.turn])).toEqual([['m1', 0], ['m2', 1]]);
    const replayed = applyReplay(base, [{ type: 'cosyee_user', text: '二', at: 1 }, asst('m2', usage(0, 10, 0), { parent_tool_use_id: null })]);
    expect(replayed.meta.cache?.map((p) => p.id)).toEqual(['m1', 'm2']);
    const again = applyReplay(replayed, [{ type: 'cosyee_user', text: '二', at: 1 }, asst('m2', usage(0, 10, 0), { parent_tool_use_id: null })]);
    expect(again.meta.cache?.map((p) => p.id)).toEqual(['m1', 'm2']);
    let live = applyEvent(initState(), { type: 'cosyee_user', id: 'ua', text: '一', at: 1 }, 1);
    live = applyEvent(live, asst('m1', usage(0, 0, 10), { parent_tool_use_id: null }), 2);
    live = applyEvent(live, { type: 'cosyee_user', id: 'ub', text: '二', at: 3 }, 3);
    live = applyEvent(live, asst('m2', usage(0, 10, 0), { parent_tool_use_id: null }), 4);
    expect(live.meta.cache?.map((p) => p.id)).toEqual(['m1', 'm2']);
    expect(rewindTo(live, 'ub').meta.cache?.map((p) => p.id)).toEqual(['m1']);
  });
  it('点数有上限', () => {
    const n = MAX_CACHE_POINTS + 50;
    const many = Array.from({ length: n }, (_, i) => asst(`m${i}`, usage(1, 0, 1)));
    const s = fromHistory(hist(...many));
    expect(s.meta.cache).toHaveLength(MAX_CACHE_POINTS);
    expect(s.meta.cache![MAX_CACHE_POINTS - 1]!.id).toBe(`m${n - 1}`);
  });
  it('记下每次请求调用的工具 id；同一条消息分多行时合并', () => {
    const tu = (id: string, mid: string) => ({
      type: 'assistant', timestamp: t,
      message: { id: mid, role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: 'a' } }], usage: usage(1, 0, 9) },
    });
    const s = fromHistory(hist(asst('m1', usage(1, 0, 9)), tu('t1', 'm1'), tu('t2', 'm1'), asst('m2', usage(1, 0, 9))));
    expect(s.meta.cache?.map((p) => [p.id, p.tools])).toEqual([['m1', ['t1', 't2']], ['m2', undefined]]);
  });
  it('算花费用的字段：输出、模型、1 小时缓存写入、fast、美国境内', () => {
    const p = cachePointOf(
      {
        id: 'm1', model: 'claude-opus-5-5',
        usage: { input_tokens: 1, cache_creation_input_tokens: 100, cache_read_input_tokens: 9, output_tokens: 42, cache_creation: { ephemeral_1h_input_tokens: 300 }, speed: 'fast', inference_geo: 'us' },
      },
      3,
    );
    expect(p).toMatchObject({ id: 'm1', turn: 3, output: 42, model: 'claude-opus-5-5', create1h: 100, fast: true, usGeo: true });
    const q = cachePointOf({ id: 'm2', model: '<synthetic>', usage: { input_tokens: 1, inference_geo: 'global' } }, 0)!;
    expect(q.model).toBeUndefined();
    expect(q.create1h).toBeUndefined();
    expect(q.fast).toBeUndefined();
    expect(q.usGeo).toBeUndefined();
  });
  it('实时：中转在 assistant 里把缓存字段填 0，message_delta 补上真实值', () => {
    const delta = (u: unknown, extra: Record<string, unknown> = {}) => ({
      type: 'stream_event', parent_tool_use_id: null, ...extra,
      event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: u },
    });
    let s = applyEvent(initState(), user('问'), 1_000_000);
    s = applyEvent(s, asst('m1', usage(16000, 0, 0), { parent_tool_use_id: null }), 2_000_000);
    expect(s.meta.cache?.[0]?.rate).toBe(0);
    s = applyEvent(s, delta({ input_tokens: 16000, cache_creation_input_tokens: 500, cache_read_input_tokens: 23500, output_tokens: 120 }, { api_message_id: 'm1' }), 2_000_000);
    expect(s.meta.cache).toHaveLength(1);
    expect(s.meta.cache?.[0]).toMatchObject({ id: 'm1', input: 16000, create: 500, read: 23500, output: 120, turn: 0 });
    expect(Math.round(s.meta.cache![0]!.rate)).toBe(59);
    // delta 里为 0 的字段沿用原值；没有 api_message_id 时用 message_start 记下的 id
    s = applyEvent(s, { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'm2' } } }, 3_000_000);
    s = applyEvent(s, asst('m2', usage(10, 20, 70), { parent_tool_use_id: null }), 3_000_000);
    s = applyEvent(s, delta({ input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 9 }), 3_000_000);
    expect(s.meta.cache?.[1]).toMatchObject({ id: 'm2', input: 10, create: 20, read: 70, output: 9 });
    // 子代理的 delta 不记；重复的 delta 不产生新状态
    const before = s;
    s = applyEvent(s, delta(usage(1, 1, 1), { parent_tool_use_id: 'toolu_x', api_message_id: 'm2' }), 4_000_000);
    expect(s.meta).toBe(before.meta);
    s = applyEvent(s, delta({ output_tokens: 9 }, { api_message_id: 'm2' }), 4_000_000);
    expect(s.meta).toBe(before.meta);
  });
  it('同一条消息分段到达：输出 token 取较大值，模型保留', () => {
    const list: CachePoint[] = [];
    pushCachePoint(list, cachePointOf({ id: 'm1', model: 'claude-sonnet-4-5', usage: { input_tokens: 1, output_tokens: 50 } }, 0)!);
    expect(pushCachePoint(list, cachePointOf({ id: 'm1', usage: { input_tokens: 1, output_tokens: 3 } }, 0)!)).toBe(false);
    pushCachePoint(list, cachePointOf({ id: 'm1', usage: { input_tokens: 1, output_tokens: 80 } }, 0)!);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ output: 80, model: 'claude-sonnet-4-5' });
  });
  it('实时：子代理 assistant 与 message_delta 写入 run.cache，且不混入主线程 meta.cache', () => {
    let s = applyEvent(initState(), user('派子代理'), 100);
    s = applyEvent(
      s,
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          id: 'main1',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu_sub1', name: 'Agent', input: { description: '探索', prompt: '找文件' } }],
          usage: usage(100, 0, 900),
        },
      },
      200,
    );
    s = applyEvent(s, asst('sub_m1', usage(500, 0, 0), { parent_tool_use_id: 'tu_sub1' }), 300);
    s = applyEvent(
      s,
      {
        type: 'stream_event',
        parent_tool_use_id: 'tu_sub1',
        api_message_id: 'sub_m1',
        event: { type: 'message_delta', usage: { input_tokens: 500, cache_creation_input_tokens: 200, cache_read_input_tokens: 1300, output_tokens: 60 } },
      },
      350,
    );
    // 主线程只含 main1，不混入 sub_m1
    expect(s.meta.cache?.map((p) => p.id)).toEqual(['main1']);
    const run = s.turns[0]!.subagents[0]!;
    expect(run.cache).toHaveLength(1);
    expect(run.cache![0]).toMatchObject({ id: 'sub_m1', turn: 0, input: 500, create: 200, read: 1300, output: 60 });
    expect(Math.round(run.cache![0]!.rate)).toBe(65);
  });
  it('实时：cosyee_usage 写入对应子代理 run.cache 与 contextWindow，同 id 覆盖更新', () => {
    let s = applyEvent(initState(), user('委派'), 100);
    s = applyEvent(
      s,
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          id: 'main1',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu_del1', name: 'mcp__cosyee__delegate', input: { description: '委派任务', prompt: '执行' } }],
          usage: usage(10, 0, 90),
        },
      },
      200,
    );
    const p1: CachePoint = { id: 'req1', turn: 0, input: 1000, create: 0, read: 0, rate: 0, output: 20, model: 'gemini-4-neon', estimated: true };
    const p1Updated: CachePoint = { ...p1, input: 800, read: 200, rate: 20, output: 90 };
    s = applyEvent(s, cosyeeUsageEvent('tu_del1', p1, 1_000_000), 300);
    s = applyEvent(s, cosyeeUsageEvent('tu_del1', p1Updated, 1_000_000), 350);
    expect(s.meta.cache?.map((p) => p.id)).toEqual(['main1']);
    const run = s.turns[0]!.subagents[0]!;
    expect(run.contextWindow).toBe(1_000_000);
    expect(run.cache).toHaveLength(1);
    expect(run.cache![0]).toMatchObject({ id: 'req1', input: 800, read: 200, output: 90, estimated: true });
    // 不产生多余步骤
    expect(run.turn.steps).toHaveLength(0);
  });
  it('历史：subagentHistoryFromHistory 收集 assistant 跨行合并点与 cosyee_usage，withRecord 合并去重', () => {
    const entries = [
      { type: 'user', timestamp: t, message: { role: 'user', content: '查代码' } },
      {
        type: 'assistant',
        timestamp: t,
        message: { id: 'sm1', model: 'claude-sonnet-4-5', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.ts' } }], usage: usage(100, 400, 500) },
      },
      {
        type: 'assistant',
        timestamp: t,
        message: { id: 'sm1', model: 'claude-sonnet-4-5', role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'Grep', input: { pattern: 'foo' } }], usage: { ...usage(100, 400, 500), output_tokens: 80 } },
      },
      cosyeeUsageEvent('tu_x', { id: 'cu1', turn: 0, input: 200, create: 0, read: 800, rate: 80, output: 40 }, 400_000),
    ];
    const hist = subagentHistoryFromHistory(entries, { title: '探索', toolUseId: 'tu_x' });
    expect(hist.contextWindow).toBe(400_000);
    expect(hist.cache?.map((p) => [p.id, p.turn, p.tools, p.output])).toEqual([
      ['sm1', 0, ['t1', 't2'], 80],
      ['cu1', 0, undefined, 40],
    ]);

    const liveRun = {
      toolUseId: 'tu_x',
      title: '探索',
      delegate: true as const,
      status: 'done' as const,
      cache: [{ id: 'cu1', turn: 0, input: 200, create: 0, read: 800, rate: 80, output: 120 }],
      turn: { id: 'sub-tu_x', userText: '查代码', attachments: [], status: 'done' as const, statusText: '', steps: [], answer: '', subagents: [], startedAt: 1 },
    };
    const merged = withRecord(liveRun, hist.turn, { cache: hist.cache, contextWindow: hist.contextWindow });
    expect(merged.contextWindow).toBe(400_000);
    expect(merged.cache?.map((p) => [p.id, p.output])).toEqual([
      ['sm1', 80],
      ['cu1', 120],
    ]);
  });
});

describe('cliCostOf（result.modelUsage）', () => {
  it('取出每个模型的用量与 costUSD；没有 5 分钟明细时 = 写入合计 − 1 小时', () => {
    expect(
      cliCostOf({
        'claude-opus-5-5': { inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 30, cacheCreationInputTokens: 40, cacheCreationEphemeral1hInputTokens: 15, costUSD: 0.5 },
        'claude-haiku-4-5': { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 9, cacheCreationEphemeral5mInputTokens: 4, costUSD: 0.01 },
        bad: { inputTokens: 1 },
      }),
    ).toEqual([
      { model: 'claude-opus-5-5', input: 10, output: 20, read: 30, create5m: 25, create1h: 15, costUSD: 0.5 },
      { model: 'claude-haiku-4-5', input: 1, output: 2, read: 0, create5m: 4, create1h: 0, costUSD: 0.01 },
    ]);
  });
  it('不是对象或没有可用条目返回 null', () => {
    expect(cliCostOf(undefined)).toBeNull();
    expect(cliCostOf({})).toBeNull();
    expect(cliCostOf({ x: { costUSD: '1' } })).toBeNull();
  });
  it('result 事件把它记进 meta.cliCost，并保留 contextWindow', () => {
    let s = applyEvent(initState(), user('问'), 1);
    s = applyEvent(s, { type: 'result', subtype: 'success', modelUsage: { 'claude-sonnet-4-5': { inputTokens: 1, outputTokens: 1, costUSD: 0.002, contextWindow: 200_000 } } }, 2);
    expect(s.meta.cliCost?.[0]).toMatchObject({ model: 'claude-sonnet-4-5', costUSD: 0.002, contextWindow: 200_000 });
  });
});

describe('applyEvents（批量共享草稿）', () => {
  const FIXTURES = ['basic-tool.jsonl', 'thinking.jsonl', 'interrupt.jsonl', 'subagents.jsonl', 'subagents-fg.jsonl', 'skill.jsonl', 'resume.jsonl', 'queue-a.jsonl', 'queue-e.jsonl', 'queue-h.jsonl'];
  for (const name of FIXTURES) {
    it(`${name}：结果与逐个 applyEvent 相同，且不改动输入状态`, () => {
      // 以一个已有的轮为起点，验证起点状态在批量期间不被原地修改
      const start = applyEvent(applyEvent(initState(), user('上一轮'), 1_000_000), { type: 'result', subtype: 'success' }, 1_500_000);
      const before = JSON.stringify(start);
      const events = [user('问题'), ...lines(name)];
      let seq = start;
      for (const e of events) seq = applyEvent(seq, e, 2_000_000);
      const batched = applyEvents(start, events, 2_000_000);
      expect(batched).toEqual(seq);
      expect(JSON.stringify(start)).toBe(before);
      // 批量结束后恢复不可变更新：再来一个事件不影响批量结果
      const snap = JSON.stringify(batched);
      applyEvent(batched, { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x' } } }, 3_000_000);
      expect(JSON.stringify(batched)).toBe(snap);
    });
  }
});

describe('delegate 委派按子代理展示', () => {
  const D = 'toolu_D';
  const input = { description: '查一下依赖', prompt: '列出 package.json 的依赖' };
  const callMsg = { type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: D, name: 'mcp__cosyee__delegate', input }] } };
  const sub = (event: unknown) => ({ type: 'stream_event', parent_tool_use_id: D, api_message_id: `agy-${D}-1`, event });
  const result = (text: string, isError = false) => ({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: D, content: [{ type: 'text', text }], is_error: isError }] } });

  it('实时：建子代理（标题 / prompt / 类型），合成事件进子代理，tool_result 结束', () => {
    let s = applyEvents(initState(), [user('让委派看看'), callMsg], 2_000_000);
    const run0 = s.turns[0].subagents[0]!;
    expect(run0).toMatchObject({ toolUseId: D, title: '查一下依赖', delegate: true, status: 'running' });
    expect(run0.subagentType).toBeUndefined();
    expect(run0.turn.userText).toBe('列出 package.json 的依赖');
    expect(s.turns[0].steps.some((x) => x.kind === 'tool' && x.id === D)).toBe(false);
    s = applyEvents(s, [
      sub({ type: 'message_start', message: { id: `agy-${D}-1`, model: 'gemini-3-pro' } }),
      sub({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      sub({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '有 3 个依赖' } }),
      sub({ type: 'content_block_stop', index: 0 }),
      { type: 'assistant', parent_tool_use_id: D, message: { id: `agy-${D}-2`, role: 'assistant', model: 'gemini-3-pro', content: [{ type: 'tool_use', id: `agy_${D}_2`, name: 'view_file', input: { path: 'package.json' } }] } },
      { type: 'user', parent_tool_use_id: D, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `agy_${D}_2`, content: '{}', is_error: false }] } },
    ], 2_000_000);
    const run1 = s.turns[0].subagents[0]!;
    expect(run1.model).toBe('gemini-3-pro');
    const tool = run1.turn.steps.find((x) => x.kind === 'tool');
    expect(tool).toMatchObject({ name: 'Read', input: { file_path: 'package.json' }, result: { content: '{}', isError: false } });
    expect(run1.turn.steps.some((x) => x.kind === 'text' && x.text === '有 3 个依赖')).toBe(true);
    s = applyEvent(s, result('有 3 个依赖\n\n[conversation_id: conv-1234-abcd]'), 2_000_000);
    const run2 = s.turns[0].subagents[0]!;
    expect(run2.status).toBe('done');
    expect(run2.taskId).toBeUndefined();
    // 已有过程：不拿结果覆盖
    expect(run2.turn.answer).not.toContain('conversation_id');
  });

  it('cosyee_agent_params：记下实际模型 / 强度；找不到的调用忽略', () => {
    const ev = { type: 'system', subtype: 'cosyee_agent_params', tool_use_id: D, model: 'gemini-4-neon', effort: 'high' };
    const s = applyEvents(initState(), [user('x'), callMsg, { ...ev, tool_use_id: 'other', model: 'no' }, ev], 2_000_000);
    expect(s.turns[0].subagents[0]).toMatchObject({ model: 'gemini-4-neon', effort: 'high' });
    expect(subagentEffortFromHistory([{ type: 'user' }, { type: 'assistant', effort: 'low', message: {} }])).toBe('low');
    expect(subagentEffortFromHistory([])).toBeUndefined();
  });

  it('cosyee_delegate_route：记下实际后端 / 账号 / 模型，后来的覆盖前面的；过程记录取最后一条', () => {
    const ev = { type: 'system', subtype: 'cosyee_delegate_route', tool_use_id: D, backend: 'codebuddy', account_id: 'cb-1', model: 'deepseek' };
    const s = applyEvents(initState(), [user('x'), callMsg, { ...ev, tool_use_id: 'other' }, ev, { ...ev, account_id: 'cb-2', effort: 'high' }, { ...ev, backend: 'nope' }], 2_000_000);
    expect(s.turns[0].subagents[0]!.route).toEqual({ backend: 'codebuddy', accountId: 'cb-2', model: 'deepseek', effort: 'high' });
    expect(delegateRouteFromHistory([{ type: 'assistant' }, { ...ev, tool_use_id: undefined }, { ...ev, account_id: 'cb-3' }])).toEqual({ backend: 'codebuddy', accountId: 'cb-3', model: 'deepseek' });
    expect(delegateRouteFromHistory([{ type: 'assistant' }])).toBeUndefined();
  });

  it('没收到过程（历史 / 未登录报错）：结果当回答，去掉 conversation_id 页脚', () => {
    const h = fromHistory([
      { type: 'user', timestamp: '2026-11-16T10:00:00.000Z', sessionId: 'S', message: { role: 'user', content: '让 agy 看看' } },
      { ...callMsg, timestamp: '2026-11-16T10:00:01.000Z' },
      { ...result('有 3 个依赖\n\n[conversation_id: conv-1234-abcd]'), timestamp: '2026-11-16T10:00:09.000Z' },
    ]);
    const run = h.turns[0].subagents[0]!;
    expect(run).toMatchObject({ title: '查一下依赖', delegate: true, status: 'done' });
    expect(run.subagentType).toBeUndefined();
    expect(run.turn.answer).toBe('有 3 个依赖');
    let s = applyEvents(initState(), [user('x'), callMsg, result('委派后端未登录：请先在终端运行 agy 完成登录', true)], 2_000_000);
    const bad = s.turns[0].subagents[0]!;
    expect(bad.status).toBe('error');
    expect(bad.turn.answer).toContain('未登录');
  });

  it('delegate 的 agent 字段决定 subagentType，缺省为空；流式输入也更新', () => {
    const withAgent = {
      type: 'assistant',
      parent_tool_use_id: null,
      message: { id: 'm2', role: 'assistant', content: [{ type: 'tool_use', id: 'D_exp', name: 'mcp__cosyee__delegate', input: { description: '搜代码', prompt: '找入口', agent: 'Explore' } }] },
    };
    const s1 = applyEvents(initState(), [user('x'), withAgent], 2_000_000);
    expect(s1.turns[0].subagents[0]).toMatchObject({ toolUseId: 'D_exp', delegate: true, subagentType: 'Explore' });

    // 缺省 agent → 不再默认 general-purpose
    const s2 = applyEvents(initState(), [user('x'), callMsg], 2_000_000);
    expect(s2.turns[0].subagents[0]).toMatchObject({ toolUseId: D, delegate: true });
    expect(s2.turns[0].subagents[0]!.subagentType).toBeUndefined();

    // 流式输入：content_block_start 时 input 为空，JSON 到达后 agent 更新 subagentType
    const s3 = applyEvents(initState(), [
      user('x'),
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'm3' } } },
      { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'D_str', name: 'mcp__cosyee__delegate', input: {} } } },
      { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"description":"流式","prompt":"p","agent":"Explore"}' } } },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
    ], 2_000_000);
    expect(s3.turns[0].subagents[0]).toMatchObject({ toolUseId: 'D_str', delegate: true, subagentType: 'Explore' });
  });

  it('旧历史里带 model / effort 且没有 agent 的 delegate 仍识别为委派运行', () => {
    const oldCall = {
      type: 'assistant',
      timestamp: '2026-11-16T10:00:01.000Z',
      parent_tool_use_id: null,
      message: {
        id: 'm_old',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'D_old', name: 'mcp__cosyee__delegate', input: { description: '旧委派', prompt: '做点事', model: 'gemini-3-pro', effort: 'high' } }],
      },
    };
    const oldRes = {
      type: 'user',
      timestamp: '2026-11-16T10:00:09.000Z',
      parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'D_old', content: '完成了', is_error: false }] },
    };
    const h = fromHistory([
      { type: 'user', timestamp: '2026-11-16T10:00:00.000Z', sessionId: 'S', message: { role: 'user', content: 'hi' } },
      oldCall,
      oldRes,
    ]);
    expect(h.turns[0].subagents[0]).toMatchObject({
      toolUseId: 'D_old',
      title: '旧委派',
      delegate: true,
      model: 'gemini-3-pro',
      effort: 'high',
      status: 'done',
    });
    expect(h.turns[0].subagents[0]!.subagentType).toBeUndefined();
  });

  it('原生 Agent（subagent_type = Explore）不是委派运行', () => {
    const nativeCall = {
      type: 'assistant',
      parent_tool_use_id: null,
      message: { id: 'm_nat', role: 'assistant', content: [{ type: 'tool_use', id: 'A_exp', name: 'Agent', input: { description: '原生探索', prompt: '找文件', subagent_type: 'Explore' } }] },
    };
    const s = applyEvents(initState(), [user('x'), nativeCall], 2_000_000);
    const run = s.turns[0].subagents[0]!;
    expect(run).toMatchObject({ toolUseId: 'A_exp', title: '原生探索', subagentType: 'Explore' });
    expect(run.delegate).toBeUndefined();
  });

  it('其它 mcp__cosyee__ 工具（含 delegate_agents）仍是普通工具步骤', () => {
    const s = applyEvents(initState(), [user('x'), { ...callMsg, message: { ...callMsg.message, content: [
      { type: 'tool_use', id: 'T2', name: 'mcp__cosyee__other', input: {} },
      { type: 'tool_use', id: 'T3', name: 'mcp__cosyee__delegate_agents', input: { query: 'Explore' } },
    ] } }], 2_000_000);
    expect(s.turns[0].subagents).toHaveLength(0);
    expect(s.turns[0].steps.some((x) => x.kind === 'tool' && x.id === 'T2' && x.summary === 'other')).toBe(true);
    expect(s.turns[0].steps.some((x) => x.kind === 'tool' && x.id === 'T3' && x.summary === 'delegate_agents: Explore')).toBe(true);
  });
});

describe('动态压缩与续接事件（Part C）', () => {
  it('cosyee_user origin=compact-check / compact-request / compact-presend 生成对应状态文案，历史回放一致', () => {
    const s1 = applyEvents(
      initState(),
      [{ type: 'cosyee_user', text: '/compact keep goal', at: 1000, origin: 'compact-request' }],
      1000,
    );
    expect(s1.turns[0]).toMatchObject({ local: true, status: 'understanding', statusText: '正在压缩上下文…' });

    const s2 = applyEvents(
      initState(),
      [{ type: 'cosyee_user', text: '/compact', at: 2000, origin: 'compact-presend' }],
      2000,
    );
    expect(s2.turns[0]).toMatchObject({ local: true, status: 'understanding', statusText: '正在压缩上下文…' });

    // 清单轮 → 紧跟压缩轮：1/2 整理纪要 → 2/2 生成摘要
    const s3 = applyEvents(
      initState(),
      [
        { type: 'cosyee_user', text: '【压缩前清单】压缩前先做两件事', at: 1000, origin: 'compact-check' },
        { type: 'result', subtype: 'success', is_error: false },
        { type: 'cosyee_user', text: '/compact keep goal', at: 2000, origin: 'compact-request' },
      ],
      2000,
    );
    expect(s3.turns[0]).toMatchObject({ note: 'compact-check', statusText: '压缩 1/2：整理纪要' });
    expect(s3.turns[1]).toMatchObject({ local: true, status: 'understanding', statusText: '压缩 2/2：生成摘要' });

    // 历史回放：同样识别 compact-check 且不显示为用户气泡，后续 /compact 带 2/2 文案
    const hist = fromHistory(
      [
        { type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:01Z', message: { role: 'user', content: '【压缩前清单】压缩前先做两件事' } },
        { type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-01-01T00:00:02Z', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: '已整理' }] } },
        { type: 'user', uuid: 'u2', parentUuid: 'a1', timestamp: '2026-01-01T00:00:03Z', message: { role: 'user', content: '<command-name>/compact</command-name>' } },
      ],
      { running: true },
    );
    expect(hist.turns[0]).toMatchObject({ note: 'compact-check' });
    expect(hist.turns[1]).toMatchObject({ local: true, statusText: '压缩 2/2：生成摘要' });
  });

  it('边界收尾：实时和带服务端元数据的历史只认主线程清单边界', () => {
    const text = '【压缩前清单】压缩前先做两件事';
    const boundary = { type: 'system', subtype: 'compact_boundary', uuid: 'cb', compact_metadata: { trigger: 'auto', pre_tokens: 100000 } };
    const sub = { ...boundary, parent_tool_use_id: 'sub' };
    const live = applyEvents(initState(), [{ type: 'cosyee_user', origin: 'compact-check', text, at: 1 }, sub], 1);
    expect(live.turns[0]?.compacted).toBeFalsy();
    const after = applyEvents(live, [boundary], 2);
    expect(after.turns[0]?.compacted).toBe(true);
    const user = { type: 'user', uuid: 'u', message: { role: 'user', content: text } };
    expect(fromHistory([user, sub], { running: true, meta: after.meta }).turns[0]?.compacted).toBeFalsy();
    expect(fromHistory([user, boundary], { running: true, meta: after.meta }).turns[0]?.compacted).toBe(true);
  });

  it('实时：进行中的 /compact 轮收到主线程 compact_boundary 后标记 compacted=true 并保留 meta 记录', () => {
    const s = applyEvents(
      initState(),
      [
        { type: 'cosyee_user', text: '/compact keep goal', at: 1000, origin: 'compact-request' },
        // 子代理的 compact_boundary 不影响主轮
        { type: 'system', subtype: 'compact_boundary', parent_tool_use_id: 'sub1', compact_metadata: { trigger: 'auto', pre_tokens: 50_000 } },
      ],
      1000,
    );
    expect(s.turns[0]!.compacted).toBeUndefined();

    const s2 = applyEvents(
      s,
      [{ type: 'system', subtype: 'compact_boundary', uuid: 'cb1', compact_metadata: { trigger: 'manual', pre_tokens: 120_000 } }],
      2000,
    );
    expect(s2.turns[0]).toMatchObject({ local: true, status: 'understanding', compacted: true });
    expect(s2.meta.compactions).toHaveLength(1);
    expect(s2.meta.compactions?.[0]).toMatchObject({ id: 'cb1', trigger: 'manual', pre: 120_000 });
  });

  it('历史：/compact 命令后收到 Compacted 输出且 running=true 时，最后一轮标记 compacted=true', () => {
    const hist = fromHistory(
      [
        {
          type: 'user',
          uuid: 'u1',
          parentUuid: null,
          timestamp: '2026-12-01T10:00:00.000Z',
          sessionId: 'S',
          message: { role: 'user', content: '<command-name>/compact</command-name>\n<command-args>keep plan</command-args>' },
        },
        {
          type: 'user',
          uuid: 'u2',
          parentUuid: 'u1',
          timestamp: '2026-12-01T10:00:05.000Z',
          sessionId: 'S',
          message: { role: 'user', content: '<local-command-stdout>Compacted </local-command-stdout>' },
        },
      ],
      { running: true },
    );
    expect(hist.turns).toHaveLength(1);
    expect(hist.turns[0]).toMatchObject({ local: true, userText: '/compact keep plan', status: 'understanding', compacted: true });
  });

  it('cosyee_user origin=idle-check 以及历史回放中以看门狗开头的消息标为 note=idle-check', () => {
    const text = '【缓存即将过期】会话已空闲约 50 分钟';
    const live = applyEvents(initState(), [{ type: 'cosyee_user', text, at: 1000, origin: 'idle-check', source: 'system' }], 1000);
    expect(live.turns[0]).toMatchObject({ note: 'idle-check', userText: text });
    expect(live.turns[0]!.local).toBeUndefined();
    const hist = fromHistory([
      { type: 'user', timestamp: '2026-11-30T10:00:00.000Z', sessionId: 'S', message: { role: 'user', content: text } },
      { type: 'assistant', timestamp: '2026-11-30T10:00:02.000Z', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: '无需压缩' }] } },
    ]);
    expect(hist.turns[0]).toMatchObject({ note: 'idle-check' });
  });

  it('cosyee_user origin=continue 以及历史回放中等于 AUTO_CONTINUE_TEXT 的消息标为 note=continue', () => {
    const autoText = 'The conversation was compacted at your request. Continue the task from the summary.';
    const live = applyEvents(
      initState(),
      [{ type: 'cosyee_user', text: autoText, at: 1000, origin: 'continue' }],
      1000,
    );
    expect(live.turns[0]).toMatchObject({ note: 'continue', userText: autoText });

    const hist = fromHistory([
      { type: 'user', timestamp: '2026-11-30T10:00:00.000Z', sessionId: 'S', message: { role: 'user', content: autoText } },
      { type: 'assistant', timestamp: '2026-11-30T10:00:02.000Z', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: '好的，继续。' }] } },
    ]);
    expect(hist.turns[0]).toMatchObject({ note: 'continue', answer: '好的，继续。' });
  });
});

describe('跨机消息结构化标记（fromPeer）', () => {
  it('实时：cosyee_user source=peer 标记 fromPeer，普通或 system 不标', () => {
    const s = applyEvents(
      initState(),
      [
        { type: 'cosyee_user', id: 'u1', text: '远端任务', at: 1000, source: 'peer' },
        { type: 'result', subtype: 'success' },
        { type: 'cosyee_user', id: 'u2', text: '本机消息', at: 2000 },
        { type: 'result', subtype: 'success' },
        { type: 'cosyee_user', id: 'u3', text: '系统重试', at: 3000, source: 'system' },
      ],
      3000,
    );
    expect(s.turns[0]?.fromPeer).toBe(true);
    expect(s.turns[1]?.fromPeer).toBeUndefined();
    expect(s.turns[2]?.fromPeer).toBeUndefined();
  });

  it('历史：peerMsgIds 命中普通 user.uuid 与 steering source_uuid 时标 fromPeer', () => {
    const hist = fromHistory(
      [
        { type: 'user', uuid: 'peer-1', parentUuid: null, timestamp: '2026-12-01T10:00:00.000Z', sessionId: 'S', message: { role: 'user', content: '查磁盘' } },
        { type: 'attachment', timestamp: '2026-12-01T10:00:01.000Z', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: '顺便查内存', source_uuid: 'peer-2' } },
        { type: 'user', uuid: 'local-1', parentUuid: 'peer-1', timestamp: '2026-12-01T10:00:05.000Z', sessionId: 'S', message: { role: 'user', content: '本机插一句' } },
      ],
      { peerMsgIds: ['peer-1', 'peer-2'] },
    );
    expect(hist.turns).toHaveLength(3);
    expect(hist.turns[0]).toMatchObject({ userId: 'peer-1', fromPeer: true, userText: '查磁盘' });
    expect(hist.turns[1]).toMatchObject({ userId: 'peer-2', steer: true, fromPeer: true, userText: '顺便查内存' });
    expect(hist.turns[2]?.userId).toBe('local-1');
    expect(hist.turns[2]?.fromPeer).toBeUndefined();
  });
});
