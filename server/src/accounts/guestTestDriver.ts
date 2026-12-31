import { expect } from 'vitest';
import type { AccountDatabase } from './database.js';
import { createHash } from 'node:crypto';
import type { VmLogin } from './index.js';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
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
  const makeLogin = (kind?: string): VmLogin => ({
    profile: async () => ({ identityHash: createHash('sha256').update('guest').digest('hex') }),
    page: () => ({ url: 'https://example.invalid/login', end: async () => {} }),
    async start(accountId, signal, args) {
      const pi = args?.includes('--input-type=module');
      const stdout = new PassThrough();
      let finish!: (code?: number) => void;
      const exited = new Promise(resolve => { finish = (code = 0) => {
        if (pi && !stdout.writableEnded) stdout.end(code ? '' : '{"t":"done"}\n');
        // 真实进程先输出授权网址再成功退出；失败和取消立即退出。
        if (code || pi || kind === 'codebuddy' || stdout.readableEnded) resolve({ code, signal: null });
        else stdout.once('end', () => resolve({ code, signal: null }));
      }; });
      const proc = { accountId, signal, finish, stopped: false };
      logins.push(proc);
      await hooks.start?.(accountId, signal);
      if (kind === 'codebuddy') {
        const stdin = new PassThrough();
        const child = Object.assign(new EventEmitter(), { stdin, stdout });
        let authId: number | undefined, result: number | undefined;
        const reply = () => {
          if (authId === undefined || result === undefined) return;
          if (result) child.emit('close');
          else stdout.write(JSON.stringify({ id: authId, result: {} }) + '\n');
        };
        proc.finish = (code = 0) => { result = code; reply(); };
        stdin.on('data', data => {
          const { id, method } = JSON.parse(data.toString());
          if (method === 'initialize') stdout.write(JSON.stringify({ id, result: { authMethods: [{ id: 'internal' }] } }) + '\n');
          if (method === 'authenticate') {
            authId = id;
            stdout.write(JSON.stringify({ method: '_codebuddy.ai/authUrl', params: { authUrl: 'https://codebuddy.cn/synthetic' } }) + '\n');
            reply();
          }
        });
        return { child, exited, stop: async () => {
          proc.stopped = true; child.emit('close'); finish(); await gates.get('stop');
        } } as never;
      }
      if (pi) stdout.write('{"t":"url","url":"https://example.invalid/oauth/authorize"}\n');
      else setImmediate(() => stdout.end('https://example.invalid/oauth/authorize?synthetic\nABCD-EFGH\nhttps://example.invalid/o/oauth2/auth?synthetic\nOpen this URL: https://example.invalid/device\nCode: ABCD-EFGH\n'));
      return { child: { stdout }, exited, stop: async () => {
        proc.stopped = true; finish(1); await gates.get('stop');
      } } as never;
    },
  });
  const login = makeLogin();
  const guest = { login: (kind?: string) => kind === 'codebuddy' ? makeLogin(kind) : login, store(id: string) { expect(id).toBe(vmId); return store; } };
  return { guest, login, hooks, store, logins, staged, committed, operations, gates };
}
