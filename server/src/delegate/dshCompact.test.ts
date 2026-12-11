import { type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CachePoint } from '@cosyee/shared';
import { dshAccountArgs } from '../accounts/dsh-env.js';
import { DSH_ACCOUNT_META_FILE } from '../accounts/dsh-status.js';
import type { Json } from '../transcript.js';
import { translateFlavor } from '../translate/acpRunner.js';
import type { AcpCompactContext } from './acpPool.js';
import { compactDshSession, dshAcpFlavor } from './dshAcp.js';
import {
  DSH_COMPACT_MIN_TOKENS,
  DSH_COMPACT_PATCH_FILE,
  DSH_COMPACT_RETAIN_RATIO,
  DSH_COMPACT_THRESHOLD_RATIO,
  DSH_CONTEXT_WINDOW,
  DSH_DEFAULT_CONTEXT_WINDOW,
  DSH_PATCH_FILE,
  DSH_RESERVED_OUTPUT,
  DSH_TEXT_ONLY_DISABLED_PLUGINS,
  DSH_TEXT_ONLY_PATCH_FILE,
  computeDshCompactRatios,
  renderDshCompactPatch,
  renderDshTextOnlyPatch,
  writeDshCompactPatch,
  writeDshPatch,
  writeDshTextOnlyPatch,
} from './dshPatch.js';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-dsh-compact-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

it('dsh 文本覆盖层关闭全套工具，委派继续使用原参数和补丁', () => {
  const account = { id: 'a', dir: tmp };
  const delegate = ['--profile', 'acp', '--patch', path.join(tmp, DSH_PATCH_FILE)];
  expect(dshAcpFlavor.spawnArgs?.(account)).toEqual(delegate);
  const original = fs.readFileSync(delegate[3]!, 'utf8');
  const textOnly = path.join(tmp, DSH_TEXT_ONLY_PATCH_FILE);
  expect(translateFlavor('dsh').spawnArgs?.(account)).toEqual([...delegate, '--patch', textOnly]);
  expect(writeDshTextOnlyPatch(tmp)).toBe(textOnly);
  const patch = fs.readFileSync(textOnly, 'utf8');
  expect(patch).toBe(renderDshTextOnlyPatch());
  expect(patch.match(/^- id: .+\n  disabled: true$/gm)).toEqual(
    DSH_TEXT_ONLY_DISABLED_PLUGINS.map((id) => `- id: ${id}\n  disabled: true`),
  );
  expect(DSH_TEXT_ONLY_DISABLED_PLUGINS).toHaveLength(31);
  expect(dshAcpFlavor.spawnArgs?.(account)).toEqual(delegate);
  expect(fs.readFileSync(delegate[3]!, 'utf8')).toBe(original);
});

interface RpcRequestMsg {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: Json;
}

interface FakeProcHandle {
  proc: ChildProcess;
  requests: RpcRequestMsg[];
  send: (msg: Json) => void;
  closeProc: (code?: number) => void;
}

function createFakeProc(pid: number, onRequest: (msg: RpcRequestMsg, handle: FakeProcHandle) => void): FakeProcHandle {
  const ee = new EventEmitter() as ChildProcess;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  Object.assign(ee, {
    pid,
    stdin,
    stdout,
    stderr,
    kill: vi.fn(() => {
      queueMicrotask(() => ee.emit('close', 1));
      return true;
    }),
  });

  const requests: RpcRequestMsg[] = [];
  const handle: FakeProcHandle = {
    proc: ee,
    requests,
    send: (msg) => {
      stdout.write(`${JSON.stringify(msg)}\n`);
    },
    closeProc: (code = 0) => {
      ee.emit('close', code);
    },
  };

  let buf = '';
  stdin.on('data', (chunk: Buffer | string) => {
    buf += chunk.toString();
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as RpcRequestMsg;
      if (msg.method && msg.id !== undefined) {
        requests.push(msg);
        onRequest(msg, handle);
      }
    }
  });

  return handle;
}

function makeCtx(
  accountDir: string,
  overrides: Partial<AcpCompactContext> = {},
): AcpCompactContext {
  const ac = new AbortController();
  return {
    sessionId: 'sess-compact-01',
    account: { id: 'acc-1', dir: accountDir, label: 'Test' },
    variant: '',
    cwd: path.join(tmp, 'workspace'),
    signal: ac.signal,
    request: vi.fn(),
    onSessionUpdate: vi.fn(() => () => {}),
    lastContextTokens: () => 12_710,
    closeSession: vi.fn(async () => {}),
    spawnSpecFor: (extraArgs = []) => ({
      command: process.execPath,
      args: ['/fake/dsh/lib/bin.js', ...dshAccountArgs(accountDir), ...extraArgs],
      env: { ...process.env, DSH_HOME: accountDir },
      verbatim: false,
    }),
    ...overrides,
  };
}

describe('dsh 临时压缩覆盖层与比例计算', () => {
  it('临时 patch 同时含 thresholdRatio 与 retainRatio，文件名独立不覆盖 cosyee.patch.yml，argv 顺序正常在前临时在后', () => {
    const dir = path.join(tmp, 'acct');
    fs.mkdirSync(dir);
    const normalPath = writeDshPatch(dir);
    const normalBefore = fs.readFileSync(normalPath, 'utf8');

    const ratios = { thresholdRatio: 0.010303, retainRatio: 0.001818 };
    const yaml = renderDshCompactPatch(ratios);
    expect(yaml).toContain('- id: compaction-basic');
    expect(yaml).toContain('thresholdRatio: 0.010303');
    expect(yaml).toContain('retainRatio: 0.001818');

    const compactPath = writeDshCompactPatch(dir, ratios);
    expect(path.basename(compactPath)).toBe(DSH_COMPACT_PATCH_FILE);
    expect(path.basename(compactPath)).not.toBe(DSH_PATCH_FILE);
    expect(fs.readFileSync(compactPath, 'utf8')).toBe(yaml);
    // 正常覆盖层未被改动
    expect(fs.readFileSync(normalPath, 'utf8')).toBe(normalBefore);

    const taggedPath = writeDshCompactPatch(dir, ratios, { tag: 'sess/1:2' });
    expect(path.basename(taggedPath)).toBe('cosyee.compact.sess12.patch.yml');

    const args = dshAccountArgs(dir, [compactPath]);
    const patchFlags: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--patch') patchFlags.push(args[i + 1]!);
    }
    expect(patchFlags).toEqual([normalPath, compactPath]);
  });

  it('比例计算边界：未知/极小会话返回 null；正常与大会话保证 retain < threshold 且触发点低于当前用量', () => {
    expect(computeDshCompactRatios(undefined)).toBeNull();
    expect(computeDshCompactRatios(0)).toBeNull();
    expect(computeDshCompactRatios(-100)).toBeNull();
    expect(computeDshCompactRatios(Number.NaN)).toBeNull();
    expect(computeDshCompactRatios(DSH_COMPACT_MIN_TOKENS - 1)).toBeNull();
    expect(computeDshCompactRatios(50_000, 0)).toBeNull();

    for (const used of [DSH_COMPACT_MIN_TOKENS, 12_710, 190_000]) {
      const r = computeDshCompactRatios(used)!;
      expect(r).not.toBeNull();
      expect(r.retainRatio).toBeGreaterThan(0);
      expect(r.retainRatio).toBeLessThan(r.thresholdRatio);
      expect(r.thresholdRatio).toBeLessThan(1);
      // 无论官方 1_048_576 还是目录外 1_000_000 窗口，触发点都低于当前用量
      expect(Math.floor(DSH_CONTEXT_WINDOW * r.thresholdRatio)).toBeLessThan(used);
      expect(Math.floor(DSH_DEFAULT_CONTEXT_WINDOW * r.thresholdRatio)).toBeLessThan(used);
      // 保留尾部约当前用量的 10-20%
      const retained = Math.floor((DSH_CONTEXT_WINDOW - DSH_RESERVED_OUTPUT) * r.retainRatio);
      expect(retained / used).toBeGreaterThan(0.1);
      expect(retained / used).toBeLessThan(0.2);
    }

    // 超大用量封顶在兜底比例内，仍保持 retainRatio < thresholdRatio
    const huge = computeDshCompactRatios(1_500_000)!;
    expect(huge).toEqual({ thresholdRatio: DSH_COMPACT_THRESHOLD_RATIO, retainRatio: DSH_COMPACT_RETAIN_RATIO });
    expect(huge.retainRatio).toBeLessThan(huge.thresholdRatio);
  });
});

describe('dsh compactSession 流程', () => {
  it('dshAcpFlavor 暴露 compactSession 钩子', () => {
    expect(typeof dshAcpFlavor.compactSession).toBe('function');
  });

  it('小会话与未知用量直接返回 ok:false，不释放原会话也不起子进程', async () => {
    const dir = path.join(tmp, 'acct');
    const spawn = vi.fn();
    const closeSmall = vi.fn(async () => {});
    const resSmall = await compactDshSession(
      makeCtx(dir, { lastContextTokens: () => 2_000, closeSession: closeSmall }),
      { spawn: spawn as any },
    );
    expect(resSmall).toMatchObject({ ok: false, before: 2_000 });
    expect(closeSmall).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();

    const closeUnknown = vi.fn(async () => {});
    const resUnknown = await compactDshSession(
      makeCtx(dir, { lastContextTokens: () => undefined, closeSession: closeUnknown }),
      { spawn: spawn as any },
    );
    expect(resUnknown).toMatchObject({ ok: false });
    expect(closeUnknown).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('完整成功流程：closeSession 先于 spawn、argv 正常 patch 在前临时在后、resume cwd 一致、prompt 后用量回落 ok:true、上报账本用量并丢弃回答、session/close 后清理临时文件', async () => {
    const dir = path.join(tmp, 'acct');
    fs.mkdirSync(dir);
    const normalPath = writeDshPatch(dir);
    const order: string[] = [];
    let spawnedArgs: string[] = [];
    let spawnedCwd = '';
    let tempPatchDuringRun = '';
    let handle!: FakeProcHandle;

    const kill = vi.fn((_pid: number) => {
      order.push('kill');
      handle.closeProc(0);
    });
    const onUsage = vi.fn((_pt: CachePoint, _win: number | null) => {});
    const onUpdate = vi.fn();

    const closeSession = vi.fn(async () => {
      order.push('closeSession:start');
      await new Promise((r) => setTimeout(r, 15));
      order.push('closeSession:done');
    });

    const spawn = vi.fn((_cmd: string, args: string[], opts: { cwd?: string }) => {
      order.push('spawn');
      spawnedArgs = args;
      spawnedCwd = opts.cwd ?? '';
      const patches: string[] = [];
      for (let i = 0; i < args.length; i++) if (args[i] === '--patch') patches.push(args[i + 1]!);
      tempPatchDuringRun = patches[1] ?? '';
      // spawn 时临时 patch 存在且内容含两比例
      expect(fs.existsSync(tempPatchDuringRun)).toBe(true);
      const patchText = fs.readFileSync(tempPatchDuringRun, 'utf8');
      expect(patchText).toContain('thresholdRatio:');
      expect(patchText).toContain('retainRatio:');

      handle = createFakeProc(43210, (msg, h) => {
        order.push(`rpc:${msg.method}`);
        if (msg.method === 'initialize') {
          h.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/resume') {
          // 模拟 resume 回放旧用量（不该记入本次压缩账本）
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'sess-compact-01', update: { sessionUpdate: 'usage_update', used: 12_710, size: 1_048_576 } },
          });
          h.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              configOptions: [
                {
                  id: 'model',
                  category: 'model',
                  currentValue: '["deepseek-official","deepseek-v4-flash"]',
                  options: [{ value: '["deepseek-official","deepseek-v4-flash"]', name: 'Flash' }],
                },
              ],
            },
          });
        } else if (msg.method === 'session/prompt') {
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-compact-01',
              update: { sessionUpdate: 'agent_message_chunk', messageId: 'm-compact-1', content: { type: 'text', text: 'OK!' } },
            },
          });
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'sess-compact-01', update: { sessionUpdate: 'usage_update', used: 4_828, size: 1_048_576 } },
          });
          h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (msg.method === 'session/close') {
          h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        }
      });
      return handle.proc;
    });

    const cwd = path.join(tmp, 'my-proj');
    const res = await compactDshSession(
      makeCtx(dir, { cwd, closeSession, onUsage, onUpdate }),
      { spawn: spawn as any, kill, settleMs: 10 },
    );

    expect(res).toEqual({ ok: true, before: 12_710, after: 4_828 });
    // closeSession 必须完成于 spawn 之前
    expect(order.indexOf('closeSession:done')).toBeLessThan(order.indexOf('spawn'));
    expect(order.slice(order.indexOf('spawn'))).toEqual([
      'spawn',
      'rpc:initialize',
      'rpc:session/resume',
      'rpc:session/prompt',
      'rpc:session/close',
      'kill',
    ]);
    // argv 顺序：正常 patch 在前，临时 patch 在后
    const patches = spawnedArgs.reduce<string[]>((acc, a, i) => (a === '--patch' ? [...acc, spawnedArgs[i + 1]!] : acc), []);
    expect(patches).toEqual([normalPath, tempPatchDuringRun]);
    expect(spawnedCwd).toBe(cwd);

    // resume 参数与原会话 cwd 一致，且不是 subagent
    const resumeReq = handle.requests.find((r) => r.method === 'session/resume')!;
    expect(resumeReq.params).toEqual({ sessionId: 'sess-compact-01', cwd, mcpServers: [] });
    const promptReq = handle.requests.find((r) => r.method === 'session/prompt')!;
    expect(promptReq.params).toEqual({ sessionId: 'sess-compact-01', prompt: [{ type: 'text', text: 'ok' }] });

    // 上报了 prompt 期间的用量（不含 resume 回放），且极短 prompt 的回答被丢弃
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage.mock.calls[0]![0]).toMatchObject({ id: 'dsh:m-compact-1', input: 4_828, model: 'deepseek-v4-flash' });
    expect(onUsage.mock.calls[0]![1]).toBe(1_048_576);
    expect(onUpdate).not.toHaveBeenCalled();

    // 临时 patch 已清理，正常 patch 仍在
    expect(fs.existsSync(tempPatchDuringRun)).toBe(false);
    expect(fs.existsSync(normalPath)).toBe(true);
    expect(kill).toHaveBeenCalledWith(43210);
  });

  it('收到 compaction 事件即使没有 usage_update 也识别为 ok:true', async () => {
    const dir = path.join(tmp, 'acct');
    let handle!: FakeProcHandle;
    const kill = vi.fn(() => handle.closeProc(0));
    const spawn = vi.fn(() => {
      handle = createFakeProc(50001, (msg, h) => {
        if (msg.method === 'initialize') h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/resume') h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/prompt') {
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'sess-compact-01', update: { sessionUpdate: 'compaction_completed', tokensAfter: 5_100 } },
          });
          h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (msg.method === 'session/close') h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      });
      return handle.proc;
    });

    const res = await compactDshSession(makeCtx(dir), { spawn: spawn as any, kill, settleMs: 10 });
    expect(res).toEqual({ ok: true, before: 12_710, after: 5_100 });
  });

  it('prompt 后用量未回落返回 ok:false', async () => {
    const dir = path.join(tmp, 'acct');
    let handle!: FakeProcHandle;
    const kill = vi.fn(() => handle.closeProc(0));
    const spawn = vi.fn(() => {
      handle = createFakeProc(50002, (msg, h) => {
        if (msg.method === 'initialize') h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/resume') h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/prompt') {
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'sess-compact-01', update: { sessionUpdate: 'usage_update', used: 13_000, size: 1_048_576 } },
          });
          h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (msg.method === 'session/close') h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      });
      return handle.proc;
    });

    const res = await compactDshSession(makeCtx(dir), { spawn: spawn as any, kill, settleMs: 10 });
    expect(res).toMatchObject({ ok: false, before: 12_710, after: 13_000 });
  });

  it('session/resume 报会话写锁错误（SessionAlreadyOwnedError）返回 ok:false 且清理进程与临时文件', async () => {
    const dir = path.join(tmp, 'acct');
    let handle!: FakeProcHandle;
    let tempPatch = '';
    const kill = vi.fn(() => handle.closeProc(0));
    const spawn = vi.fn((_cmd: string, args: string[]) => {
      const patches = args.reduce<string[]>((acc, a, i) => (a === '--patch' ? [...acc, args[i + 1]!] : acc), []);
      tempPatch = patches[1] ?? '';
      handle = createFakeProc(50003, (msg, h) => {
        if (msg.method === 'initialize') h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/resume') {
          h.send({
            jsonrpc: '2.0',
            id: msg.id,
            error: {
              code: -32000,
              message: 'SessionAlreadyOwnedError: session sess-compact-01 is already owned by an active write handle',
            },
          });
        }
      });
      return handle.proc;
    });

    const res = await compactDshSession(makeCtx(dir), { spawn: spawn as any, kill });
    expect(res.ok).toBe(false);
    expect(res.before).toBe(12_710);
    expect(res.detail).toMatch(/already owned by an active write handle/);
    expect(kill).toHaveBeenCalledWith(50003);
    expect(fs.existsSync(tempPatch)).toBe(false);
  });

  it('取消时立即杀临时子进程并抛出 AbortError，清理临时文件', async () => {
    const dir = path.join(tmp, 'acct');
    const ac = new AbortController();
    let handle!: FakeProcHandle;
    let tempPatch = '';
    const kill = vi.fn(() => handle.closeProc(1));
    const spawn = vi.fn((_cmd: string, args: string[]) => {
      const patches = args.reduce<string[]>((acc, a, i) => (a === '--patch' ? [...acc, args[i + 1]!] : acc), []);
      tempPatch = patches[1] ?? '';
      handle = createFakeProc(50004, (msg, h) => {
        if (msg.method === 'initialize') h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/resume') h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/prompt') {
          // 模拟正在压缩时宿主取消
          setTimeout(() => ac.abort(), 15);
        }
      });
      return handle.proc;
    });

    await expect(
      compactDshSession(makeCtx(dir, { signal: ac.signal }), { spawn: spawn as any, kill }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(kill).toHaveBeenCalledWith(50004);
    expect(fs.existsSync(tempPatch)).toBe(false);
  });

  it('账号指向本机 CodeBuddy 网关时，临时压缩比例按网关模型目录 contextWindow（1_000_000）计算', async () => {
    const dir = path.join(tmp, 'acct-gw');
    fs.mkdirSync(dir);
    fs.writeFileSync(
      path.join(dir, DSH_ACCOUNT_META_FILE),
      JSON.stringify({ method: 'apiKey', baseUrl: 'http://127.0.0.1:8787/codebuddy/v1' }),
    );
    let handle!: FakeProcHandle;
    let tempPatchContent = '';
    const kill = vi.fn(() => handle.closeProc(0));
    const spawn = vi.fn((_cmd: string, args: string[]) => {
      const patches = args.reduce<string[]>((acc, a, i) => (a === '--patch' ? [...acc, args[i + 1]!] : acc), []);
      tempPatchContent = fs.readFileSync(patches[1]!, 'utf8');
      handle = createFakeProc(50005, (msg, h) => {
        if (msg.method === 'initialize') h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/resume') h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/prompt') {
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'sess-compact-01', update: { sessionUpdate: 'usage_update', used: 42_000, size: 1_000_000 } },
          });
          h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (msg.method === 'session/close') h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      });
      return handle.proc;
    });

    const res = await compactDshSession(
      makeCtx(dir, { lastContextTokens: () => 190_000 }),
      { spawn: spawn as any, kill, settleMs: 10 },
    );
    expect(res).toEqual({ ok: true, before: 190_000, after: 42_000 });
    // 按 1_000_000 窗口：0.85 * 190_000 / 1_000_000 = 0.1615，0.15 * 190_000 / 1_000_000 = 0.0285
    expect(tempPatchContent).toContain('thresholdRatio: 0.1615');
    expect(tempPatchContent).toContain('retainRatio: 0.0285');
  });
});
