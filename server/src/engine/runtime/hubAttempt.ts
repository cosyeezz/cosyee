import { createRuntimeLease } from '../../hub/runtimeLease.js';
import { createMainCallBinding, type MainCallBindingDeps } from '../../hub/mainCallBinding.js';
import type { runnerTools } from '../host/appTools.js';
import { fault, type DriverSession } from '../contract.js';
import type { SessionSpec } from '../spec.js';
import type { MainCalls } from '../shared/mainCalls.js';

export interface HubRunner {
  runner: object;
  port: NonNullable<ReturnType<typeof runnerTools>['owner']>;
  registered(): boolean;
}

export function restrictHub(spec: SessionSpec) {
  spec.policy.discovery = { skills: false, externalMcp: false, accountConfig: false };
  spec.policy.extraTools = undefined;
  spec.policy.nativeAgents = false;
  spec.launch.settingSources = [];
  spec.launch.promptSkills = false;
  spec.launch.nativeToolSet = 'none';
}

export function hubAttempt(host: HubRunner, session: object, driverGeneration: number, signal: AbortSignal,
    read: () => { sessionId: string; accountId: string; driverGeneration: number; driver?: DriverSession; turnId?: string } | undefined) {
  const { runner, port } = host;
  const { registry } = port;
  const { retired } = port.identity;
  const source = port.identity.begin(session, driverGeneration, signal);
  const original = Object.freeze({ ...source.original });
  type Start = NonNullable<ReturnType<MainCallBindingDeps['current']>>['start'];
  let start: Start | undefined;
  let turn: ReturnType<typeof binding.start>;
  let lease: ReturnType<typeof createRuntimeLease> | undefined;
  let unbind: (() => void) | undefined;
  let closed = false;
  function end() {
    start = undefined;
    turn?.close();
    turn = undefined;
  }
  function close() {
    closed = true;
    retired.removeEventListener('abort', close);
    signal.removeEventListener('abort', close);
    unbind?.();
    lease?.close();
    binding.close();
    end();
  }
  function local() {
    const state = read();
    if (!closed && !signal.aborted && !retired.aborted && state?.driverGeneration === driverGeneration
      && state.sessionId === original.sessionId && state.accountId === original.accountId && host.registered() && port.check()) return state;
  }
  function current() {
    try {
      const owner = local() && source.current();
      const state = local();
      if (owner && state && owner.kind === 'owner' && owner.authorizedMain === true && owner.generation === original.generation
        && owner.revision === original.revision && owner.taskId === original.taskId && owner.role === original.role
        && owner.workspaceId === original.workspaceId && owner.accountId === state.accountId && owner.sessionId === state.sessionId) {
        return { runner, session, driverGeneration: state.driverGeneration, driver: state.driver, owner: { ...owner, turnId: state.turnId } };
      }
    } catch { /* 不允许下一次读取成功后复活 */ }
    close();
  }
  const binding = createMainCallBinding({ original, letterById: id => source.letterById(id),
    current() {
      // 流式观察只查本地代次和同步撤权信号；授权与执行经租约另读实时主证明。
      const state = local();
      if (start && state?.driver && state.turnId === start.turnId) return { ...original, start };
    },
  });
  // 必须出示同一开轮原件。旧入口闭包只持有旧 proof，不跟随可变的 turn。
  function calls(event: Start): MainCalls | undefined {
    const bound = turn;
    if (!bound || event !== start) return;
    return {
      observe: bound.observe,
      async run(req, abort, invoke) {
        if (turn !== bound || !current()) return;
        try { return await bound.run(req, abort, invoke); }
        finally { if (turn === bound) current(); }
      },
    };
  }
  try {
    retired.addEventListener('abort', close, { once: true });
    signal.addEventListener('abort', close, { once: true });
    lease = createRuntimeLease({ original, registry, runner, session, driverGeneration, signal, current,
      registration: binding.registration });
    const tools = lease.tools;
    unbind = port.bind({
      definitions: tools.definitions,
      authorize(ref) {
        const bound = turn;
        const grant = bound && tools.authorize(ref);
        if (!grant || bound !== turn) return;
        return { ...grant, execute(args, signal, input) {
          if (bound !== turn) return { isError: true, content: [{ type: 'text', text: '管家回合已结束' }] };
          return grant.execute(args, signal, input);
        } };
      },
    });
    if (!current()) throw fault('SESSION_CLOSED', '管家实例已失效');
  } catch (error) { close(); throw error; }
  return { calls, close, end,
    valid: () => !!current(),
    commit: (driver: DriverSession) => lease!.commit(driver) && !!current(),
    start(event: Start) {
      end();
      if (!current()) return;
      start = event;
      turn = binding.start(event);
    },
  };
}
