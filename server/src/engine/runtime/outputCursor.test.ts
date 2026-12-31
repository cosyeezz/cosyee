import { expect, it, vi } from 'vitest';
import type { DriverEvent } from '../contract.js';
import { fixture } from './fake-adapter.js';
import { OutputCursor } from './outputCursor.js';

const msg = (messageId: string) => ({ messageId, content: [{ type: 'text' as const, text: messageId }] });
const text = (text: string) => ({ type: 'text', text });
const assistant = (id: string, ...content: unknown[]) => ({ type: 'assistant', message: { role: 'assistant', id, content } });
const delta = (assistant_id: string, text: string) => ({ type: 'stream_event', assistant_id,
  event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });

it('空开始、工具结果、子代理、回放及本地错误不能确认，首个思考批量确认一次', () => {
  const observe = vi.fn();
  const cursor = new OutputCursor(['system', 'user'], observe);
  cursor.start('a');
  const frame = assistant('a', text('error'));
  for (const invalid of [assistant('a'), assistant('a', text('  ')), assistant('a', { type: 'tool_result', content: 'done' }),
    { ...frame, type: 'user' }, { ...frame, type: 'system' }, { ...frame, parent_tool_use_id: 'child' },
    { ...frame, isApiErrorMessage: true }, { ...frame, isReplay: true }, { ...frame, message: { ...frame.message, model: '<synthetic>' } },
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'a', role: 'assistant' } } }, delta('a', '\n')]) {
    cursor.message(invalid);
  }
  expect(observe).not.toHaveBeenCalled();
  cursor.message({ type: 'stream_event', api_message_id: 'a', event: { type: 'content_block_delta',
    delta: { type: 'thinking_delta', thinking: '思考' } } });
  for (let i = 0; i < 1000; i++) cursor.message(delta('a', 'more'));
  expect(observe.mock.calls).toEqual([[['system', 'user']]]);
});

it('prompt 有原生进入位置时不采纳此前开始的流，按 message_start 关联无编号增量', () => {
  const observe = vi.fn();
  const cursor = new OutputCursor(['a', 'b'], observe);
  cursor.start('old');
  cursor.enter(['a', 'b']);
  cursor.message(delta('old', 'late'));
  cursor.message(assistant('old', text('late')));
  expect(observe).not.toHaveBeenCalled();
  cursor.start('native');
  cursor.message({ type: 'stream_event', event: { type: 'message_start', message: { role: 'assistant', id: 'native' } } });
  cursor.message({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } } });
  expect(observe.mock.calls).toEqual([[['a', 'b']]]);
});

it('原生开始水位按编号关联，合并显示块不借用旧正文，乱序旧流不覆盖后续输入', () => {
  const observe = vi.fn();
  const cursor = new OutputCursor([], observe);
  cursor.offer('a'); cursor.offer('b');
  cursor.enter(['a']); cursor.start('first');
  cursor.enter(['a', 'b', 'foreign']); cursor.start('second');
  cursor.message({ ...assistant('display', text('old  ')), assistant_id: 'second', assistant_start: 3 });
  cursor.message(delta('first', 'answer'));
  cursor.message(assistant('first', text('old')));
  expect(observe.mock.calls).toEqual([[['a']]]);
  cursor.message(assistant('second', { type: 'tool_use', id: 'tool', name: 'Read' }));
  expect(observe.mock.calls).toEqual([[['a']], [['b']]]);
});

it('持久会话：消费不是进入；批量插话等到新助手，旧轮未决不跨轮，系统 prompt 无专用事件也可确认', async () => {
  const f = fixture();
  try {
    const engine = await f.registry.get(f.type);
    await engine.open({ sessionId: 's', cwd: f.cwd });
    const s = await f.registry.session('s');
    const { driver } = await f.registry.placement.driver(s.record.account);
    const start = driver.start.bind(driver);
    let emit!: (event: DriverEvent) => void;
    driver.start = async (spec, callback) => { emit = callback; return start(spec, callback); };
    const { lifecycle } = s.store.receipts;
    const observe = vi.spyOn(lifecycle, 'observe');
    f.script([{ kind: 'gate', id: 'hold' }]);
    await s.send(msg('user'));
    expect(lifecycle.state('s', 'user')).toBe('pending');
    emit({ kind: 'assistant.started', data: { assistantId: 'old' } });
    for (const id of ['one', 'two', 'three']) await s.send({ ...msg(id), mode: 'steer' });
    emit({ kind: 'input.entered', data: { messageIds: ['one', 'two', 'unrelated'] } });
    emit({ kind: 'message', data: delta('old', 'tail') });
    expect(lifecycle.state('s', 'user')).toBe('completed');
    expect(lifecycle.state('s', 'one')).toBe('pending');
    emit({ kind: 'assistant.started', data: { assistantId: 'new' } });
    emit({ kind: 'message', data: delta('old', 'tail') });
    expect(lifecycle.state('s', 'two')).toBe('pending');
    emit({ kind: 'message', data: delta('new', 'answer') });
    expect(observe.mock.calls).toEqual([['s', ['user']], ['s', ['one', 'two']]]);
    expect(lifecycle.state('s', 'two')).toBe('completed');
    expect(lifecycle.state('s', 'three')).toBe('pending');
    emit({ kind: 'input.entered', data: { messageIds: ['three'] } });
    emit({ kind: 'compaction', data: { phase: 'running', trigger: 'auto' } });
    expect(lifecycle.unobserved()).toMatchObject([{ ids: ['three'] }]);
    emit({ kind: 'compaction', data: { phase: 'done', trigger: 'auto' } });
    expect(lifecycle.unobserved()).toEqual([]);
    emit({ kind: 'assistant.started', data: { assistantId: 'after' } });
    emit({ kind: 'message', data: delta('after', 'after') });
    expect(lifecycle.state('s', 'three')).toBe('pending');
    await s.send({ ...msg('four'), mode: 'steer' });
    emit({ kind: 'input.entered', data: { messageIds: ['four'] } });
    f.release('hold');
    await vi.waitFor(() => expect(s.state().turn).toBeFalsy());
    f.script([{ kind: 'text', text: 'ok' }]);
    await s.send({ ...msg('system'), source: 'system' }, () => true);
    expect(lifecycle.state('s', 'system')).toBe('completed');
    expect(lifecycle.state('s', 'four')).toBe('pending');
    expect(lifecycle.state('s', 'three')).toBe('pending');
  } finally { f.release('hold'); await f.dispose(); }
});
