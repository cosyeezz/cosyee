import { PassThrough, Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { DriverProcess, VmHost } from '../engine/contract.ts';
import { accountClient } from './accountClient.ts';
import { accountAuth } from './accountProtocol.ts';

vi.mock('./install.ts', () => ({ deployHost: async (vm: VmHost) => {
  await vm.exec(['test', '-x', '/opt/engine/host-test/bin/rg']);
  return '/opt/engine/host-test';
} }));

const ref = { engine: 'claude', accountId: 'demo', txId: 'a1' } as const;
const secret = 'synthetic-secret';
function fixture(mode: 'ok' | 'timeout' | 'disconnect' | 'offline') {
  const release = vi.fn();
  const acquire = vi.fn(async () => {
    if (mode === 'offline') throw { code: 'vm_not_running' };
    return { release };
  });
  const exec = vi.fn(), status = vi.fn();
  const received: Buffer[] = [];
  const stop = vi.fn(async () => {});
  const spawn = vi.fn(() => {
    let finish!: (exit: { code: number | null; signal: null }) => void;
    const exited = new Promise<{ code: number | null; signal: null }>(resolve => { finish = resolve; });
    const stdout = new PassThrough(), stderr = new PassThrough();
    const stdin = new Writable({
      write(data, _, done) { received.push(data); setImmediate(done); },
      final(done) {
        done();
        stderr.end(secret);
        if (mode === 'timeout') return;
        stdout.end(mode === 'ok' ? JSON.stringify({ ok: true, result: { ...ref, state: 'verified', generation: 1 } }) : secret);
        finish({ code: mode === 'ok' ? 0 : null, signal: null });
      },
    });
    return { child: { stdout, stdin, stderr }, exited, stop } as unknown as DriverProcess;
  });
  const vm = { exec, status, spawn } as unknown as VmHost;
  return { request: accountClient(vm, { acquire }, 'bundle'), acquire, release, spawn, exec, status, received, stop };
}

describe('guest account transport', () => {
  it('takes a non-starting lease before any VM calls', async () => {
    const f = fixture('offline');
    expect(await f.request({ ...ref, op: 'inspect' }, { start: false })).toEqual({ ok: false, error: 'vm_not_running' });
    expect(f.acquire).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ start: false }));
    for (const fn of [f.exec, f.status, f.spawn]) expect(fn).not.toHaveBeenCalled();
  });

  it('streams a manifest and raw bytes with no credentials on the command line', async () => {
    const f = fixture('ok');
    async function* data() {
      for (let i = 0; i < 32; i++) {
        yield Buffer.alloc(65536, secret);
        if (i > 2) expect(f.received.length).toBeGreaterThan(i - 2);
      }
    }
    const files = [{ name: 'auth.json', size: 32 * 65536, sha256: 'a'.repeat(64) }];
    const req = { ...ref, op: 'import', files } as const;
    expect(await f.request(req, { start: true, body: data() })).toMatchObject({ ok: true });
    expect(f.received[0].toString()).toBe(JSON.stringify(req) + '\n');
    expect(f.received).toHaveLength(33);
    expect(f.spawn).toHaveBeenCalledWith(['python3', '-I', '/opt/engine/host-test/account_store.py']);
    expect(f.release).toHaveBeenCalledOnce();
    expect(accountAuth.claude.put).toContain('cosyee-api.json');
  });

  it.each(['timeout', 'disconnect'] as const)('redacts %s and never replays', async mode => {
    const f = fixture(mode);
    const logs = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'log')];
    try {
      const file = { name: 'cosyee-api.json', size: secret.length, sha256: 'a'.repeat(64) };
      const result = await f.request({ ...ref, op: 'put', file }, { start: false, timeoutMs: 100, body: Buffer.from(secret) });
      expect(result).toEqual({ ok: false, error: mode === 'timeout' ? 'timeout' : 'disconnected' });
      expect(f.spawn).toHaveBeenCalledOnce();
      expect(f.stop).toHaveBeenCalledOnce();
      for (const spy of [...logs, f.spawn, f.exec, f.acquire]) expect(JSON.stringify(spy.mock.calls)).not.toContain(secret);
    } finally { logs.forEach(spy => spy.mockRestore()); }
  });

  it('limits concurrent jobs per VM', async () => {
    const f = fixture('ok');
    const results = await Promise.all(Array.from({ length: 5 }, () => f.request({ op: 'recover' }, { start: true })));
    expect(results[4]).toEqual({ ok: false, error: 'busy' });
    expect(f.acquire).toHaveBeenCalledTimes(4);
  });
});
