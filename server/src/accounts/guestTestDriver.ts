import { expect } from 'vitest';
import type { AccountDatabase } from './database.js';
import { createHash } from 'node:crypto';
import type { VmLogin } from './index.js';
import { PassThrough } from 'node:stream';
import { GuestStore, type GuestRequest } from './guestStore.js';
import type { AccountRequest } from '../vm/accountProtocol.js';

// 仅替换 VM 进程和协议传输；事务日志、发布、恢复和登录句柄走生产代码。
export function createGuestDriver(db: AccountDatabase, vmId = 'legacy') {
  const hooks: { start?(id: string, signal: AbortSignal): Promise<void>; commit?(id: string): void } = {};
  const staged = new Map<string, string>();
  const committed = new Map<string, { generation: number; txId: string }>();
  const operations: string[] = [];
  const gates = new Map<string, Promise<void>>();
  const request = async (req: AccountRequest, opts: { start: boolean; body?: Uint8Array }) => {
    expect(opts.start).toBe(false);
    operations.push(req.op);
    await gates.get(req.op);
    if (req.op === 'recover') return { ok: true };
    const { accountId, txId = '' } = req;
    if (req.op === 'begin') {
      expect(req.relogin).toBe(committed.has(accountId));
      staged.set(txId, accountId);
    }
    if (req.op === 'put') {
      expect(staged.get(txId)).toBe(accountId);
      expect(opts.body?.length).toBe(req.file.size);
    }
    if (req.op === 'rollback') staged.delete(txId);
    if (req.op === 'commit') {
      hooks.commit?.(accountId);
      expect(staged.get(txId)).toBe(accountId);
      staged.delete(txId);
      committed.set(accountId, { generation: (committed.get(accountId)?.generation ?? 0) + 1, txId });
    }
    const receipt = committed.get(accountId);
    const state = receipt?.txId === txId ? 'committed' : staged.has(txId) ? 'ready' : 'unknown';
    return { ok: true, result: { state, generation: receipt?.generation, txGeneration: receipt?.generation } };
  };
  const store = new GuestStore(db, vmId, request as GuestRequest);
  const logins: { accountId: string; signal: AbortSignal; finish(code?: number): void; stopped: boolean }[] = [];
  const login: VmLogin = {
    profile: async () => ({ identityHash: createHash('sha256').update('guest').digest('hex') }),
    page: () => ({ url: 'https://example.invalid/login', end: async () => {} }),
    async start(accountId, signal, args) {
      const pi = args?.includes('--input-type=module');
      const stdout = new PassThrough();
      let finish!: (code?: number) => void;
      const exited = new Promise(resolve => { finish = (code = 0) => {
        if (pi && !stdout.writableEnded) stdout.end(code ? '' : '{"t":"done"}\n');
        resolve({ code, signal: null });
      }; });
      const proc = { accountId, signal, finish, stopped: false };
      logins.push(proc);
      await hooks.start?.(accountId, signal);
      if (pi) stdout.write('{"t":"url","url":"https://example.invalid/oauth/authorize"}\n');
      else setImmediate(() => stdout.end('https://example.invalid/oauth/authorize?synthetic\nABCD-EFGH\nhttps://example.invalid/o/oauth2/auth?synthetic\n'));
      return { child: { stdout }, exited, stop: async () => {
        proc.stopped = true; finish(1); await gates.get('stop');
      } } as never;
    },
  };
  const guest = { login: () => login, store(id: string) { expect(id).toBe(vmId); return store; } };
  return { guest, login, hooks, store, logins, staged, committed, operations, gates };
}
