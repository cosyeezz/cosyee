import { expect, it, onTestFinished, vi } from 'vitest';
import { barrier, FakeCli, turn, type FakeProcess } from './fake.js';

const kiro = { sessionUpdate: 'session_info_update', _meta: { kiro: { kind: 'summarization_completed' } } };
const code = { sessionUpdate: 'agent_message_chunk', _meta: { 'codebuddy.ai/isCompactInternal': true } };
const dsh = { sessionUpdate: 'compact_complete', status: 'done' };
const usage = (used: number) => ({ sessionUpdate: 'usage_update', used, size: 100_000 });

async function setup(type: 'kirocli' | 'codebuddy' | 'dsh') {
  const f = new FakeCli(type);
  const driver = await f.adapter.createDriver(f.ctx);
  onTestFinished(async () => {
    vi.useRealTimers();
    await driver.dispose();
    f.cleanup();
  });
  const spec = await f.spec();
  const session = await driver.start(spec, e => f.events.push(e));
  const c = f.child;
  const compactions = () => f.events.filter(e => e.kind === 'compaction');
  const marker = type === 'kirocli' ? kiro : type === 'codebuddy' ? code : dsh;
  const method = type === 'kirocli' ? '_kiro/session/compact' : 'session/prompt';
  const success = type === 'kirocli' ? { success: true } : { stopReason: 'end_turn' };
  function auto(child: FakeProcess = f.child) {
    child.send({ method: 'cosyee/turn/start', params: { sessionId: child.sid } });
    child.update(usage(80_000));
    child.update(marker);
    child.send({ method: 'cosyee/turn/end', params: { sessionId: child.sid } });
  }
  return { f, spec, driver, session, c, compactions, marker, method, success, auto };
}

it.each(['codebuddy', 'kirocli'] as const)('%s 自动与连续手动压缩只标本次，不传入原生请求', async type => {
  const { f, session, c, compactions, marker, method, success, auto } = await setup(type);
  auto();
  f.intercept = m => {
    if (m.method !== method) return false;
    c.reply(m, success);
    if (type === 'kirocli') c.update({ sessionUpdate: 'session_info_update',
      _meta: { kiro: { kind: 'context_usage', usagePercentage: 15.625,
        breakdown: { conversation: { tokens: 20_000, percent: 15.625 } } } } });
    else c.update(usage(20_000));
    c.update(marker);
    return true;
  };
  const options = { focus: '重点', operationId: 'private-acp' };
  const first = session.compact!(options);
  options.operationId = 'changed';
  await expect(session.compact!({ operationId: 'busy' })).rejects.toMatchObject({ code: 'CONFLICT' });
  await first;
  expect(c.input.find(m => m.method === method)?.params).toEqual(type === 'kirocli'
    ? { sessionId: c.sid, value: '重点' } : { sessionId: c.sid, prompt: [{ type: 'text', text: '/compact 重点' }] });
  expect(compactions()).toMatchObject([
    { data: { phase: 'done', trigger: 'auto' } },
    { operationId: 'private-acp', data: { phase: 'running', trigger: 'manual', beforeTokens: 80_000 } },
    { operationId: 'private-acp', data: { phase: 'done', trigger: 'manual', afterTokens: 20_000 } },
  ]);
  f.intercept = undefined;
  await session.compact!({ operationId: 'next' });
  await session.compact!({});
  auto();
  expect(compactions().slice(3).map(e => [e.operationId, e.data.phase])).toEqual([
    ['next', 'running'], ['next', 'done'], [undefined, 'running'], [undefined, 'done'], [undefined, 'done'],
  ]);
  for (const i of [0, 5, 6, 7]) expect(compactions()[i]).not.toHaveProperty('operationId');
  expect(f.events.filter(e => e.kind === 'turn.start')).toHaveLength(2);
  expect(JSON.stringify([c.input, c.args, c.env, f.events.map(e => e.data)])).not.toContain('private-acp');
});

it.each(['codebuddy', 'kirocli'] as const)('%s 发送前同步拒绝之后仍可在原进程压缩', async type => {
  const { session, c, compactions } = await setup(type);
  vi.spyOn(c.stdin, 'write').mockImplementationOnce(() => { throw new Error('not sent'); });
  await expect(session.compact!({ operationId: 'preflight' })).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  await expect(session.compact!({ operationId: 'ok' })).resolves.toBeUndefined();
  expect(compactions().map(e => [e.operationId, e.data.phase])).toEqual([
    ['preflight', 'running'], ['preflight', 'failed'], ['ok', 'running'], ['ok', 'done'],
  ]);
  expect(c.ended).toBe(false);
});

it.each(['codebuddy', 'kirocli'] as const)('%s 发送后的拒绝、无标记超时和迟到通知只影响原通道', async type => {
  const { f, spec, driver, c, session, auto, compactions, marker, method, success } = await setup(type);
  auto();
  const sent = barrier();
  let commands = 0;
  f.intercept = (m, child) => {
    if (child !== c || m.method !== method) return false;
    sent.release();
    if (++commands > 1) {
      c.update(marker);
      c.reply(m, success);
    } else if (type === 'codebuddy') {
      c.update(marker);
      c.reply(m, { stopReason: 'cancelled' });
    } else {
      c.update(code);
      c.update(usage(1000));
      c.send({ method: 'session/update', params: { sessionId: 'other', update: kiro } });
      c.reply(m, success);
    }
    return true;
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const rejected = session.compact!(type === 'kirocli' ? {} : { operationId: 'old' }).catch(e => e.code);
  await sent.wait;
  await vi.advanceTimersByTimeAsync(5001);
  vi.useRealTimers();
  expect(await rejected).toBe(type === 'kirocli' ? 'TIMEOUT' : 'ENGINE_UNAVAILABLE');
  expect(compactions().at(-1)?.data.phase).toBe('failed');
  const retry = session.compact!({ operationId: 'wrong' }).catch(e => e.code);
  c.update(marker);
  expect(await retry).toBe('CONFLICT');
  expect(commands).toBe(1);
  expect(compactions().some(e => e.operationId === 'wrong')).toBe(false);
  f.intercept = undefined;
  await session.prompt(turn('普通对话'));
  await vi.waitFor(() => expect(f.events.filter(e => e.kind === 'turn.end')).toHaveLength(2), { interval: 5 });
  const other = await driver.start({ ...spec, sessionId: 'other' }, e => f.events.push(e));
  await other.compact!({ operationId: 'other' });
  expect(compactions().at(-1)).toMatchObject({ operationId: 'other', data: { phase: 'done' } });
  expect(c.ended).toBe(false);
});

it.each(['codebuddy', 'kirocli'] as const)('%s RPC 超时后不接收旧终态', async type => {
  const { f, c, session, compactions, marker, method } = await setup(type);
  const sent = barrier();
  f.intercept = m => {
    if (m.method !== method) return false;
    sent.release();
    return true;
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const result = session.compact!({ operationId: 'timeout' }).catch(e => e.code);
  await sent.wait;
  await vi.advanceTimersByTimeAsync(120_001);
  vi.useRealTimers();
  expect(await result).toBe('TIMEOUT');
  f.intercept = undefined;
  const blocked = session.compact!({ operationId: 'new' }).catch(e => e.code);
  c.update(marker);
  expect(await blocked).toBe('CONFLICT');
  expect(compactions()).toMatchObject([
    { operationId: 'timeout', data: { phase: 'running' } },
    { operationId: 'timeout', data: { phase: 'failed', error: { code: 'TIMEOUT' } } },
  ]);
});

it('CodeBuddy 只认本命令的内部完成或用量下降，发送前的通知不算', async () => {
  const { f, session, c, auto, compactions, method, success } = await setup('codebuddy');
  auto();
  let count = 0;
  f.intercept = m => {
    if (m.method !== method) return false;
    if (!count++) c.update(usage(40_000));
    else {
      c.update(kiro);
      c.update({ ...code, compactType: 'automatic' });
    }
    c.reply(m, success);
    return true;
  };
  await session.compact!({ operationId: 'reduced' });
  expect(compactions().at(-1)).toMatchObject({ operationId: 'reduced', data: { phase: 'done', afterTokens: 40_000 } });
  const second = session.compact!({ operationId: 'stale' });
  c.update(code);
  c.update(usage(1));
  await expect(second).rejects.toMatchObject({ code: 'TIMEOUT' });
  expect(compactions().at(-1)).toMatchObject({ operationId: 'stale', data: { phase: 'failed', afterTokens: null } });
});

it('CodeBuddy 压缩期间用量大于压缩前时仍报完成但不当作 afterTokens，且无 focus 时发纯净 /compact', async () => {
  const { f, session, c, auto, compactions, method, success } = await setup('codebuddy');
  auto();
  f.intercept = m => {
    if (m.method !== method) return false;
    c.update(code);
    c.update(usage(900_000));
    c.reply(m, success);
    return true;
  };
  await session.compact!({ operationId: 'bigger' });
  const req = c.input.find(m => m.method === method);
  expect(req?.params.prompt).toEqual([{ type: 'text', text: '/compact' }]);
  expect(compactions().at(-1)).toMatchObject({
    operationId: 'bigger',
    data: { phase: 'done', trigger: 'manual', beforeTokens: 80_000, afterTokens: null },
  });
});

it('dsh 校验不发命令，临时写者不吃旧进程回执，失败后新进程可再次压缩', async () => {
  const { f, session, c, auto, compactions } = await setup('dsh');
  await expect(session.compact!({ operationId: 'small' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  auto();
  await expect(session.compact!({ operationId: 'focus', focus: '重点' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(compactions()).toHaveLength(1);
  expect(compactions()[0]).not.toHaveProperty('operationId');
  expect(f.child).toBe(c);
  let temporary: FakeProcess | undefined;
  f.intercept = (m, child) => {
    if (m.method === 'session/close' && child === c) {
      c.update(dsh);
      c.update(usage(1));
    }
    if (m.method !== 'session/prompt') return false;
    temporary = child;
    for (const status of ['start', 'begin', 'fail', 'error', 'pending', 'running']) child.update({ sessionUpdate: 'compact', status });
    child.log();
    child.reply(m, { stopReason: 'end_turn' });
    return true;
  };
  await expect(session.compact!({ operationId: 'private-dsh' })).rejects.toMatchObject({ code: 'TIMEOUT' });
  expect(c.ended && temporary?.ended).toBe(true);
  expect(temporary?.input.find(m => m.method === 'session/prompt')?.params.prompt).toEqual([{ type: 'text', text: 'ok' }]);
  expect(compactions().at(-1)).toMatchObject({ operationId: 'private-dsh', data: { phase: 'failed', afterTokens: null } });
  f.intercept = (m, child) => {
    if (m.method !== 'session/prompt') return false;
    child.update(dsh);
    child.log();
    child.reply(m, { stopReason: 'end_turn' });
    return true;
  };
  await expect(session.compact!({ operationId: 'marker' })).resolves.toBeUndefined();
  expect(compactions().at(-1)).toMatchObject({ operationId: 'marker', data: { phase: 'done', afterTokens: null } });
  f.intercept = undefined;
  await session.compact!({ operationId: 'retry' });
  expect(compactions().slice(-2)).toMatchObject([
    { operationId: 'retry', data: { phase: 'running', beforeTokens: 80_000 } },
    { operationId: 'retry', data: { phase: 'done', afterTokens: 3000 } },
  ]);
  expect(f.events.filter(e => e.kind === 'turn.start')).toHaveLength(1);
  expect(JSON.stringify([f.children.map(p => [p.args, p.input, p.env]), f.events.map(e => e.data)])).not.toContain('private-dsh');
});

it('Kiro 拒绝优先于完成通知', async () => {
  const { f, c, session, compactions, method } = await setup('kirocli');
  f.intercept = m => {
    if (m.method !== method) return false;
    c.update(kiro);
    c.reply(m, { success: false });
    return true;
  };
  await expect(session.compact!({ operationId: 'refused' })).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  expect(compactions()).toMatchObject([
    { operationId: 'refused', data: { phase: 'running' } },
    { operationId: 'refused', data: { phase: 'failed' } },
  ]);
});

it('Kiro 等完成通知时关闭，带标记的失败必须在 exit 之前', async () => {
  const { f, c, session, compactions, method } = await setup('kirocli');
  const sent = barrier();
  f.intercept = m => {
    if (m.method !== method) return false;
    c.reply(m, { success: true });
    sent.release();
    return true;
  };
  const result = session.compact!({ operationId: 'close' }).catch(e => e.code);
  await sent.wait;
  await session.close();
  expect(await result).toBe('CANCELLED');
  expect(compactions()).toMatchObject([
    { operationId: 'close', data: { phase: 'running' } },
    { operationId: 'close', data: { phase: 'failed' } },
  ]);
  expect(f.events.at(-1)?.kind, '退出后 Link 已移除会话').toBe('exit');
});

it('CodeBuddy 旧斜杠压缩命令拒绝后的通知不能确认下一次手动压缩', async () => {
  const { f, c, session, compactions, method } = await setup('codebuddy');
  f.intercept = m => {
    if (m.method !== method) return false;
    c.reject(m, { message: 'unsupported' });
    return true;
  };
  await session.prompt(turn('/compact'));
  await vi.waitFor(() => expect(f.events.some(e => e.kind === 'turn.end')).toBe(true), { interval: 5 });
  f.intercept = m => {
    if (m.method !== method) return false;
    c.update(code);
    c.reply(m, { stopReason: 'end_turn' });
    return true;
  };
  await expect(session.compact!({ operationId: 'next' })).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(c.input.filter(m => m.method === method)).toHaveLength(1);
  expect(compactions()).toHaveLength(0);
});

it('CodeBuddy 在用量收集期退出时，失败先于 exit 且不报成功', async () => {
  const { f, c, session, compactions, method } = await setup('codebuddy');
  const sent = barrier();
  f.intercept = m => {
    if (m.method !== method) return false;
    c.update(code);
    c.reply(m, { stopReason: 'end_turn' });
    sent.release();
    return true;
  };
  const result = session.compact!({ operationId: 'closing' }).catch(e => e.code);
  await sent.wait;
  c.end();
  await session.close();
  expect(await result).toBe('CANCELLED');
  expect(compactions().at(-1)).toMatchObject({ operationId: 'closing', data: { phase: 'failed' } });
  expect(f.events.at(-1)?.kind, '终态必须先于 exit').toBe('exit');
});

it('Kiro 的成功应答不能提前收尾，五秒内仍接收延迟完成通知', async () => {
  const { f, c, session, compactions, method } = await setup('kirocli');
  const sent = barrier();
  f.intercept = m => {
    if (m.method !== method) return false;
    c.reply(m, { success: true });
    sent.release();
    return true;
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const compact = session.compact!({ operationId: 'delayed' });
  await sent.wait;
  await vi.advanceTimersByTimeAsync(4999);
  expect(compactions().map(e => e.data.phase)).toEqual(['running']);
  c.update(kiro);
  await vi.advanceTimersByTimeAsync(1);
  await compact;
  expect(compactions().at(-1)).toMatchObject({ operationId: 'delayed', data: { phase: 'done' } });
});
