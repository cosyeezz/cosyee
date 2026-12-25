import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PiRpcProcess } from './piRpc.js';

type Obj = Record<string, any>;

const ok = (cmd: Obj, data?: unknown) => ({
  type: 'response',
  id: cmd.id,
  command: cmd.type,
  success: true,
  ...(data !== undefined ? { data } : {}),
});

function fakePi(handler: (cmd: Obj, send: (o: Obj) => void, proc: any) => void) {
  const spawned: { args: string[]; env: NodeJS.ProcessEnv; cwd: string; proc: any }[] = [];
  const spawn = vi.fn((_command: string, args: string[], opts: any) => {
    const ee = new EventEmitter() as any;
    ee.stdin = new PassThrough();
    ee.stdout = new PassThrough();
    ee.stderr = new PassThrough();
    ee.pid = 1000 + spawned.length;
    ee.exitCode = null;
    ee.exit = (code = 0) => {
      if (ee.exitCode !== null) return;
      ee.exitCode = code;
      ee.emit('exit', code, null);
      if (!ee.delayClose) ee.emit('close', code, null);
    };
    const send = (o: Obj) => {
      if (ee.exitCode === null) ee.stdout.write(`${JSON.stringify(o)}\n`);
    };
    let buf = '';
    ee.stdin.setEncoding('utf8');
    ee.stdin.on('data', (d: string) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        handler(JSON.parse(line) as Obj, send, ee);
      }
    });
    spawned.push({ args, env: opts.env, cwd: opts.cwd, proc: ee });
    return ee;
  });
  const kill = vi.fn((pid: number) => {
    const s = spawned.find((x) => x.proc.pid === pid);
    s?.proc.exit(1);
  });
  return { spawn: spawn as any, kill, spawned };
}

class LifecycleChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill = vi.fn();
  pid: number | undefined = 12345;
  close() { this.emit('close', 0, null); }
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-pi-rpc-'));
});
afterEach(() => {
  expect(path.dirname(tmp)).toBe(os.tmpdir());
  expect(path.basename(tmp)).toMatch(/^cosyee-pi-rpc-/);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('PiRpcProcess', () => {
  it('响应按 id 配对；扩展 UI 请求自动取消；退出时挂起的请求失败', async () => {
    const seen: Obj[] = [];
    const f = fakePi((cmd, send) => {
      seen.push(cmd);
      if (cmd.type === 'get_state') {
        send({ type: 'extension_ui_request', id: 'ui1', method: 'confirm' });
        send({ type: 'some_event', x: 1 });
        send(ok(cmd, { a: 1 }));
      }
    });
    const events: Obj[] = [];
    const p = new PiRpcProcess(
      { command: 'pi', args: [], verbatim: false, cwd: tmp, env: {} },
      { spawn: f.spawn, kill: f.kill, onEvent: (e) => events.push(e) },
    );
    const r = await p.request('get_state');
    expect(r).toEqual({ success: true, data: { a: 1 } });
    expect(events).toEqual([{ type: 'some_event', x: 1 }]);
    await vi.waitFor(() =>
      expect(seen.some((c) => c.type === 'extension_ui_response' && c.id === 'ui1' && c.cancelled === true)).toBe(true),
    );
    const pending = p.request('prompt', {}, 0);
    f.spawned[0]!.proc.stderr.write('bye\n');
    await new Promise((r2) => setTimeout(r2, 5));
    f.spawned[0]!.proc.exit(2);
    await expect(pending).rejects.toThrow('Pi 进程退出（2）：bye');
    expect(p.alive).toBe(false);
    await expect(p.request('get_state')).rejects.toThrow();
    p.dispose();
  });

  it('请求超时', async () => {
    const f = fakePi(() => {});
    const p = new PiRpcProcess({ command: 'pi', args: [], verbatim: false, cwd: tmp, env: {} }, { spawn: f.spawn, kill: f.kill });
    await expect(p.request('get_state', {}, 20)).rejects.toThrow('Pi 没有响应 get_state');
    p.dispose();
    expect(f.kill).toHaveBeenCalledTimes(1);
    p.dispose();
    expect(f.kill).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('Pi RPC 无 pid=%s，error 和 exit 不代替已有进程的 close', async (missing) => {
    const child = new LifecycleChild();
    if (missing) child.pid = undefined;
    const onExit = vi.fn();
    const proc = new PiRpcProcess(
      { cwd: tmp, env: {}, command: 'fake', args: [], verbatim: false },
      { spawn: (() => child) as any, kill: vi.fn() },
    );
    void proc.exited.then(onExit);
    const request = proc.request('get_state');
    child.emit('error', Error('fake'));
    await expect(request).rejects.toThrow();
    child.emit('exit', 1);
    await tick();
    expect(onExit).toHaveBeenCalledTimes(missing ? 1 : 0);
    expect(proc.alive).toBe(!missing);
    child.close();
    await proc.exited;
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it.each([[2, null], [null, 'SIGTERM']] as const)('Pi exit(%s,%s) 立即报告原因，close 才释放', async (code, signal) => {
    const child = new LifecycleChild();
    const onExit = vi.fn();
    const proc = new PiRpcProcess(
      { cwd: tmp, env: {}, command: 'fake', args: [], verbatim: false },
      { spawn: (() => child) as any, kill: vi.fn() },
    );
    void proc.exited.then(onExit);
    const pending = proc.request('prompt', {}, 0);
    expect(proc.exitMessage()).toContain('（?）');
    child.emit('exit', code, signal);
    const reason = `（${code ?? signal}）`;
    await expect(pending).rejects.toThrow(reason);
    await expect(proc.request('get_state')).rejects.toThrow(reason);
    expect(proc.alive).toBe(true);
    expect(onExit).not.toHaveBeenCalled();
    child.emit('close', code, signal);
    await proc.exited;
    expect(proc.alive).toBe(false);
    expect(onExit).toHaveBeenCalledOnce();
  });
});
