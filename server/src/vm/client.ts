import type { AccountRef } from '@cosyee/shared';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable, type Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  EngineFault, fault, type DriverContext, type DriverProcess, type EngineDriver, type GuestInstall, type HostServices,
  type Link, type SandboxHandle, type VmUseLease, type VmUseTracker,
} from '../engine/contract.ts';

type ConnectDriver = (link: Link, host: HostServices, ref: AccountRef, install: GuestInstall, vmUse: VmUseTracker,
  grant?: SandboxHandle['grantSkillPort']) =>
  Promise<{ driver: EngineDriver }>;
const lost = () => fault('TRANSPORT_LOST', '沙箱字节流已断开');
const missing = (message: string, cause: unknown) =>
  cause instanceof EngineFault && cause.code === 'UNSUPPORTED'
    ? fault('EGRESS_BLOCKED', message, { cause }) : cause;

// Register before the RPC. The peer opens each direction once and waits for
// the stream acknowledgement before replying, even for a short-lived process.
function channels(link: Link, id: string, names: string[]) {
  const streams = new Map<string, Duplex>();
  const off = names.map(name => link.onStream('vm.' + id + '.' + name, io => {
    io.on('error', () => {});
    if (streams.has(name)) { io.destroy(); return; }
    streams.set(name, io);
    if (name === 'stdin' || name === 'request') io.resume();
    else io.end();
  }));
  return {
    get(name: string) {
      const io = streams.get(name);
      if (!io) throw lost();
      return io;
    },
    clear() { for (const remove of off) remove(); },
    destroy() { for (const io of streams.values()) io.destroy(); },
  };
}

interface HeadersResult {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: boolean;
  url: string;
  type: ResponseType;
  redirected: boolean;
}

export function sandboxFetch(link: Link): typeof globalThis.fetch {
  return async (input, init) => {
    const request = new Request(input, { ...init, duplex: 'half' } as RequestInit);
    const { signal, method, redirect, url, body } = request;
    const id = randomUUID();
    const channelsIn = channels(link, id, ['response']);
    let upload: Duplex | undefined;
    const abort = () => { upload?.destroy(); channelsIn.destroy(); };
    const done = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    const off = link.onStream('vm.' + id + '.request', io => {
      if (!body || upload || signal.aborted) { io.destroy(); return; }
      upload = io;
      io.resume();
      void pipeline(Readable.fromWeb(body as never), io).catch(() => io.destroy());
    });
    try {
      const meta = await link.call<HeadersResult>('vm.fetch', {
        id, url, upload: !!body, init: { method, redirect, headers: [...request.headers] },
      }, { signal });
      const io = meta.body ? channelsIn.get('response') : null;
      const response = new Response(io ? Readable.toWeb(io) as ReadableStream<Uint8Array> : null, {
        status: meta.status, statusText: meta.statusText, headers: meta.headers,
      });
      if (io && !io.closed) io.once('close', done);
      else done();
      for (const key of ['url', 'type', 'redirected'] as const)
        Object.defineProperty(response, key, { value: meta[key] });
      return response;
    } catch (err) {
      abort();
      done();
      if (body && !body.locked) await body.cancel().catch(() => {});
      throw missing('沙箱不支持流式 HTTP 代发', err);
    } finally { off(); channelsIn.clear(); }
  };
}

type Exit = Awaited<DriverProcess['exited']>;

export function sandboxSpawn(link: Link, vmUse: VmUseTracker, background = false) {
  return async (command: string, args: readonly string[], options: Parameters<DriverContext['spawn']>[2] = {})
    : Promise<DriverProcess> => {
    const { signal, ...params } = options;
    const id = randomUUID();
    const vmLease: VmUseLease = await vmUse.acquire({ kind: background ? 'background' : 'login', id: 'spawn:' + id }, { start: !background, signal });
    const releaseVmLease = () => { vmLease.release(); };
    const io = channels(link, id, ['stdin', 'stdout', 'stderr']);
    const child = new EventEmitter() as ChildProcess;
    let resolve!: (result: Exit) => void;
    const exited = new Promise<Exit>(done => { resolve = done; });
    let finished = false;
    let emitted = false;
    let returned = false;
    let result: Exit | undefined;
    let stopping: Promise<void> | undefined;
    const stop: DriverProcess['stop'] = o => stopping ??= (async () => {
      if (!finished && link.state !== 'closed') await link.call('vm.stop', { id, graceMs: o?.graceMs });
      await exited;
    })();
    const abort = () => { void stop().catch(() => {}); };
    const emit = () => {
      if (emitted || !result) return;
      emitted = true;
      Object.assign(child, { exitCode: result.code, signalCode: result.signal });
      child.emit('exit', result.code, result.signal);
      child.emit('close', result.code, result.signal);
    };
    const finish = (value: Exit) => {
      if (finished) return;
      finished = true;
      releaseVmLease();
      off();
      state();
      signal?.removeEventListener('abort', abort);
      result = value;
      Object.assign(child, { exitCode: value.code, signalCode: value.signal });
      resolve(value);
      if (returned) setImmediate(emit);
    };
    const off = link.on('vm.exit.' + id, data => finish(data as Exit));
    const state = link.onState(status => {
      if (status === 'closed') finish({ code: -1, signal: null });
    });
    try {
      const { pid } = await link.call<{ pid: number }>('vm.spawn', {
        id, command, args, options: params, unset: Object.keys(params.env ?? {}).filter(k => params.env![k] === undefined),
      }, { signal });
      const [stdin, stdout, stderr] = ['stdin', 'stdout', 'stderr'].map(io.get);
      // This PID belongs to the guest. Never give a native host ChildProcess
      // the ability to signal an unrelated host process with the same PID.
      Object.assign(child, { pid, stdin, stdout, stderr, stdio: [stdin, stdout, stderr],
        spawnfile: command, spawnargs: [command, ...args], kill: () => {
          if (finished) return false;
          abort();
          return true;
        } });
      if (!finished) {
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
      }
      returned = true;
      if (finished) setImmediate(emit);
      return { child, pid, exited, stop };
    } catch (err) {
      releaseVmLease();
      io.destroy();
      off();
      state();
      throw missing('沙箱不支持进程转发', err);
    } finally { io.clear(); }
  };
}

/** Supply A1's connectSandbox to share its driver protocol and host authorization. */
export function withSandboxIO(connectDriver: ConnectDriver, vmUse: VmUseTracker) {
  return async (link: Link, host: HostServices, ref: AccountRef, install: GuestInstall, tracker: VmUseTracker = vmUse,
    grant?: SandboxHandle['grantSkillPort']) => ({
    ...await connectDriver(link, host, ref, install, tracker, grant),
    fetch: sandboxFetch(link),
    spawn: sandboxSpawn(link, tracker),
    backgroundSpawn: sandboxSpawn(link, tracker, true),
  });
}
