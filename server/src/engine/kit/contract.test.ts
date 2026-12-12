import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Runner, SHUTDOWN_PROMPT_DENY_MESSAGE } from '../../claude/runner.js';
import type { EngineHooks } from '../types.js';
import { EngineCore } from './core.js';

const config = { model: 'haiku', effort: 'low' } as const;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

function fixture() {
  const events: unknown[][] = [];
  const hooks = new Proxy({} as EngineHooks, {
    get: (_, key) => (...args: unknown[]) => events.push([key, ...structuredClone(args)]),
  });
  return {
    events,
    init: {
      sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', config, hooks,
      promptCountdown: () => ({ planSeconds: 10, intentSeconds: 10 }),
    },
  };
}

function pair() {
  const cc = fixture();
  const kit = fixture();
  const runner = new Runner({ ...cc.init, cwd: process.cwd(), isNew: true });
  const responses: unknown[] = [];
  // 与 runner.evolve.test 一样挂假进程。控制请求模拟 CLI 回包，不比较协议帧。
  Object.assign(runner, { proc: { stdin: {
    writable: true, destroyed: false, end() {},
    write(line: string) {
      const frame = JSON.parse(line);
      if (frame.type === 'control_response') responses.push(frame.response.response);
      if (frame.type === 'control_request') {
        const cancelled = frame.request.subtype === 'cancel_async_message';
        if (cancelled) runner.handleMessage({
          type: 'command_lifecycle', command_uuid: frame.request.message_uuid, state: 'cancelled',
        });
        Promise.resolve().then(() => runner.handleMessage({
          type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { cancelled } },
        }));
      }
      return true;
    },
  } } });
  let ready = false;
  const core = new EngineCore({
    ...kit.init, engine: 'pi', driver: { deliver() {}, cancel() {}, canSteer: () => ready },
  });
  core.start();
  const both = (fn: (engine: Runner | EngineCore) => void) => {
    fn(runner);
    fn(core);
  };
  both(e => e.send('first', config, 'a'));
  function compare() {
    expect(kit.events).toStrictEqual(cc.events);
  }
  function plan() {
    const input = { plan: 'steps' };
    runner.handleMessage({
      type: 'control_request', request_id: 'p',
      request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', tool_use_id: 'tool', input },
    });
    return core.openCard({ id: 'p', toolUseId: 'tool', kind: 'plan', input });
  }
  return { both, runner, core, responses, compare, plan, ready: () => { ready = true; core.flushSteers(); } };
}

describe('Runner / EngineCore hooks', () => {
  it('排队 → 撤回', async () => {
    const p = pair();
    p.both(e => e.send('later', config, 'b', 'later'));
    expect(await p.runner.cancelQueued('b')).toEqual({ ok: true, text: 'later' });
    expect(await p.core.cancelQueued('b')).toEqual({ ok: true, text: 'later' });
    p.compare();
  });

  it('运行中 next：CLI started 对应驱动可以接收 steer 的时点', () => {
    const p = pair();
    p.both(e => e.send('next', config, 'b', 'next'));
    p.compare();
    p.runner.handleMessage({ type: 'command_lifecycle', state: 'started', command_uuid: 'b' });
    p.ready();
    expect(p.core.queueItems()).toEqual([]);
    p.compare();
  });

  it('排空时新消息 held，可撤回', async () => {
    const p = pair();
    p.both(e => {
      e.setHoldForRestart(true);
      e.setDraining(true);
      e.send('held', config, 'b');
    });
    expect(p.core.queueItems()[0]?.held).toBe('restart');
    expect(await p.core.cancelQueued('b')).toEqual(await p.runner.cancelQueued('b'));
    p.compare();
  });

  it('计划卡到期自动通过，包含审批记录、阶段与权限模式顺序', async () => {
    const p = pair();
    const result = p.plan();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toEqual({ behavior: 'allow', updatedInput: { plan: 'steps' } });
    expect(p.responses).toEqual([await result]);
    p.compare();
  });

  it('shutdown 写 deny，清卡且不再自动通过', async () => {
    const p = pair();
    const result = p.plan();
    p.both(e => e.shutdown());
    expect(await result).toEqual({ behavior: 'deny', message: SHUTDOWN_PROMPT_DENY_MESSAGE });
    expect(p.responses).toEqual([await result]);
    await vi.advanceTimersByTimeAsync(10_000);
    p.compare();
  });
});
