import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { WindowHelper, type WinHelperEvent } from './winHelper.js';

function createFakeProc() {
  const proc = new EventEmitter() as ChildProcess & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    killed: boolean;
    kill: () => boolean;
  };
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  (proc as unknown as { exitCode: number | null }).exitCode = null;
  proc.kill = () => {
    proc.killed = true;
    (proc as unknown as { exitCode: number | null }).exitCode = 0;
    proc.emit('exit', 0, null);
    return true;
  };
  return proc;
}

describe('WindowHelper', () => {
  it('按 ASCII JSON 行协议收发请求响应并派发 minimized/mainClosed/stoleFocus 事件', async () => {
    const proc = createFakeProc();
    const sent: Array<Record<string, unknown>> = [];
    proc.stdin.on('data', (chunk) => {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const req = JSON.parse(line) as Record<string, unknown>;
        sent.push(req);
        if (req.cmd === 'manage') {
          proc.stdout.write(JSON.stringify({ id: req.id, ok: true, pid: 4242, mainHwnd: 1001, hideFailures: [] }) + '\n');
        } else if (req.cmd === 'state') {
          proc.stdout.write(JSON.stringify({ id: req.id, ok: true, pid: 4242, mode: 'background', mainHwnd: 1001, fgHwnd: 99, windows: [], showEvents: [] }) + '\n');
        } else if (req.cmd === 'hide') {
          proc.stdout.write(JSON.stringify({ id: req.id, ok: true, hideFailures: [], fgHwnd: 99, elapsedMs: 5 }) + '\n');
        } else if (req.cmd === 'front') {
          proc.stdout.write(JSON.stringify({ id: req.id, ok: true, hwnd: 1001, fgHwnd: 1001, foregroundOk: true, attempts: [], elapsedMs: 8 }) + '\n');
        } else if (req.cmd === 'exclude') {
          proc.stdout.write(JSON.stringify({ id: req.id, ok: true, hwnd: 2002 }) + '\n');
        }
      }
    });

    const helper = new WindowHelper({
      scriptPath: 'C:/fake/win-window.ps1',
      spawner: () => proc,
    });

    const events: WinHelperEvent[] = [];
    helper.onEvent((ev) => events.push(ev));

    const m = await helper.manage(4242);
    expect(m.mainHwnd).toBe(1001);

    await helper.hide(4242);
    const st = await helper.state(4242);
    expect(st.mode).toBe('background');
    expect(st.mainHwnd).toBe(1001);

    await helper.front(4242);
    await helper.exclude(2002, 4242);

    proc.stdout.write(JSON.stringify({ event: 'minimized', pid: 4242, hwnd: 1001 }) + '\n');
    proc.stdout.write(JSON.stringify({ event: 'mainClosed', pid: 4242, hwnd: 1001 }) + '\n');
    proc.stdout.write(JSON.stringify({ event: 'stoleFocus', pid: 4242, hwnd: 1001, previous: 99, foreground: 1001, restored: true, elapsedMs: 4 }) + '\n');
    await new Promise((r) => setTimeout(r, 20));

    expect(events).toEqual([
      { event: 'minimized', pid: 4242, hwnd: 1001 },
      { event: 'mainClosed', pid: 4242, hwnd: 1001 },
      { event: 'stoleFocus', pid: 4242, hwnd: 1001, previous: 99, foreground: 1001, restored: true, elapsedMs: 4 },
    ]);
    expect(sent.map((x) => x.cmd)).toEqual(['manage', 'hide', 'state', 'front', 'exclude']);
    helper.dispose();
  });

  it('front 支持 allowExcluded 选项且保持旧调用兼容，并派发 revealedClosed 事件', async () => {
    const proc = createFakeProc();
    const sent: Array<Record<string, unknown>> = [];
    proc.stdin.on('data', (chunk) => {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const req = JSON.parse(line) as Record<string, unknown>;
        sent.push(req);
        if (req.cmd === 'manage') {
          proc.stdout.write(JSON.stringify({ id: req.id, ok: true, pid: 4242, mainHwnd: 1001, hideFailures: [] }) + '\n');
        } else if (req.cmd === 'front') {
          const h = typeof req.hwnd === 'number' ? req.hwnd : 1001;
          proc.stdout.write(JSON.stringify({ id: req.id, ok: true, hwnd: h, fgHwnd: h, foregroundOk: true, attempts: [], elapsedMs: 6 }) + '\n');
        } else if (req.cmd === 'state') {
          proc.stdout.write(JSON.stringify({ id: req.id, ok: true, pid: 4242, mode: 'foreground', mainHwnd: 1001, revealedHwnd: 2002, fgHwnd: 2002, windows: [], showEvents: [] }) + '\n');
        }
      }
    });

    const helper = new WindowHelper({ scriptPath: 'C:/fake/win-window.ps1', spawner: () => proc });
    const events: WinHelperEvent[] = [];
    helper.onEvent((ev) => events.push(ev));

    await helper.manage(4242);
    await helper.front(4242, 1001);
    await helper.front(4242, 2002, { allowExcluded: true });
    const st = await helper.state(4242);
    expect(st.revealedHwnd).toBe(2002);

    proc.stdout.write(JSON.stringify({ event: 'revealedClosed', pid: 4242, hwnd: 2002 }) + '\n');
    await new Promise((r) => setTimeout(r, 20));

    expect(sent[1]).toMatchObject({ cmd: 'front', pid: 4242, hwnd: 1001 });
    expect('allowExcluded' in sent[1]!).toBe(false);
    expect(sent[2]).toMatchObject({ cmd: 'front', pid: 4242, hwnd: 2002, allowExcluded: true });
    expect(events).toEqual([{ event: 'revealedClosed', pid: 4242, hwnd: 2002 }]);
    helper.dispose();
  });

  it('切换管理新 Chrome PID 或并发 manage 时自动重建助手，不报 one Chrome pid per helper', async () => {
    let spawned = 0;
    const spawner = () => {
      spawned++;
      const proc = createFakeProc();
      let boundPid = 0;
      proc.stdin.on('data', (chunk) => {
        for (const line of String(chunk).split('\n').filter(Boolean)) {
          const req = JSON.parse(line) as Record<string, unknown>;
          if (req.cmd === 'manage') {
            const p = Number(req.pid);
            if (boundPid !== 0 && boundPid !== p) {
              proc.stdout.write(JSON.stringify({ id: req.id, ok: false, error: 'one Chrome pid per helper' }) + '\n');
            } else {
              boundPid = p;
              proc.stdout.write(JSON.stringify({ id: req.id, ok: true, pid: p, mainHwnd: p + 10, hideFailures: [] }) + '\n');
            }
          } else if (req.cmd === 'quit') {
            proc.stdout.write(JSON.stringify({ id: req.id, ok: true }) + '\n');
            proc.kill();
          }
        }
      });
      return proc;
    };

    const helper = new WindowHelper({ scriptPath: 'C:/fake/win-window.ps1', spawner });
    const [m1, m2] = await Promise.all([helper.manage(1001), helper.manage(2002)]);
    expect(m1.pid).toBe(1001);
    expect(m2.pid).toBe(2002);
    expect(spawned).toBe(2);

    // 即使后端意外返回 one Chrome pid per helper，也会销毁旧助手并重试一次
    const m3 = await helper.manage(3003);
    expect(m3.pid).toBe(3003);
    expect(spawned).toBe(3);
    helper.dispose();
  });
});
