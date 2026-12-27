import { expect, it, vi } from 'vitest';
import type { DriverEvent } from '../../engine/contract.js';
import { createConformanceDir } from '../../engine/conformance/fixture.js';
import { testDriverStart } from '../../engine/testing/specFixture.js';
import { createClaudeDriver } from '../../engine/adapters/claude/driver.js';
import { FakeClaude } from '../../engine/adapters/claude/fake.js';
import { FakeCli, turn } from '../../engine/adapters/acp/fake.js';
import { scriptedCli } from '../../engine/adapters/codex/common/conformance.js';
import { Bridge } from '../../engine/adapters/codex/common/resources.js';
import { CcShaper, type EngineEvent } from '../../engine/adapters/codex/common/frames.js';
import { handoffNote } from './handoffNote.js';

const text = '目标：保留原会话\n下一步：核对结果';
const note = { ok: true, text };
const empty = { ok: false, reason: 'empty' };
const normal = { ok: true, interrupted: false };

async function completed(events: DriverEvent[]) {
  await vi.waitFor(() => expect(events.some(e => e.kind === 'turn.end')).toBe(true), { interval: 5 });
  const end = events.find(e => e.kind === 'turn.end')!.data;
  const turnEvents = events.flatMap(e => e.kind === 'message' ? [e.data] : []);
  return { ok: end.outcome === 'ok', interrupted: end.outcome === 'interrupted', text: end.text, turnEvents };
}

it('Claude：同轮不同助手消息只取最后一条，只有结束事件也能取全文', async () => {
  const dir = await createConformanceDir();
  const cli = new FakeClaude(dir.cwd);
  const driver = createClaudeDriver({ machine: 'local', platform: process.platform, workDir: dir.cwd,
    cli: { command: 'fake' }, spawn: cli.spawn, log: vi.fn(), fetch: vi.fn(),
    host: { api: vi.fn(), call: vi.fn(), callTool: vi.fn(async () => ({ content: [] })) } });
  try {
    const events: DriverEvent[] = [];
    const session = await driver.start(testDriverStart('claude', { cwd: dir.cwd, sessionId: crypto.randomUUID(),
      kind: 'chat', ephemeral: false, unattended: false, account: { accountId: 'one', home: dir.cwd, env: {} },
      systemPrompt: '规则', resources: { revision: '1', tools: {}, mcp: [], skills: [], cosyeeTools: [] } }), e => events.push(e));
    cli.scripts.push([{ kind: 'text', text: '过程' }, { kind: 'text', text }]);
    await session.prompt(turn());
    const info = await completed(events);
    expect(handoffNote(info)).toEqual(note);
    expect(handoffNote({ ...info, turnEvents: [] })).toEqual(note);
  } finally {
    try { await driver.dispose(); } finally { await dir.cleanup(); }
  }
});

it.each(['pi', 'kirocli', 'codebuddy', 'dsh'] as const)('%s：工具之后的分片只拼一次', async type => {
  const f = new FakeCli(type);
  try {
    const driver = await f.adapter.createDriver(f.ctx);
    try {
      const session = await driver.start(await f.spec(), e => f.events.push(e));
      f.scripts.push([{ kind: 'text', text: '先查' }, { kind: 'tool', name: 'Read', result: '过程' },
        { kind: 'text', text: text.slice(0, 4) }, { kind: 'text', text: text.slice(4) }]);
      await session.prompt(turn());
      const info = await completed(f.events);
      expect(handoffNote(info)).toEqual(note);
      expect(handoffNote({ ...normal, turnEvents: info.turnEvents.filter(m => (m as { type: string }).type === 'stream_event') })).toEqual(note);
    } finally { await driver.dispose(); }
  } finally { f.cleanup(); }
});

function checkPaths(info: Awaited<ReturnType<typeof completed>>, expected: string) {
  for (const turnEvents of [info.turnEvents, ...['assistant', 'stream_event'].map(type =>
    info.turnEvents.filter(m => (m as { type: string }).type === type))]) {
    expect(handoffNote({ ...normal, turnEvents, text: turnEvents === info.turnEvents ? info.text : undefined })).toEqual({ ok: true, text: expected });
  }
}

it.each(['pi', 'kirocli', 'codebuddy', 'dsh'] as const)('%s：真实消息跨思考块，不跨消息，显示仍按原块', async type => {
  const f = new FakeCli(type);
  try {
    const driver = await f.adapter.createDriver(f.ctx);
    try {
      const session = await driver.start(await f.spec(), e => f.events.push(e));
      f.scripts.push([{ kind: 'gate', id: 'wait' }]);
      await session.prompt(turn());
      await vi.waitFor(() => expect(f.requests).toHaveLength(1));
      if (type === 'pi') {
        const send = (content: object[]) => f.child.send({ type: 'message_end', message: { role: 'assistant', content } });
        send([{ type: 'text', text: '过程话' }]);
        send([{ type: 'text', text: '目标' }, { type: 'thinking', thinking: '私有' }, { type: 'text', text: '步骤' }]);
      } else {
        const send = (messageId: string, text: string, thinking = false) => f.child.update({ messageId,
          sessionUpdate: thinking ? 'agent_thought_chunk' : 'agent_message_chunk', content: { type: 'text', text } });
        send('a', '过程话'); send('b', '目标'); send('b', '私有', true); send('b', '步骤');
      }
      f.gate('wait').release();
      const info = await completed(f.events);
      expect(info.text).toBe('步骤');
      checkPaths(info, '目标步骤');
    } finally { await driver.dispose(); }
  } finally { f.cleanup(); }
});

it('补尾排除任意位置、跨空白的全部旧消息和每段工具前正文', () => {
  const row = (id: string, text: string) => ({ type: 'assistant', message: { id, content: [{ type: 'text', text }] } });
  const tool = { type: 'assistant', message: { content: [{ type: 'tool_use' }] } };
  const old = row('a', '过程话'), last = row('b', '新');
  const read = (turnEvents: unknown[], text: string) => handoffNote({ ...normal, turnEvents, text });
  expect(read([old, tool, last], '新过程话尾')).toEqual({ ok: true, text: '新' });
  expect(read([row('x', '甲'), old, row('y', '乙'), tool], '过程话')).toEqual(empty);
  expect(read([old, tool], ' 过程话')).toEqual(empty);
  expect(read([row('x', '甲'), tool, row('a', '过 程话'), tool, row('y', '乙'), tool], '过程\n话')).toEqual(empty);
  expect(read([old, tool], text)).toEqual(note);
  expect(read([row('a', text.slice(0, 3))], text)).toEqual(note);
  expect(read([last], '开头不同的更长全文')).toEqual({ ok: true, text: '新' });
  expect(read([{ ...row('b', '过程话目标'), assistant_id: 'b', assistant_start: 3 }], '目标，过程话')).toEqual({ ok: true, text: '目标' });
});

it('只有工具起始流帧时，工具前文字也不复活', () => {
  const stream = (event: object) => ({ type: 'stream_event', event });
  const turnEvents = [stream({ delta: { type: 'text_delta', text: '过程话' } }), stream({ content_block: { type: 'tool_use' } })];
  expect(handoffNote({ ...normal, turnEvents, text: '过程话' })).toEqual(empty);
});

it('消息已有原生编号时，没有原生编号的思考块不切消息', () => {
  const row = (type: string, extra: object) => ({ type: 'assistant', ...extra, message: { id: 'show-' + type, content: [{ type, text }] } });
  expect(handoffNote({ ...normal, turnEvents: [row('text', { assistant_id: 'a' }), row('thinking', {})] })).toEqual(note);
});

it.each(['块', '增量', '起始'])('思考%s按消息编号切换，不取上一条正文', kind => {
  const row = (id: string, text: string) => ({ type: 'assistant', assistant_id: id, message: { content: [{ type: 'text', text }] } });
  const thinking = (id: string) => kind === '块'
    ? { type: 'assistant', assistant_id: id, message: { content: [{ type: 'thinking' }] } }
    : { type: 'stream_event', assistant_id: id, event: kind === '增量' ? { delta: { type: 'thinking_delta' } } : { content_block: { type: 'thinking' } } };
  const first = row('a', '过程');
  expect(handoffNote({ ...normal, turnEvents: [first, thinking('b')], text: '过程' })).toEqual(empty);
  expect(handoffNote({ ...normal, turnEvents: [first, thinking('a'), row('a', '话')] })).toEqual({ ok: true, text: '过程话' });
});

it('Claude 思考沿用 message_start 或消息块编号；无原生编号的显示块不切消息', () => {
  const row = (id: string, type: string) => ({ type: 'assistant', message: { id, content: [{ type, text }] } });
  const first = row('msg_a', 'text');
  const start = { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_b' } } };
  const thought = { type: 'stream_event', event: { delta: { type: 'thinking_delta' } } };
  expect(handoffNote({ ...normal, turnEvents: [first, start, thought] })).toEqual(empty);
  expect(handoffNote({ ...normal, turnEvents: [first, row('msg_b', 'thinking')] })).toEqual(empty);
  const display = (type: string) => row('msg_' + crypto.randomUUID(), type);
  expect(handoffNote({ ...normal, turnEvents: [display('text'), display('thinking')] })).toEqual(note);
});

it('只用最后一条的更完整版本补尾，不能带回其他消息或工具前文字', () => {
  const delta = (id: string, text: string) => ({ type: 'stream_event', api_message_id: id, event: { delta: { type: 'text_delta', text } } });
  const last = delta('b', '完整');
  const read = (turnEvents: unknown[], text: string) => handoffNote({ ...normal, turnEvents, text });
  expect(read([last], '完整正文')).toEqual({ ok: true, text: '完整正文' });
  const prior = delta('a', '完整过程话');
  expect(read([prior, last], '完整过程话完整')).toEqual({ ok: true, text: '完整' });
  const tool = { type: 'assistant', message: { content: [{ type: 'tool_use' }] } };
  expect(read([prior, tool, last], '完整过程话')).toEqual({ ok: true, text: '完整' });
  expect(read([prior, tool], '完整过程话')).toEqual(empty);
  expect(read([delta('a', '先'), delta('b', '查'), delta('c', '证'), tool], '先查证')).toEqual(empty);
  expect(read([delta('a', '说明'), delta('b', '细节'), delta('c', '说明')], '说明细节说明')).toEqual({ ok: true, text: '说明' });
});

it.each(['codex', 'agy'] as const)('%s：正式驱动接收假 CLI 分片', async type => {
  const dir = await createConformanceDir();
  // 本轮不调桥工具，不开本机监听。
  const listen = vi.spyOn(Bridge.prototype, 'listen').mockResolvedValue(undefined);
  try {
    const cli = await scriptedCli(type, dir.cwd);
    const driver = await cli.adapter.createDriver({ machine: 'local', platform: process.platform, workDir: dir.cwd,
      cli: { command: 'fake', version: type === 'codex' ? '0.177.1' : undefined }, spawn: cli.spawn, log: vi.fn(), fetch: vi.fn(),
      host: { api: vi.fn(), async call() { return []; }, callTool: vi.fn() } });
    try {
      const events: DriverEvent[] = [];
      const session = await driver.start(testDriverStart(type, { cwd: dir.cwd, sessionId: crypto.randomUUID(),
        kind: 'chat', ephemeral: false, unattended: false, account: { accountId: 'a', home: cli.home, env: {} },
        model: type === 'codex' ? 'gpt-5.5' : 'gemini-4-hydrogen', systemPrompt: '规则',
        resources: { revision: '1', tools: {}, mcp: [], skills: [], cosyeeTools: [] } }), e => events.push(e));
      cli.scripts.push([{ kind: 'text', text: text.slice(0, 3) }, { kind: 'text', text: text.slice(3) }]);
      await session.prompt(turn());
      expect(handoffNote(await completed(events))).toEqual(note);
      if (type === 'codex') for (const stream of [true, false]) {
        events.length = 0;
        cli.scripts.push([{ kind: 'text', text: '过程话', agent: { id: 'a', phase: 'commentary', stream: true } },
          { kind: 'text', text: '交接说明', agent: { id: 'b', phase: 'final_answer', stream } }]);
        await session.prompt(turn());
        const info = await completed(events);
        expect(info.text).toBe('过程话交接说明');
        expect(info.turnEvents.filter(m => (m as { type: string }).type === 'assistant')).toHaveLength(1);
        checkPaths(info, '交接说明');
      }
    } finally { await driver.dispose(); }
    cli.assertStopped();
  } finally { listen.mockRestore(); await dir.cleanup(); }
});

// 走两个驱动共用的正式帧转换，保留它生成的消息编号、工具边界与子代理归属。
function frames(source: 'agy' | 'codex', steps: EngineEvent[], stopReason = 'stop') {
  const shaper = new CcShaper({ source, sessionId: 's', cwd: '.', model: 'test' });
  const events: EngineEvent[] = [{ type: 'turnStart' }, ...steps, { type: 'turnEnd', stopReason }];
  return events.flatMap(e => shaper.push(e));
}
const work: EngineEvent[] = [
  { type: 'textDelta', text: '过程话' }, { type: 'toolStart', name: 'Read', id: 't', input: {} },
  { type: 'toolEnd', id: 't', output: '工具结果', isError: false },
];
const child: EngineEvent[] = [
  { type: 'subagent', parentToolId: 't', event: { type: 'textDelta', text: '子代理' } },
  { type: 'subagent', parentToolId: 't', event: { type: 'turnEnd', stopReason: 'stop' } },
];
it.each(['codex', 'agy'] as const)('%s：同一消息分块、思考、子代理和投影', source => {
  const rows = frames(source, [...work, { type: 'textDelta', text: text.slice(0, 5) },
    { type: 'thinkingDelta', text: '思考' }, { type: 'textDelta', text: text.slice(5) }, ...child]);
  expect(handoffNote({ ...normal, turnEvents: rows })).toEqual(note);
  for (const type of ['assistant', 'stream_event', 'result']) {
    expect(handoffNote({ ...normal, turnEvents: rows.filter(m => m.type === type) })).toEqual(note);
  }
});

it('工具前过程话不能因结束帧残留或子代理输出复活', () => {
  const rows = frames('codex', [...work, ...child]);
  expect(handoffNote({ ...normal, turnEvents: rows.filter(m => m.type !== 'user') })).toEqual(empty);
  expect(handoffNote({ ...normal, turnEvents: rows.filter(m => m.type !== 'assistant') })).toEqual(empty);
  const projected = rows.filter(m => m.type === 'assistant' || m.type === 'user');
  expect(handoffNote({ ...normal, turnEvents: projected, text: '过程话' })).toEqual(empty);
  const final = frames('agy', [{ type: 'textDelta', text }]).filter(m => m.type === 'result');
  expect(handoffNote({ ...normal, turnEvents: [...projected, ...final] })).toEqual(note);
  expect(handoffNote({ ...normal, turnEvents: frames('agy', [{ type: 'thinkingDelta', text }, ...child]) })).toEqual(empty);
  expect(handoffNote({ ...normal, turnEvents: frames('agy', [{ type: 'textDelta', text: ' \n ' }]) })).toEqual(empty);
});
it.each(['aborted', 'error'])('已有正文但 %s 不交接', stop => {
  const turnEvents = frames('agy', [{ type: 'textDelta', text }], stop);
  const interrupted = stop === 'aborted';
  const failure = { ok: false, reason: interrupted ? 'interrupted' : 'error' };
  expect(handoffNote({ ...normal, turnEvents })).toEqual(failure);
  expect(handoffNote({ ok: false, interrupted, text })).toEqual(failure);
});
