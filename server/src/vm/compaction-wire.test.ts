import { expect, it } from 'vitest';
import { bindDriver } from '../../../engine-host/host.ts';
import { FakeCli } from '../engine/adapters/acp/fake.ts';
import type { DriverEvent } from '../engine/contract.ts';
import { connectSandbox } from '../engine/runtime/sandbox.ts';
import { transportPair, waitFor } from './testkit.ts';

it('Link 重连重放手动压缩的私有标记，命令只执行一次且两会话互不串用', async () => {
  const f = new FakeCli('pi');
  const pair = transportPair();
  const cleanup = await bindDriver(pair.server, await f.adapter.createDriver(f.ctx));
  pair.server.handle('driver.init', async () => {});
  pair.server.handle('driver.dispose', cleanup);
  try {
    await pair.open();
    const { driver } = await connectSandbox(pair.client, f.ctx.host,
      { machine: 'local', type: 'pi', accountId: 'a' }, { kind: 'npm', package: 'fake', bin: 'fake', version: '1' },
      { acquire: async () => ({ release() {} }) });
    const spec = await f.spec();
    const one = await driver.start(spec, e => f.events.push(e));
    const child = f.child;
    const other: DriverEvent[] = [];
    const two = await driver.start({ ...spec, sessionId: 'other' }, e => other.push(e));
    const compactions = () => f.events.filter(e => e.kind === 'compaction');
    const socket = pair.sockets[0];
    socket.pause();
    const compact = one.compact!({ focus: '保留', operationId: 'private-link' });
    await waitFor(() => child.input.some(m => m.type === 'compact') && socket.readableLength > 0);
    expect(compactions()).toHaveLength(0);
    socket.destroy();
    await compact;
    expect(pair.sockets.length).toBeGreaterThan(1);
    expect(compactions()).toMatchObject([
      { operationId: 'private-link', data: { phase: 'running', trigger: 'manual' } },
      { operationId: 'private-link', data: { phase: 'done', trigger: 'manual', beforeTokens: 100 } },
    ]);
    expect(child.input.filter(m => m.type === 'compact')).toEqual([
      { type: 'compact', id: expect.any(String), customInstructions: '保留' },
    ]);
    expect(JSON.stringify([child.input, f.events.map(e => e.data), other])).not.toContain('private-link');
    await two.compact!({});
    const untagged = other.filter(e => e.kind === 'compaction');
    expect(untagged.map(e => e.data.phase)).toEqual(['running', 'done']);
    for (const event of untagged) expect(event).not.toHaveProperty('operationId');
    expect(compactions()).toHaveLength(2);
    await driver.dispose();
  } finally {
    pair.close();
    await cleanup();
    f.cleanup();
  }
});
