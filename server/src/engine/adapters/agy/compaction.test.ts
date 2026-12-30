import { expect, it } from 'vitest';
import type { DriverProcess } from '../../contract.js';
import { fixture } from '../codex/common/fixture.js';

async function setup(timeout = false) {
  const f = await fixture('agy', timeout ? { compact: 50, cancel: 50 } : {});
  const spawn = f.ctx.spawn;
  const processes: DriverProcess[] = [];
  f.ctx.spawn = (...args) => {
    const proc = spawn(...args);
    processes.push(proc);
    return proc;
  };
  const session = await f.start();
  const compactions = () => f.events.filter(e => e.kind === 'compaction');
  return { ...f, session, compactions, stdout: processes[0].child.stdout! };
}

it('Agy 摘要轮内的用量回落仍属自动，换新会话只确认原手动标记', async () => {
  const { session, stdout, compactions, wait, wire, events } = await setup();
  const old = session.native!.id;
  const options = { focus: '主要目标', operationId: 'private-agy' };
  stdout.pause();
  try {
    const accepted = session.compact!(options);
    options.operationId = 'changed';
    await accepted;
    await expect(session.compact!({ operationId: 'busy' })).rejects.toMatchObject({ code: 'CONFLICT' });
    // 在假 CLI 的摘要应答之前，插入原生会话的两条用量通知。
    for (const used of [800, 350]) stdout.emit('data', Buffer.from(JSON.stringify({
      jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: old, update: { sessionUpdate: 'usage_update', used, size: 1000 },
      },
    }) + '\n'));
  } finally { stdout.resume(); }
  expect(await wait('turn.end')).toMatchObject({ outcome: 'ok', compacted: true });
  expect(await wait('turn.start')).toMatchObject({ startedBy: 'engine', messageIds: [] });
  expect(session.native!.id).not.toBe(old);
  expect(compactions()).toMatchObject([
    { operationId: 'private-agy', data: { phase: 'running', trigger: 'manual' } },
    { data: { phase: 'done', trigger: 'auto', beforeTokens: 800, afterTokens: 350 } },
    { operationId: 'private-agy', data: { phase: 'running', trigger: 'manual', progressBytes: Buffer.byteLength('压缩摘要内容') } },
    { operationId: 'private-agy', data: { phase: 'done', trigger: 'manual', afterTokens: null } },
  ]);
  expect(compactions()[1]).not.toHaveProperty('operationId');
  const trace = await wire();
  expect(JSON.stringify(trace)).toContain('主要目标');
  expect(JSON.stringify([trace, session.native, events.map(e => e.data)])).not.toContain('private-agy');
});

it('Agy 摘要失败、取消后不串给无标记和下一次压缩', async () => {
  const { session, wait, compactions } = await setup();
  const original = session.native!.id;
  for (const [i, focus] of ['compact-fail-empty', 'compact-fail-cancel'].entries()) {
    await session.compact!({ focus, operationId: focus });
    expect((await wait('turn.end', i + 1)).compacted).toBe(false);
    expect(session.native!.id).toBe(original);
  }
  await session.compact!({});
  await wait('turn.end', 3);
  await session.compact!({ operationId: 'next' });
  await wait('turn.end', 4);
  expect(compactions().map(e => [e.data.phase, e.operationId])).toEqual([
    ['running', 'compact-fail-empty'], ['failed', 'compact-fail-empty'],
    ['running', 'compact-fail-cancel'], ['failed', 'compact-fail-cancel'],
    ['running', undefined], ['running', undefined], ['done', undefined],
    ['running', 'next'], ['running', 'next'], ['done', 'next'],
  ]);
  for (const e of compactions().slice(4, 7)) expect(e).not.toHaveProperty('operationId');
});

it('Agy 基类超时收尾也保留标记，迟到的摘要不能产生第二份终态', async () => {
  const { session, stdout, wait, compactions } = await setup(true);
  stdout.pause();
  try {
    await session.compact!({ operationId: 'timeout' });
    expect(await wait('turn.end')).toMatchObject({ outcome: 'error', error: { code: 'TIMEOUT' } });
  } finally { stdout.resume(); }
  await wait('exit');
  expect(compactions()).toMatchObject([
    { operationId: 'timeout', data: { phase: 'running' } },
    { operationId: 'timeout', data: { phase: 'failed', error: { code: 'TIMEOUT' } } },
  ]);
});
