import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { applyDirectEndpoint } from './directApply.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

it('rejects unsupported platforms and invalid candidates before spawning', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  await expect(applyDirectEndpoint('8.8.8.8:45001')).rejects.toThrow('平台');
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  for (const address of ['8.8.8.8:10239', '1.2.3.4:65536', '192.0.2.1:45000', '8.8.8.8:45001\nCOMMIT',
    '100.80.0.1:45000', '172.31.1.1:45001', '127.0.0.1:45001', '8.8.8.8:45001;id']) {
    await expect(applyDirectEndpoint(address)).rejects.toThrow();
  }
  expect(spawn).not.toHaveBeenCalled();
});

function simulator() {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
  return child;
}

it('allows only the fixed helper and waits for confirmed rollback', async () => {
  const child = simulator();
  const start = applyDirectEndpoint('8.8.8.8:10240');
  expect(spawn).toHaveBeenCalledWith('/usr/bin/sudo', ['-n', '--', '/Library/PrivilegedHelperTools/com.cosyee.direct-apply'], expect.objectContaining({ detached: true }));
  child.stdout.write('READY\n');
  const tx = await start;
  const done = tx.rollback();
  expect(child.stdin.read().toString()).toBe('8.8.8.8:10240\nROLLBACK\n');
  child.stdout.end('RESTORED\n');
  child.emit('close', 0);
  await done;
  await expect(tx.commit()).rejects.toThrow('相反');
});

it('does not accept late commit after independent recovery', async () => {
  const child = simulator();
  const start = applyDirectEndpoint('8.8.8.8:65535');
  child.stdout.write('READY\n');
  const tx = await start;
  child.stdout.end('RESTORED\n');
  child.emit('close', 0);
  await expect(tx.commit()).rejects.toThrow('已恢复');
  await expect(tx.rollback()).resolves.toBeUndefined();
});

it('never treats an unconfirmed exit as restored', async () => {
  const child = simulator();
  const start = applyDirectEndpoint('8.8.8.8:45001');
  child.emit('close', 1);
  await expect(start).rejects.toThrow('核查');
});
