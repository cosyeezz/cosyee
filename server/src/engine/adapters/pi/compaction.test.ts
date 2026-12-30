import { expect, it, onTestFinished, vi } from 'vitest';
import { FakeCli, turn } from '../acp/fake.js';

const start = { type: 'compaction_start', reason: 'manual' };
const end = { type: 'compaction_end', result: { tokensBefore: 100, estimatedTokensAfter: 12 } };

async function setup() {
  const f = new FakeCli('pi');
  const driver = await f.adapter.createDriver(f.ctx);
  onTestFinished(async () => {
    vi.useRealTimers();
    await driver.dispose();
    f.cleanup();
  });
  const spec = await f.spec();
  const session = await driver.start(spec, e => f.events.push(e));
  const c = f.child;
  f.intercept = (m, child) => child === c && m.type === 'compact';
  const compactions = () => f.events.filter(e => e.kind === 'compaction');
  const requests = () => c.input.filter(m => m.type === 'compact');
  return { f, session, spec, driver, c, compactions, requests };
}

it('Pi 自动压缩不领取手动标记，重试不收尾，应答前不放行第二次调用', async () => {
  const { f, session, c, compactions, requests } = await setup();
  const options = { operationId: 'private-pi', focus: '重点' };
  const first = session.compact!(options).catch(e => e.code);
  options.operationId = 'changed';
  const request = requests()[0];
  expect(request).toEqual({ type: 'compact', id: expect.any(String), customInstructions: '重点' });
  c.send(start);
  c.send({ type: 'compaction_start', reason: 'threshold' });
  c.send({ ...end, result: { tokensBefore: 500, estimatedTokensAfter: 100 } });
  c.send({ type: 'compaction_end', aborted: true, willRetry: true });
  c.send(end);
  expect(compactions()).toMatchObject([
    { operationId: 'private-pi', data: { trigger: 'manual', phase: 'running' } },
    { data: { trigger: 'auto', phase: 'running' } },
    { data: { trigger: 'auto', phase: 'done', afterTokens: 100 } },
  ]);
  for (const e of compactions().slice(1)) expect(e).not.toHaveProperty('operationId');
  const overlap = session.compact!({ operationId: 'busy' }).catch(e => e.code);
  expect(requests(), 'RPC 尚未确认时不能再发 compact').toHaveLength(1);
  expect(await overlap).toBe('CONFLICT');
  c.reply(request);
  expect(await first).toBeUndefined();
  expect(compactions().at(-1)).toMatchObject({ operationId: 'private-pi',
    data: { trigger: 'manual', phase: 'done', beforeTokens: 100, afterTokens: 12 } });
  expect(f.events.some(e => e.kind === 'turn.start')).toBe(false);
  expect(JSON.stringify([c.input, c.args, c.env, f.events.map(e => e.data)])).not.toContain('private-pi');
  f.intercept = undefined;
  await session.compact!({ operationId: 'next' });
  expect(requests()[1]).not.toHaveProperty('customInstructions');
  await session.compact!({});
  await session.prompt(turn('/compact 留下结论'));
  await vi.waitFor(() => expect(f.events.some(e => e.kind === 'turn.end')).toBe(true), { interval: 5 });
  expect(compactions().slice(4).map(e => [e.operationId, e.data.phase])).toEqual([
    ['next', 'running'], ['next', 'done'], [undefined, 'running'], [undefined, 'done'],
    [undefined, 'running'], [undefined, 'done'],
  ]);
  for (const e of compactions().slice(6)) expect(e).not.toHaveProperty('operationId');
  expect(f.events.find(e => e.kind === 'turn.start')?.data.startedBy).toBe('message');
});

it.each(['rpc', 'end', 'auto', 'reject', 'aborted'] as const)('Pi %s 失败后同通道不能复用迟到回执，其他会话独立', async mode => {
  const { f, session, c, spec, driver, compactions, requests } = await setup();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const first = session.compact!(mode === 'end' ? {} : { operationId: 'old' }).catch(e => e.code);
  const request = requests()[0];
  if (mode === 'auto') {
    c.send({ type: 'compaction_start', reason: 'overflow' });
    c.send(end);
    c.send(end); // 未收到手动 start 的孤立终态也不能确认。
  } else c.send(start);
  if (mode === 'reject') {
    c.send(end);
    c.reject(request, { message: 'unsupported' });
  } else if (mode !== 'rpc') {
    c.reply(request);
    if (mode === 'aborted') c.send({ ...end, aborted: true });
  }
  await vi.advanceTimersByTimeAsync(600_001);
  expect(await first).toBe(mode === 'reject' ? 'ENGINE_UNAVAILABLE' : 'TIMEOUT');
  expect(compactions().filter(e => e.data.trigger === 'manual' && e.data.phase === 'done')).toEqual([]);
  if (mode === 'aborted') expect(compactions().at(-1)).toMatchObject({ operationId: 'old', data: { phase: 'failed' } });
  if (mode === 'auto') expect(compactions().map(e => e.data.trigger)).toEqual(['auto', 'auto']);
  const next = session.compact!({ operationId: 'new' }).catch(e => e.code);
  c.send(start);
  c.send(end);
  c.reply(requests().at(-1)!);
  expect(requests(), '旧通道不得接收下一条压缩命令').toHaveLength(1);
  expect(await next).toBe('CONFLICT');
  expect(compactions().some(e => e.operationId === 'new')).toBe(false);
  vi.useRealTimers();
  await session.prompt(turn('普通对话'));
  await vi.waitFor(() => expect(f.events.some(e => e.kind === 'turn.end')).toBe(true), { interval: 5 });
  const other = await driver.start({ ...spec, sessionId: 'other' }, e => f.events.push(e));
  await other.compact!({ operationId: 'other' });
  expect(compactions().at(-1)).toMatchObject({ operationId: 'other', data: { phase: 'done' } });
  expect(c.ended).toBe(false);
});

it('Pi 写入前同步拒绝不污染通道', async () => {
  const { f, session, c, compactions, requests } = await setup();
  vi.spyOn(c.stdin, 'write').mockImplementationOnce(() => { throw new Error('not sent'); });
  await expect(session.compact!({ operationId: 'not-sent' })).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  expect(requests()).toHaveLength(0);
  expect(compactions()).toHaveLength(0);
  f.intercept = undefined;
  await expect(session.compact!({ operationId: 'valid' })).resolves.toBeUndefined();
  expect(compactions().map(e => e.operationId)).toEqual(['valid', 'valid']);
});

it.each(['close', 'crash'])('Pi %s 时不虚构 CLI 终态', async mode => {
  const { f, session, c, compactions } = await setup();
  const result = session.compact!({ operationId: 'closing' }).catch(e => e.code);
  c.send(start);
  if (mode === 'close') await session.close();
  else c.end();
  expect(await result).toBe(mode === 'close' ? 'SESSION_CLOSED' : 'ENGINE_UNAVAILABLE');
  await vi.waitFor(() => expect(f.events.some(e => e.kind === 'exit')).toBe(true), { interval: 5 });
  expect(compactions()).toMatchObject([{ operationId: 'closing', data: { phase: 'running' } }]);
});

it('Pi 无来源通知不能代替手动开始，一次应答之前的重复终态不串入', async () => {
  const { session, c, requests, compactions } = await setup();
  const result = session.compact!({ operationId: 'owned' });
  c.send(end);
  c.send({ type: 'compaction_start' });
  c.send(end);
  c.send(start);
  c.send({ ...end, result: { tokensBefore: 91, estimatedTokensAfter: 5 } });
  c.send(start);
  c.send({ type: 'compaction_end', aborted: true });
  c.reply(requests()[0]);
  await result;
  expect(compactions().filter(e => e.operationId !== undefined)).toMatchObject([
    { operationId: 'owned', data: { trigger: 'manual', phase: 'running' } },
    { operationId: 'owned', data: { trigger: 'manual', phase: 'done', beforeTokens: 91, afterTokens: 5 } },
  ]);
});

it('Pi 旧调用仍可只报告结束', async () => {
  const { session, c, requests, compactions } = await setup();
  const result = session.compact!({});
  c.send(end);
  c.reply(requests()[0]);
  await result;
  expect(compactions()).toMatchObject([{ data: { trigger: 'manual', phase: 'done' } }]);
  expect(compactions()[0]).not.toHaveProperty('operationId');
});

it('引擎自发轮先自动压缩再 agent_start，交接不能在中间抢开轮', async () => {
  const { f, session, c, compactions } = await setup();
  c.send({ type: 'compaction_start', reason: 'threshold' });
  expect(compactions()).toMatchObject([{ data: { phase: 'running', trigger: 'auto' } }]);
  await expect(session.prompt(turn('整理交接'))).rejects.toMatchObject({ code: 'CONFLICT' });
  c.send(end);
  await expect(session.prompt(turn('整理交接'))).rejects.toMatchObject({ code: 'CONFLICT' });
  c.send({ type: 'agent_start' });
  c.send({ type: 'agent_settled' });
  expect(f.events.filter(e => e.kind === 'turn.start')).toHaveLength(1);
  await session.prompt(turn('整理交接'));
  expect(c.input.filter(m => m.type === 'prompt')).toHaveLength(1);
});

it('Pi 在 prompt 确认前自动压缩超过 30 秒，保留原轮直到 settled', async () => {
  const { f, session, c } = await setup();
  f.intercept = m => m.type === 'prompt';
  vi.useFakeTimers();
  await session.prompt(turn('整理交接'));
  const prompts = () => c.input.filter(m => m.type === 'prompt');
  c.send({ type: 'compaction_start', reason: 'threshold' });
  await vi.advanceTimersByTimeAsync(31_000);
  expect(f.events.some(e => e.kind === 'turn.end' || e.kind === 'exit')).toBe(false);
  c.send(end);
  c.reply(prompts()[0]);
  c.send({ type: 'agent_start' });
  await expect(session.prompt(turn('下一轮'))).rejects.toThrow();
  c.send({ type: 'agent_settled' });
  expect(prompts()).toHaveLength(1);
  expect(f.events.filter(e => e.kind === 'turn.end')).toMatchObject([{ data: { outcome: 'ok' } }]);
});

it('Pi 溢出压缩成功后续跑原回合，压缩状态当场结束', async () => {
  const { f, session, c, compactions } = await setup();
  f.intercept = m => m.type === 'prompt';
  await session.prompt(turn('长任务'));
  c.reply(c.input.find(m => m.type === 'prompt')!);
  c.send({ type: 'agent_start' });
  c.send({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'context overflow' } });
  c.send({ type: 'compaction_start', reason: 'overflow' });
  c.send({ ...end, reason: 'overflow', aborted: false, willRetry: true });
  expect(compactions()).toMatchObject([
    { data: { trigger: 'auto', phase: 'running' } },
    { data: { trigger: 'auto', phase: 'done', beforeTokens: 100, afterTokens: 12 } },
  ]);
  expect(f.events.some(e => e.kind === 'turn.end')).toBe(false);
  await expect(session.prompt(turn('下一轮'))).rejects.toMatchObject({ code: 'CONFLICT' });
  c.send({ type: 'agent_start' });
  c.send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '完成' }], stopReason: 'stop' } });
  c.send({ type: 'agent_settled' });
  expect(f.events.filter(e => e.kind === 'turn.start')).toHaveLength(1);
  expect(f.events.filter(e => e.kind === 'turn.end')).toMatchObject([{ data: { outcome: 'ok' } }]);
  await session.prompt(turn('下一轮'));
  expect(f.events.filter(e => e.kind === 'turn.start')).toHaveLength(2);
});

it('Pi 自动压缩说要重试却直接结束整轮：压缩记为失败，下一轮照常', async () => {
  const { f, session, c, compactions } = await setup();
  f.intercept = m => m.type === 'prompt';
  await session.prompt(turn('长任务'));
  c.reply(c.input.find(m => m.type === 'prompt')!);
  c.send({ type: 'agent_start' });
  c.send({ type: 'compaction_start', reason: 'overflow' });
  c.send({ type: 'compaction_end', reason: 'overflow', aborted: false, willRetry: true });
  expect(compactions()).toHaveLength(1);
  c.send({ type: 'agent_settled' });
  expect(compactions()).toMatchObject([{ data: { phase: 'running' } }, { data: { phase: 'failed', trigger: 'auto' } }]);
  await session.prompt(turn('下一轮'));
  expect(f.events.filter(e => e.kind === 'turn.start')).toHaveLength(2);
});

it('Pi 自发轮的压缩没写原因也算自动压缩', async () => {
  const { f, c, compactions } = await setup();
  c.send({ type: 'compaction_start' });
  expect(compactions()).toMatchObject([{ data: { phase: 'running', trigger: 'auto' } }]);
  expect(f.events.filter(e => e.kind === 'turn.start')).toHaveLength(1);
});

it('Pi 普通轮的自动失败不携带上次手动标记，也不禁用下一次压缩', async () => {
  const { f, session, c, compactions } = await setup();
  f.intercept = undefined;
  await session.compact!({ operationId: 'first' });
  c.send({ type: 'agent_start' });
  c.send({ type: 'compaction_start', reason: 'threshold' });
  c.send({ type: 'compaction_end', aborted: true });
  c.send({ type: 'agent_settled' });
  await session.compact!({ operationId: 'last' });
  expect(compactions().slice(2, 4)).toMatchObject([
    { data: { trigger: 'auto', phase: 'running' } },
    { data: { trigger: 'auto', phase: 'failed' } },
  ]);
  for (const event of compactions().slice(2, 4)) expect(event).not.toHaveProperty('operationId');
  expect(compactions().at(-1)).toMatchObject({ operationId: 'last', data: { phase: 'done' } });
});
