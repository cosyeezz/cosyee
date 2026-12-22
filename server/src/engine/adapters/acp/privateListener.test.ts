import { randomUUID } from 'node:crypto';
import { Server } from 'node:net';
import { expect, it, vi } from 'vitest';
import type { DriverContext, DriverStart } from '../../contract.js';
import { StdioRelay } from './stdio.js';
import { PrivateListener } from './privateListener.js';

const windows = it.runIf(process.platform === 'win32');

windows('StdioRelay bypasses the default Node DACL and rejects a duplicate name', async () => {
  const ctx = { platform: 'win32' } as DriverContext;
  const start = { sessionId: 'fixture', resources: { tools: {}, cosyeeTools: [], mcp: [] } } as unknown as DriverStart;
  const relay = new StdioRelay(ctx, '.', start, 'pi',
    { name: 'fixture', transport: 'stdio', command: 'never-executed' }, () => start.resources.tools);
  const old = vi.spyOn(Server.prototype, 'listen').mockImplementation(() => {
    throw new Error('default Windows pipe listener forbidden');
  });
  const duplicate = new PrivateListener(socket => socket.destroy());
  try {
    const spec = await relay.listen('fixture');
    if (spec.transport !== 'stdio' || !spec.args?.[1]) throw Error('missing pipe');
    await expect(duplicate.listen(spec.args[1])).rejects.toThrow(/DACL verification failed/);
    expect(old).not.toHaveBeenCalled();
  } finally {
    old.mockRestore();
    duplicate.close();
    await relay.close();
  }
});

windows('invalid namespace fails closed without a fallback', async () => {
  const listener = new PrivateListener(socket => socket.destroy());
  try {
    await expect(listener.listen('invalid-' + randomUUID())).rejects.toThrow(/Invalid ACP pipe/);
    expect(listener.listening).toBe(false);
  } finally {
    listener.close();
  }
});
