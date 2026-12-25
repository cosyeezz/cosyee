import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineEvent, SessionConfig, ToolCallRecord } from '@cosyee/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunnerHooks } from '../../claude/runnerTypes.js';
import { EvolveService, isWaitTool } from '../../evolve/service.js';
import type { DriverEvent } from '../contract.js';
import { fakeAdapter } from '../runtime/fake-adapter.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { createSessionEvolveMonitor } from './evolveMonitor.js';
import { createV2MainEngine } from './mainEngine.js';

const SESSION_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

let tmp: string;
let now: number;
let evolve: EvolveService;
const disposers: Array<() => Promise<void>> = [];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-v2-evolve-'));
  now = 1_000_000;
  evolve = new EvolveService({
    dataHome: tmp,
    sourceMode: () => false,
    broadcast: () => {},
    now: () => now,
  });
});

afterEach(async () => {
  for (const fn of disposers.splice(0)) await fn();
  await evolve.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function readCalls(sessionId = SESSION_ID): ToolCallRecord[] {
  const file = path.join(tmp, 'monitor', `${sessionId}.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as ToolCallRecord)
    .filter((r) => r.kind === 'call');
}

async function until(check: () => boolean) {
  for (let i = 0; i < 300 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
}

function setupMain(engine: 'claude' | 'codex' = 'claude', sessionId = SESSION_ID) {
  const base = fakeAdapter('local', true);
  let emitDriver: ((e: DriverEvent) => void) | undefined;
  const adapter = {
    ...base.adapter,
    type: engine,
    async accounts() {
      return (await base.adapter.accounts()).map((a) => ({ ...a, ref: { ...a.ref, type: engine } }));
    },
    async createDriver(ctx: Parameters<typeof base.adapter.createDriver>[0]) {
      const driver = await base.adapter.createDriver(ctx);
      const start = driver.start;
      driver.start = async (spec, emit) => {
        emitDriver = emit;
        return start(spec, emit);
      };
      return driver;
    },
  };
  const registry = createHostTestRegistry([adapter], {
    database: path.join(tmp, `engine-${randomUUID()}.sqlite`),
  });
  const config: SessionConfig = { model: 'one', effort: 'low' };
  const hooks: RunnerHooks = {
    onEvent() {},
    onStatus() {},
    onSettings() {},
    onTurnEnd() {},
    onExit() {},
  };
  const main = createV2MainEngine({
    engine,
    accountId: 'a',
    init: { sessionId, cwd: base.cwd, isNew: true, config, hooks, evolve, now: () => now },
    open: async () => (await registry.get(engine)).open({ sessionId, cwd: base.cwd }),
    nativeId: () => undefined,
  });
  disposers.push(async () => {
    main.kill();
    await main.whenClosed();
    await registry.dispose();
  });
  return { base, main, config, emit: (e: DriverEvent) => emitDriver!(e) };
}

describe('新引擎主会话 evolve 监控（对应 runner.evolve.test.ts）', () => {
  it('未知工具输入和错误正文不进入监控，后台等待判定保留', () => {
    const mon = createSessionEvolveMonitor({ monitor: evolve.monitor, sessionId: SESSION_ID, backend: 'claude', now: () => now });
    const frame = (type: string, content: unknown[]) => mon.onEvent({ v: 1, sessionId: SESSION_ID, epoch: 'e',
      seq: type === 'user' ? 2 : 1, ts: now, kind: 'message', data: { type, message: { content } } });
    frame('assistant', [
      { type: 'tool_use', id: 'u', name: 'Unknown', input: { body: 'private-input' } },
      { type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'private-command', run_in_background: true } },
    ]);
    const running = evolve.monitor.running();
    expect(JSON.stringify(running)).not.toContain('private-');
    expect(isWaitTool('Bash', running.find(c => c.id === 'b')!.summary)).toBe(true);
    frame('user', ['u', 'b'].map(tool_use_id => ({ type: 'tool_result', tool_use_id, is_error: true, content: 'private-result' })));
    expect(readCalls()).toHaveLength(2);
    expect(JSON.stringify(readCalls())).not.toContain('private-');
  });

  it('记录 tool_use 开始与 tool_result 的 ok / error 结束与耗时（多段错误只报类别）', async () => {
    const { base, main, config, emit } = setupMain('claude');
    base.script([{ kind: 'gate', id: 'g' }, { kind: 'text', text: 'done' }]);
    main.send('hello', config, 'm-1');
    await until(() => main.status === 'running');

    emit({
      kind: 'message',
      data: {
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'F:/Cosyee/a.ts', offset: 1, limit: 100 } },
            { type: 'tool_use', id: 'tu_2', name: 'Bash', input: { command: 'exit 1' } },
            { type: 'tool_use', id: 'tu_3', name: 'Grep', input: { pattern: 'needle' } },
          ],
        },
      },
    });
    await until(() => evolve.monitor.running().length === 3);
    expect(evolve.monitor.running().map((c) => [c.id, c.scope, c.backend, c.tool, c.summary])).toEqual([
      ['tu_1', 'main', 'claude', 'Read', 'offset=1 limit=100'],
      ['tu_2', 'main', 'claude', 'Bash', ''],
      ['tu_3', 'main', 'claude', 'Grep', ''],
    ]);

    now += 120;
    emit({
      kind: 'message',
      data: {
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu_1', content: 'file body' },
            { type: 'tool_result', tool_use_id: 'tu_2', is_error: true, content: 'Command failed with exit code 1' },
            {
              type: 'tool_result',
              tool_use_id: 'tu_3',
              is_error: true,
              content: [{ type: 'text', text: 'bad regex' }, { type: 'text', text: 'at col 3' }],
            },
          ],
        },
      },
    });
    await until(() => evolve.monitor.running().length === 0);
    base.release('g');
    await until(() => main.status === 'idle');

    expect(readCalls()).toMatchObject([
      { id: 'tu_1', sessionId: SESSION_ID, scope: 'main', backend: 'claude', tool: 'Read', status: 'ok', durationMs: 120 },
      {
        id: 'tu_2',
        sessionId: SESSION_ID,
        scope: 'main',
        backend: 'claude',
        tool: 'Bash',
        status: 'error',
        durationMs: 120,
        error: 'tool_error',
      },
      {
        id: 'tu_3',
        sessionId: SESSION_ID,
        scope: 'main',
        backend: 'claude',
        tool: 'Grep',
        status: 'error',
        durationMs: 120,
        error: 'tool_error',
      },
    ]);
  });

  it('同一 tool_use_id 重复出现、isReplay 或 snapshot 回放不重复 start', () => {
    const mon = createSessionEvolveMonitor({
      monitor: evolve.monitor,
      sessionId: SESSION_ID,
      backend: 'codex',
      now: () => now,
    });
    const mkMsg = (seq: number, data: unknown): EngineEvent => ({
      v: 1,
      sessionId: SESSION_ID,
      epoch: 'e1',
      seq,
      ts: now,
      kind: 'message',
      data,
    });

    // snapshot 回放事件不报
    mon.onEvent({
      v: 1,
      sessionId: SESSION_ID,
      epoch: 'e1',
      seq: 1,
      ts: now,
      kind: 'snapshot',
      data: {
        state: {} as never,
        turnMessages: [
          { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu_snap', name: 'Bash', input: { command: 'ls' } }] } },
        ],
      },
    });
    expect(evolve.monitor.running()).toEqual([]);

    const frame = {
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu_dup', name: 'Bash', input: { command: 'echo hi' } }] },
    };
    mon.onEvent(mkMsg(2, frame));
    now += 50;
    mon.onEvent(mkMsg(3, frame));
    now += 50;
    mon.onEvent(mkMsg(4, {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_dup', content: 'hi' }] },
    }));
    // 结束后再次收到同一 tool_use 或 isReplay 帧均不得 start
    mon.onEvent(mkMsg(5, frame));
    mon.onEvent(mkMsg(6, {
      type: 'assistant',
      isReplay: true,
      message: { content: [{ type: 'tool_use', id: 'tu_replay', name: 'Bash', input: { command: 'echo old' } }] },
    }));

    expect(evolve.monitor.running()).toEqual([]);
    const calls = readCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ id: 'tu_dup', backend: 'codex', durationMs: 100, status: 'ok' });
  });

  it('本轮结束 / 中断 / 进程退出时只取消 main scope 的未结束调用，不影响同会话的委派调用', async () => {
    evolve.monitor.start({
      id: 'del_open',
      sessionId: SESSION_ID,
      scope: 'delegate',
      jobId: 'job_1',
      backend: 'codex',
      tool: 'Bash',
      summary: 'npm test',
      startedAt: now,
    });

    // 1) 本轮正常结束（turn.end）
    const s1 = setupMain('claude', SESSION_ID);
    s1.base.script([{ kind: 'gate', id: 'g1' }, { kind: 'text', text: 'ok' }]);
    s1.main.send('t1', s1.config, 'm-1');
    await until(() => s1.main.status === 'running');
    s1.emit({
      kind: 'message',
      data: { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'main_turn_end', name: 'Bash', input: { command: 'sleep 1' } }] } },
    });
    await until(() => evolve.monitor.running().some((c) => c.id === 'main_turn_end'));
    now += 30;
    s1.base.release('g1');
    await until(() => s1.main.status === 'idle');
    expect(evolve.monitor.running().map((c) => c.id)).toEqual(['del_open']);

    // 2) 中断（interrupt）
    s1.base.script([{ kind: 'gate', id: 'g2' }, { kind: 'text', text: 'ok' }]);
    s1.main.send('t2', s1.config, 'm-2');
    await until(() => s1.main.status === 'running');
    s1.emit({
      kind: 'message',
      data: { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'main_interrupt', name: 'Bash', input: { command: 'sleep 2' } }] } },
    });
    await until(() => evolve.monitor.running().some((c) => c.id === 'main_interrupt'));
    now += 40;
    s1.main.interrupt();
    await until(() => !evolve.monitor.running().some((c) => c.id === 'main_interrupt'));
    expect(evolve.monitor.running().map((c) => c.id)).toEqual(['del_open']);
    s1.base.release('g2');
    await until(() => s1.main.status === 'idle');

    // 3) 进程退出（crash / closed）
    s1.base.script([{ kind: 'gate', id: 'g3' }, { kind: 'crash' }]);
    s1.main.send('t3', s1.config, 'm-3');
    await until(() => s1.main.status === 'running');
    s1.emit({
      kind: 'message',
      data: { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'main_exit', name: 'Read', input: { file_path: 'x.ts' } }] } },
    });
    await until(() => evolve.monitor.running().some((c) => c.id === 'main_exit'));
    now += 50;
    s1.base.release('g3');
    await until(() => s1.main.exited);
    expect(evolve.monitor.running().map((c) => c.id)).toEqual(['del_open']);

    expect(readCalls()).toMatchObject([
      { id: 'main_turn_end', scope: 'main', status: 'cancelled' },
      { id: 'main_interrupt', scope: 'main', status: 'cancelled' },
      { id: 'main_exit', scope: 'main', status: 'cancelled' },
    ]);
  });

  it('运行中关闭 evolve 开关后，不再写入监控记录', async () => {
    const { base, main, config, emit } = setupMain('claude');
    base.script([{ kind: 'gate', id: 'g' }, { kind: 'text', text: 'ok' }]);
    main.send('hello', config, 'm-off');
    await until(() => main.status === 'running');

    evolve.setEnabled(false);
    emit({
      kind: 'message',
      data: { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu_after_off', name: 'Read', input: { file_path: 'a.ts' } }] } },
    });
    emit({
      kind: 'message',
      data: { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_after_off', content: 'ok' }] } },
    });
    base.release('g');
    await until(() => main.status === 'idle');
    expect(readCalls()).toEqual([]);
  });
});
