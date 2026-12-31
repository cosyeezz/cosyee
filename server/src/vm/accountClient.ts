import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import type { VmHost, VmUseTracker } from '../engine/contract.js';
import { locateEngineHost } from './engineHost.ts';
import { deployHost } from './install.ts';
import { accountHeader, type AccountRequest, type AccountResult } from './accountProtocol.ts';

export interface AccountOptions {
  start: boolean;
  timeoutMs?: number;
  /** put/import only. Use a Readable for large inputs. */
  body?: AsyncIterable<Uint8Array> | Uint8Array;
}

const active = new WeakMap<VmHost, number>();
// Both WSL and MacTransport implement DriverProcess. Never probe with status(),
// launch a shell with user data, forward stderr, or retry an ambiguous write.
export function accountClient(vm: VmHost, leases: VmUseTracker, bundle?: string) {
  return async function request<R extends AccountRequest>(req: R, options: AccountOptions): Promise<AccountResult<R>> {
    const count = active.get(vm) ?? 0;
    if (count >= 4) return { ok: false, error: 'busy' };
    if (typeof options.start !== 'boolean' || (!!options.body !== (req.op === 'put' || req.op === 'import')))
      return { ok: false, error: 'rejected' };
    active.set(vm, count + 1);
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 120_000);
    async function run(): Promise<AccountResult<R>> {
      const lease = await leases.acquire({ kind: 'background', id: 'account:' + randomUUID() }, { start: options.start, signal });
      try {
        signal.throwIfAborted();
        const header = accountHeader(req);
        const root = await deployHost(vm, bundle ?? locateEngineHost());
        signal.throwIfAborted();
        const proc = vm.spawn(['python3', '-I', root + '/account_store.py']);
        const { stdin, stdout, stderr } = proc.child;
        stderr?.on('error', () => {}).resume();
        let stopped = false;
        const stop = () => {
          if (stopped) return;
          stopped = true;
          void proc.stop({ graceMs: 0 }).catch(() => {});
        };
        signal.addEventListener('abort', stop, { once: true });
        try {
          async function* input() {
            yield header;
            const body = options.body;
            if (body instanceof Uint8Array) yield body;
            else if (body) yield* body;
          }
          async function output() {
            const chunks: Buffer[] = [];
            let length = 0;
            for await (const chunk of stdout!) {
              length += chunk.length;
              if (length > 9 * 2 ** 20) throw new Error();
              chunks.push(chunk);
            }
            return JSON.parse(Buffer.concat(chunks).toString());
          }
          const [exit, reply] = await Promise.all([
            proc.exited.then(exit => { if (exit.code !== 0) throw new Error(); return exit; }), output(),
            pipeline(input(), stdin!, { signal }),
          ]);
          if (exit.code === 0 && reply?.ok === true && reply.result && typeof reply.result === 'object')
            return { ok: true, result: reply.result };
          if (reply?.ok === false && ['busy', 'rejected'].includes(reply.error)) return { ok: false, error: reply.error };
          throw new Error();
        } catch {
          stop();
          return { ok: false, error: 'disconnected' };
        } finally {
          signal.removeEventListener('abort', stop);
        }
      } finally { lease.release(); }
    }
    // Keep the slot until actual cleanup even if deployment outlives the deadline.
    const work = run().catch((err): AccountResult<R> => ({ ok: false,
      error: err?.code === 'vm_not_running' ? 'vm_not_running' : 'disconnected',
    })).finally(() => {
      clearTimeout(timer);
      active.set(vm, active.get(vm)! - 1);
    });
    return Promise.race([work, new Promise<AccountResult<R>>(resolve => {
      signal.addEventListener('abort', () => resolve({ ok: false, error: 'timeout' }), { once: true });
    })]);
  };
}
