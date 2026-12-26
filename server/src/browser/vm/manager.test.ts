import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { BrowserTabOwner } from '@cosyee/shared';
import { fault } from '../../engine/contract.js';
import { VmBrowserManager } from './manager.js';
import { browserSite } from './network.js';
import type { Access, Authorize } from './session.js';
import type { Page } from './protocol.js';
import {
  FakeEgress, FakeLink, FakeNetwork, FakeSandboxHost, FakeVmHost,
  createGuestLink, deferred, sessionActor, userActor,
  type SimGuest, type SimGuestOptions,
} from './fakes.js';

const PROFILE = 'profile-1';
const LABEL = '工作';
const NS = 'ns-1';
const PAGE = 'tab-a';

interface IdleCall {
  profileId: string;
  close: () => Promise<void>;
  cancelled: boolean;
  cancel: () => void;
}

interface HarnessOptions {
  pages?: Page[];
  guest?: SimGuestOptions | ((spec: {
    key: string; namespaceId: string; netns: string; dataDir: string;
  }, index: number) => SimGuestOptions);
  bindProfile1?: boolean;
  onFailure?: (profileId: string) => unknown;
}

function makeHarness(options: HarnessOptions = {}) {
  const profiles = [{ profileId: PROFILE, label: LABEL }, { profileId: 'profile-2', label: '其他' }];
  const vm = new FakeVmHost();
  const network = new FakeNetwork();
  const egress = new FakeEgress();
  const sandbox = new FakeSandboxHost();
  const sims: SimGuest[] = [];
  const idleCalls: IdleCall[] = [];
  const onFailure = vi.fn((_profileId: string) => {});
  const failureHandler = options.onFailure ?? onFailure;
  sandbox.linkImpl = spec => {
    const extra = typeof options.guest === 'function' ? options.guest(spec, sims.length)
      : options.guest ?? {};
    const sim = createGuestLink({ pages: options.pages ?? [{ targetId: PAGE }], ...extra });
    sims.push(sim);
    return sim.link;
  };
  const gate: { policy: Authorize } = { policy: () => true };
  const authCalls: { actor: BrowserTabOwner; profileId: string; op: Access; targetId?: string }[] = [];
  const authorize = vi.fn((actor: BrowserTabOwner, profileId: string, op: Access, targetId?: string) => {
    authCalls.push({ actor, profileId, op, targetId });
    return gate.policy(actor, profileId, op, targetId);
  });
  const scheduleIdle = vi.fn((profileId: string, close: () => Promise<void>) => {
    const entry: IdleCall = {
      profileId, close, cancelled: false,
      cancel: () => { entry.cancelled = true; },
    };
    idleCalls.push(entry);
    return entry.cancel;
  });
  const vmUse = { async acquire(_use: unknown, opts: { start: boolean; signal?: AbortSignal }) { if (opts.start) await vm.ensure({ signal: opts.signal }); return { release() {} }; } };
  const manager = new VmBrowserManager({
    profiles: () => profiles, vm, vmUse, network, sandbox, egress, authorize, scheduleIdle, onFailure: failureHandler,
  });
  if (options.bindProfile1 !== false) egress.set(PROFILE, NS);
  const activeIdle = () => idleCalls.filter(entry => !entry.cancelled);
  return {
    manager, vm, network, egress, sandbox, sims, idleCalls, onFailure,
    gate, authCalls, authorize, profiles, scheduleIdle, activeIdle,
  };
}
type Harness = ReturnType<typeof makeHarness>;

const site = browserSite(PROFILE, NS);
const key = createHash('sha256').update(PROFILE).digest('hex');
const removeCommands = (h: Harness) => h.vm.execs.filter(argv =>
  argv[0] === 'sh' && String(argv[3]).includes('ip netns del'));

async function until(check: () => boolean | Promise<boolean>, timeout = 2000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

function syncError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('预期同步抛错');
}

describe('VmBrowserManager 启动条件与成功路径', () => {
  it('未绑定、直连、受阻、故障、未知身份与未授权都在启动前拒绝', async () => {
    const h = makeHarness();
    await expect(h.manager.open('missing', userActor())).rejects
      .toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    expect(h.vm.ensureCalls).toBe(0);

    h.gate.policy = () => false;
    await expect(h.manager.open(PROFILE, userActor())).rejects
      .toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    expect(h.vm.ensureCalls).toBe(0);
    h.gate.policy = () => true;

    h.egress.set(PROFILE, null);
    await expect(h.manager.open(PROFILE, userActor())).rejects
      .toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
    expect(h.vm.ensureCalls).toBe(0);

    const unbound = makeHarness({ bindProfile1: false });
    await expect(unbound.manager.open(PROFILE, userActor())).rejects
      .toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
    expect(unbound.vm.ensureCalls).toBe(0);

    for (const state of ['blocked', 'fault', 'applying'] as const) {
      const blocked = makeHarness();
      blocked.egress.set(PROFILE, NS, { state });
      await expect(blocked.manager.open(PROFILE, userActor())).rejects
        .toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
      expect(blocked.vm.ensureCalls).toBe(0);
      expect(blocked.onFailure).not.toHaveBeenCalled();
      expect(await blocked.manager.byProfiles([PROFILE])).toEqual([]);
    }

    const directMode = makeHarness();
    directMode.egress.setInfo(PROFILE, { mode: 'direct' });
    await expect(directMode.manager.open(PROFILE, userActor())).rejects
      .toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
    expect(directMode.vm.ensureCalls).toBe(0);
  });

  it('出口 idle 时启动网络并等待状态放行后才打开沙箱', async () => {
    const h = makeHarness();
    h.egress.set(PROFILE, NS, { state: 'idle' });
    h.network.ensureImpl = async namespaceId => {
      h.egress.setInfo(PROFILE, { state: 'ok' });
      h.network.setState(namespaceId, 'ok');
      return { netns: '/run/netns/ns-' + namespaceId };
    };
    const session = await h.manager.open(PROFILE, userActor());
    expect(session.count).toBe(1);
    expect(h.sandbox.openCalls).toHaveLength(1);
    await h.manager.stop(PROFILE);
  });

  it('按顺序启动并传完整身份参数；复用已有实例；list/byProfiles/onChange 正确', async () => {
    const h = makeHarness();
    const order: string[] = [];
    h.vm.ensureImpl = async () => { order.push('vm.ensure'); };
    h.vm.execImpl = async argv => {
      if (argv[0] === 'sh' && String(argv[3]).includes('ip netns add')) {
        order.push('prepare');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'nsenter') {
        order.push('verify');
        return { code: 0, stdout: 'net:[4242]\n', stderr: '' };
      }
      if (argv[0] === 'sh' && String(argv[3]).includes('ip netns del')) {
        order.push('remove');
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    h.network.ensureImpl = async namespaceId => {
      order.push('network.ensure');
      h.network.setState(namespaceId, 'ok');
      return { netns: '/run/netns/ns-' + namespaceId };
    };
    const attach = h.network.attachBrowser.bind(h.network);
    h.network.attachBrowser = async spec => {
      order.push('attach');
      return attach(spec);
    };
    const openBrowser = h.sandbox.openBrowser.bind(h.sandbox);
    h.sandbox.openBrowser = async spec => {
      order.push('sandbox.open');
      return openBrowser(spec);
    };
    const changed = vi.fn();
    h.manager.onChange(changed);
    const session = await h.manager.open(PROFILE, userActor());
    expect(order).toEqual(['vm.ensure', 'network.ensure', 'prepare', 'sandbox.open', 'attach', 'verify']);
    expect(h.vm.ensureCalls).toBe(1);
    expect(h.network.ensureCalls).toEqual([NS]);
    expect(h.network.attachCalls).toEqual([{
      ...site, parentNetns: '/run/netns/ns-' + NS, allowDirect: false,
    }]);
    expect(h.sandbox.openCalls).toEqual([{ ...site, dataDir: '/var/lib/cosyee/browser/' + key, onProgress: expect.any(Function) }]);
    expect(h.sims[0].starts).toEqual([{ key, netns: 'net:[4242]' }]);
    expect(session.count).toBe(1);
    expect(h.onFailure).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalled();
    expect(h.authCalls.some(call => call.op === 'start' && call.profileId === PROFILE)).toBe(true);

    expect(await h.manager.list()).toEqual([
      { profileId: PROFILE, label: LABEL, tabs: 1 },
      { profileId: 'profile-2', label: '其他', tabs: 0 },
    ]);
    expect(await h.manager.byProfiles([PROFILE, 'profile-2'])).toEqual([
      { profileId: PROFILE, label: LABEL, tabs: 1, effect: 'stop' },
    ]);
    expect(await h.manager.byProfiles(['profile-2'])).toEqual([]);
    const idle = h.activeIdle();
    expect(idle).toHaveLength(1);
    expect(idle[0].profileId).toBe(PROFILE);

    const again = await h.manager.open(PROFILE, userActor());
    expect(again).toBe(session);
    expect(h.vm.ensureCalls).toBe(1);
    expect(h.sandbox.openCalls).toHaveLength(1);
    expect(h.activeIdle()).toHaveLength(1);
    await h.manager.dispose();
  });
});

describe('VmBrowserManager 启动失败清理', () => {
  it('准备命令失败时回收身份网络，不创建租约或沙箱', async () => {
    const h = makeHarness();
    h.vm.execImpl = async argv => {
      const script = String(argv[3] ?? '');
      if (argv[0] === 'sh' && script.includes('ip netns add')) return { code: 1, stdout: '', stderr: '' };
      if (argv[0] === 'nsenter') return { code: 0, stdout: 'net:[4242]\n', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    await expect(h.manager.open(PROFILE, userActor())).rejects
      .toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
    expect(h.network.attachCalls).toHaveLength(0);
    expect(h.sandbox.openCalls).toHaveLength(0);
    expect(h.network.closedLeases).toBe(0);
    expect(removeCommands(h)).toHaveLength(1);
    expect(await h.manager.byProfiles([PROFILE])).toEqual([]);
    expect(h.onFailure).not.toHaveBeenCalled();
  });

  it('租约未核验通过时关闭租约并回收网络', async () => {
    const h = makeHarness();
    h.network.verified = false;
    await expect(h.manager.open(PROFILE, userActor())).rejects
      .toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
    expect(h.network.attachCalls).toHaveLength(1);
    expect(h.network.closedLeases).toBe(1);
    expect(h.sandbox.openCalls).toHaveLength(1);
    expect(h.sandbox.closeCalls).toBe(1);
    expect(removeCommands(h)).toHaveLength(1);
    expect(await h.manager.byProfiles([PROFILE])).toEqual([]);
  });

  it('身份网络核验失败时关闭沙箱并清理租约和网络', async () => {
    const h = makeHarness();
    h.vm.execImpl = async argv => {
      if (argv[0] === 'nsenter') return { code: 1, stdout: '', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    await expect(h.manager.open(PROFILE, userActor())).rejects
      .toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
    expect(h.network.closedLeases).toBe(1);
    expect(h.sandbox.openCalls).toHaveLength(1);
    expect(h.sandbox.closeCalls).toBe(1);
    expect(removeCommands(h)).toHaveLength(1);
    expect(await h.manager.byProfiles([PROFILE])).toEqual([]);
  });

  it('attachBrowser 失败、父网络无效、network.ensure 失败和 vm.ensure 失败时收尾', async () => {
    const attachFail = makeHarness();
    attachFail.network.attachImpl = async () => { throw fault('EGRESS_BLOCKED', '租约失败'); };
    await expect(attachFail.manager.open(PROFILE, userActor())).rejects
      .toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
    expect(attachFail.network.closedLeases).toBe(0);
    expect(attachFail.network.attachCalls).toEqual([{
      ...site, parentNetns: '/run/netns/ns-' + NS, allowDirect: false,
    }]);
    expect(attachFail.sandbox.openCalls).toHaveLength(1);
    expect(attachFail.sandbox.closeCalls).toBe(1);
    expect(attachFail.sims[0].stopCalls).toBe(1);
    expect(removeCommands(attachFail)).toHaveLength(1);
    expect(await attachFail.manager.byProfiles([PROFILE])).toEqual([]);

    for (const netns of ['', site.netns]) {
      const parentFail = makeHarness();
      parentFail.network.ensureImpl = async namespaceId => {
        parentFail.network.setState(namespaceId, 'ok');
        return { netns };
      };
      await expect(parentFail.manager.open(PROFILE, userActor())).rejects
        .toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
      expect(parentFail.network.attachCalls).toHaveLength(0);
      expect(removeCommands(parentFail)).toHaveLength(1);
      expect(await parentFail.manager.byProfiles([PROFILE])).toEqual([]);
    }

    const networkFail = makeHarness();
    networkFail.network.ensureImpl = async () => { throw fault('EGRESS_BLOCKED', '网络启动失败'); };
    await expect(networkFail.manager.open(PROFILE, userActor())).rejects
      .toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
    expect(networkFail.network.attachCalls).toHaveLength(0);
    expect(removeCommands(networkFail)).toHaveLength(0);
    expect(await networkFail.manager.byProfiles([PROFILE])).toEqual([]);

    const vmFail = makeHarness();
    vmFail.vm.ensureImpl = async () => { throw fault('ENGINE_UNAVAILABLE', '虚拟机不可用'); };
    await expect(vmFail.manager.open(PROFILE, userActor())).rejects
      .toMatchObject({ error: { code: 'ENGINE_UNAVAILABLE' } });
    expect(vmFail.network.ensureCalls).toHaveLength(0);
    expect(removeCommands(vmFail)).toHaveLength(0);
    expect(await vmFail.manager.byProfiles([PROFILE])).toEqual([]);
  });

  it('沙箱打开失败、链路未就绪或 browser.start 失败时清理全部资源', async () => {
    const sandboxFail = makeHarness();
    sandboxFail.sandbox.openImpl = async () => { throw fault('ENGINE_UNAVAILABLE', '沙箱失败'); };
    await expect(sandboxFail.manager.open(PROFILE, userActor())).rejects
      .toMatchObject({ error: { code: 'ENGINE_UNAVAILABLE' } });
    expect(sandboxFail.network.attachCalls).toHaveLength(0);
    expect(sandboxFail.network.closedLeases).toBe(0);
    expect(sandboxFail.sandbox.closeCalls).toBe(0);
    expect(removeCommands(sandboxFail)).toHaveLength(1);
    expect(await sandboxFail.manager.byProfiles([PROFILE])).toEqual([]);

    const closedLink = makeHarness();
    closedLink.sandbox.linkImpl = () => {
      const link = new FakeLink();
      link.setState('closed');
      return link;
    };
    await expect(closedLink.manager.open(PROFILE, userActor())).rejects
      .toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
    expect(closedLink.sandbox.closeCalls).toBe(1);
    expect(closedLink.network.closedLeases).toBe(1);
    expect(removeCommands(closedLink)).toHaveLength(1);
    expect(await closedLink.manager.byProfiles([PROFILE])).toEqual([]);

    const startFail = makeHarness({ guest: { startError: fault('INTERNAL', '浏览器启动失败') } });
    await expect(startFail.manager.open(PROFILE, userActor())).rejects
      .toMatchObject({ error: { code: 'INTERNAL' } });
    expect(startFail.sims[0].stopCalls).toBe(1);
    expect(startFail.sandbox.closeCalls).toBe(1);
    expect(startFail.network.closedLeases).toBe(1);
    expect(removeCommands(startFail)).toHaveLength(1);
    expect(await startFail.manager.byProfiles([PROFILE])).toEqual([]);
    expect(startFail.onFailure).not.toHaveBeenCalled();
  });
});

describe('VmBrowserManager 启动中改绑与状态变化', () => {
  async function abortStartup(
    stage: 'vm.ensure' | 'network.ensure' | 'attachBrowser' | 'verifyNetwork' | 'browser.start',
    trigger: 'rebind' | 'blocked' | 'network-fault' | 'vm-fault',
  ) {
    const gate = deferred<void>();
    const entered = deferred<void>();
    const h = makeHarness(stage === 'browser.start' ? {
      guest: () => ({
        startGate: gate.promise,
        startHook: () => entered.resolve(),
      }),
    } : {});
    if (stage === 'vm.ensure') {
      h.vm.ensureImpl = async () => {
        entered.resolve();
        await gate.promise;
      };
    } else if (stage === 'network.ensure') {
      h.network.ensureImpl = async namespaceId => {
        entered.resolve();
        await gate.promise;
        h.network.setState(namespaceId, 'ok');
        return { netns: '/run/netns/ns-' + namespaceId };
      };
    } else if (stage === 'attachBrowser') {
      const attach = h.network.attachBrowser.bind(h.network);
      h.network.attachBrowser = async spec => {
        entered.resolve();
        await gate.promise;
        return attach(spec);
      };
    } else if (stage === 'verifyNetwork') {
      h.vm.execImpl = async argv => {
        if (argv[0] === 'nsenter') {
          entered.resolve();
          await gate.promise;
          return { code: 0, stdout: 'net:[4242]\n', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      };
    }

    const opening = h.manager.open(PROFILE, userActor());
    const rejection = expect(opening).rejects.toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
    await entered.promise;
    if (trigger === 'rebind') h.egress.set(PROFILE, 'ns-2');
    else if (trigger === 'blocked') h.egress.setInfo(PROFILE, { state: 'blocked' });
    else if (trigger === 'network-fault') h.network.setState(NS, 'fault');
    else h.vm.setStatus({ kind: 'wsl2', state: 'fault' });
    gate.resolve();
    await rejection;

    expect(h.onFailure).toHaveBeenCalledTimes(1);
    expect(h.onFailure).toHaveBeenCalledWith(PROFILE);
    expect(await h.manager.byProfiles([PROFILE])).toEqual([]);
    expect((await h.manager.list())[0].tabs).toBe(0);
    const early = stage === 'vm.ensure' || stage === 'network.ensure';
    const opened = !early;
    expect(h.network.closedLeases).toBe(early ? 0 : 1);
    expect(removeCommands(h)).toHaveLength(stage === 'vm.ensure' ? 0 : 1);
    expect(h.sandbox.openCalls).toHaveLength(opened ? 1 : 0);
    if (opened) {
      expect(h.sandbox.closeCalls).toBe(1);
      expect(h.sims[0].stopCalls).toBe(1);
    }
  }

  for (const stage of ['vm.ensure', 'network.ensure'] as const) {
    for (const trigger of ['rebind', 'blocked', 'network-fault', 'vm-fault'] as const) {
      it(`启动停在 ${stage} 时 ${trigger} 立即阻断并清理`, async () => {
        await abortStartup(stage, trigger);
      });
    }
  }

  it('启动停在 attachBrowser 时改绑拒绝并回收租约与网络', async () => {
    await abortStartup('attachBrowser', 'blocked');
  });

  it('启动停在 verifyNetwork 时改绑拒绝并回收租约与网络', async () => {
    await abortStartup('verifyNetwork', 'rebind');
  });

  it('启动停在 browser.start 时故障立即阻断并清理沙箱、租约与网络', async () => {
    await abortStartup('browser.start', 'blocked');
  });

  it('打开沙箱阶段、启动页签前发生绑定变化时清理全部资源', async () => {
    const gate = deferred<void>();
    const entered = deferred<void>();
    const h = makeHarness();
    const open = h.sandbox.openBrowser.bind(h.sandbox);
    h.sandbox.openBrowser = async spec => {
      entered.resolve();
      await gate.promise;
      return open(spec);
    };
    const opening = h.manager.open(PROFILE, userActor());
    const rejection = expect(opening).rejects.toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
    await entered.promise;
    h.egress.set(PROFILE, 'ns-2');
    gate.resolve();
    await rejection;
    expect(h.onFailure).toHaveBeenCalledTimes(1);
    expect(h.network.closedLeases).toBe(0);
    expect(removeCommands(h)).toHaveLength(1);
    expect(h.sandbox.openCalls).toHaveLength(1);
    expect(h.sandbox.closeCalls).toBe(1);
    expect(h.sims[0].stopCalls).toBe(1);
    expect(await h.manager.byProfiles([PROFILE])).toEqual([]);
  });

  for (const trigger of ['rebind', 'blocked', 'network-fault', 'vm-fault'] as const) {
    it(`启动停在沙箱打开前（openBrowser 挂起）时 ${trigger} 阻断并清理`, async () => {
      const gate = deferred<void>();
      const entered = deferred<void>();
      const h = makeHarness();
      const open = h.sandbox.openBrowser.bind(h.sandbox);
      h.sandbox.openBrowser = async spec => {
        entered.resolve();
        await gate.promise;
        return open(spec);
      };
      const opening = h.manager.open(PROFILE, userActor());
      const rejection = expect(opening).rejects.toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
      await entered.promise;
      if (trigger === 'rebind') h.egress.set(PROFILE, 'ns-2');
      else if (trigger === 'blocked') h.egress.setInfo(PROFILE, { state: 'blocked' });
      else if (trigger === 'network-fault') h.network.setState(NS, 'fault');
      else h.vm.setStatus({ kind: 'wsl2', state: 'fault' });
      gate.resolve();
      await rejection;
      expect(h.onFailure).toHaveBeenCalledTimes(1);
      expect(h.network.closedLeases).toBe(0);
      expect(removeCommands(h)).toHaveLength(1);
      expect(h.sandbox.openCalls).toHaveLength(1);
      expect(h.sandbox.closeCalls).toBe(1);
      expect(h.sims[0].stopCalls).toBe(1);
      expect(await h.manager.byProfiles([PROFILE])).toEqual([]);
    });
  }
});

describe('VmBrowserManager 运行中权限、故障与回收', () => {
  it('权限撤销后操作、读页签、推流与再次 open 均被拒，链路重连中拒绝操作', async () => {
    const h = makeHarness();
    const session = await h.manager.open(PROFILE, userActor());
    const sim = h.sims[0];
    const sent: any[] = [];
    const watcher = await session.watch(userActor(), PAGE, message => sent.push(message));
    await watcher.receive({ type: 'cast_visible', visible: true });
    expect(sent.filter(m => m.type === 'frame')).toHaveLength(1);

    h.gate.policy = () => false;
    await expect(session.operate(userActor(), PAGE, { type: 'input_text', text: 'x' }))
      .rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    expect(syncError(() => session.list(userActor())))
      .toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    await expect(session.create(userActor())).rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    await expect(watcher.receive({ type: 'ack', seq: 1 }))
      .rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    await expect(h.manager.open(PROFILE, userActor())).rejects
      .toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    expect(h.onFailure).not.toHaveBeenCalled();
    expect(h.sandbox.closeCalls).toBe(0);
    expect((await h.manager.list())[0].tabs).toBe(1);

    h.gate.policy = () => true;
    watcher.close();
    sim.link.setState('reconnecting');
    await expect(session.operate(userActor(), PAGE, { type: 'input_text', text: 'x' }))
      .rejects.toMatchObject({ error: { code: 'EGRESS_BLOCKED', retryable: true } });
    sim.link.setState('open');
    await expect(session.operate(userActor(), PAGE, { type: 'input_text', text: 'x' }))
      .resolves.toBeUndefined();
    await h.manager.dispose();
  });

  it('browser.failed 与链路关闭触发停止清理，之后可重新打开', async () => {
    const h = makeHarness();
    const session = await h.manager.open(PROFILE, userActor());
    expect(session.count).toBe(1);
    const sim = h.sims[0];
    sim.fail();
    await until(() => h.sandbox.closeCalls === 1 && h.network.closedLeases === 1
      && removeCommands(h).length === 1 && h.onFailure.mock.calls.length === 1);
    expect(sim.stopCalls).toBe(1);
    expect(await h.manager.byProfiles([PROFILE])).toEqual([]);
    expect((await h.manager.list())[0].tabs).toBe(0);
    expect(h.onFailure).toHaveBeenCalledTimes(1);
    expect(h.onFailure).toHaveBeenCalledWith(PROFILE);

    const reopened = await h.manager.open(PROFILE, userActor());
    expect(reopened).not.toBe(session);
    expect(h.sims).toHaveLength(2);
    expect(reopened.count).toBe(1);
    h.sims[1].link.setState('closed');
    await until(() => h.sandbox.closeCalls === 2 && h.network.closedLeases === 2
      && removeCommands(h).length === 2 && h.onFailure.mock.calls.length === 2);
    expect(h.sims[1].stopCalls).toBe(0);
    expect(await h.manager.byProfiles([PROFILE])).toEqual([]);
    expect(h.onFailure).toHaveBeenCalledTimes(2);
  });

  const runtimeCases: [string, (h: Harness) => void][] = [
    ['出口改绑', h => h.egress.set(PROFILE, 'ns-2')],
    ['出口受阻', h => h.egress.setInfo(PROFILE, { state: 'blocked' })],
    ['出口改直连', h => h.egress.setInfo(PROFILE, { mode: 'direct' })],
    ['Namespace 网络故障', h => h.network.setState(NS, 'fault')],
    ['Namespace 网络受阻', h => h.network.setState(NS, 'blocked')],
    ['Namespace 网络回到 idle', h => h.network.setState(NS, 'idle')],
    ['虚拟机 fault', h => h.vm.setStatus({ kind: 'wsl2', state: 'fault' })],
    ['虚拟机 stopped', h => h.vm.setStatus({ kind: 'wsl2', state: 'stopped' })],
    ['虚拟机 unsupported', h => h.vm.setStatus({ kind: 'wsl2', state: 'unsupported' })],
    ['虚拟机 missing', h => h.vm.setStatus({ kind: 'wsl2', state: 'missing' })],
  ];
  for (const [name, trigger] of runtimeCases) {
    it(`运行中${name}时立即停止并清理旧身份网络`, async () => {
      const h = makeHarness();
      await h.manager.open(PROFILE, userActor());
      trigger(h);
      await until(() => h.sandbox.closeCalls === 1 && h.network.closedLeases === 1
        && removeCommands(h).length === 1 && h.onFailure.mock.calls.length === 1);
      expect(h.onFailure).toHaveBeenCalledTimes(1);
      expect(h.onFailure).toHaveBeenCalledWith(PROFILE);
      expect(h.sims[0].stopCalls).toBe(1);
      expect(removeCommands(h)[0][5]).toBe(site.netns);
      expect(await h.manager.byProfiles([PROFILE])).toEqual([]);
      expect((await h.manager.list())[0].tabs).toBe(0);
    });
  }

  it('空闲时调度回收；进入 busy 取消调度；忙时旧回调不停止；空闲回调触发干净停止', async () => {
    const h = makeHarness();
    const session = await h.manager.open(PROFILE, userActor());
    const first = h.activeIdle();
    expect(first).toHaveLength(1);
    const idle = first[0];
    expect(idle.profileId).toBe(PROFILE);

    const tab = await session.create(sessionActor());
    expect(idle.cancelled).toBe(true);
    expect(h.activeIdle()).toHaveLength(0);
    await idle.close();
    expect(h.sandbox.closeCalls).toBe(0);
    expect(await h.manager.byProfiles([PROFILE])).toHaveLength(1);

    await session.operate(sessionActor(), tab, { type: 'close' });
    const afterClose = h.activeIdle();
    expect(afterClose).toHaveLength(1);
    expect(afterClose[0].profileId).toBe(PROFILE);

    const watcher = await session.watch(userActor(), PAGE, () => {});
    expect(afterClose[0].cancelled).toBe(true);
    expect(h.activeIdle()).toHaveLength(0);
    watcher.close();
    const ready = h.activeIdle();
    expect(ready).toHaveLength(1);
    await ready[0].close();
    expect(ready[0].cancelled).toBe(true);
    expect(h.sandbox.closeCalls).toBe(1);
    expect(h.sims[0].stopCalls).toBe(1);
    expect(h.network.closedLeases).toBe(1);
    expect(removeCommands(h)).toHaveLength(1);
    expect(h.onFailure).not.toHaveBeenCalled();
    expect(await h.manager.byProfiles([PROFILE])).toEqual([]);
    expect((await h.manager.list())[0].tabs).toBe(0);
  });

  it('页签操作在途时计入 busy，空闲回调不会打断操作', async () => {
    const gate = deferred<void>();
    const started = deferred<void>();
    const h = makeHarness({
      guest: {
        actionImpl: (action, fallback) => {
          if (action.type === 'input') {
            started.resolve();
            return gate.promise;
          }
          return fallback(action);
        },
      },
    });
    const session = await h.manager.open(PROFILE, userActor());
    const idle = h.activeIdle()[0];
    const working = session.operate(userActor(), PAGE, { type: 'input_text', text: 'x' });
    await started.promise;
    await idle.close();
    expect(h.sandbox.closeCalls).toBe(0);
    expect(await h.manager.byProfiles([PROFILE])).toHaveLength(1);
    gate.resolve();
    await working;
    await idle.close();
    expect(h.sandbox.closeCalls).toBe(1);
    expect(await h.manager.byProfiles([PROFILE])).toEqual([]);
    expect(h.onFailure).not.toHaveBeenCalled();
  });

  it('停止后重新打开时旧实例的空闲回调不会停掉新实例', async () => {
    const h = makeHarness();
    await h.manager.open(PROFILE, userActor());
    const oldIdle = h.activeIdle()[0];
    await h.manager.stop(PROFILE);
    expect(oldIdle.cancelled).toBe(true);
    await h.manager.open(PROFILE, userActor());
    const freshIdle = h.activeIdle();
    expect(freshIdle).toHaveLength(1);
    expect(freshIdle[0]).not.toBe(oldIdle);
    const closes = h.sandbox.closeCalls;
    await oldIdle.close();
    expect(h.sandbox.closeCalls).toBe(closes);
    expect(await h.manager.byProfiles([PROFILE])).toHaveLength(1);
    await h.manager.dispose();
  });

  it('沙箱关闭失败时保留实例供重试，重试成功后清理并允许重新打开', async () => {
    let fail = true;
    const h = makeHarness();
    h.sandbox.closeImpl = async () => {
      if (fail) {
        fail = false;
        throw new Error('关闭失败');
      }
    };
    await h.manager.open(PROFILE, userActor());
    await expect(h.manager.stop(PROFILE)).rejects.toThrow('隔离浏览器尚未彻底停止');
    expect(h.sims[0].stopCalls).toBe(1);
    expect(h.sandbox.closeCalls).toBe(1);
    expect(h.network.closedLeases).toBe(0);
    expect(removeCommands(h)).toHaveLength(0);
    expect(await h.manager.byProfiles([PROFILE])).toEqual([
      { profileId: PROFILE, label: LABEL, tabs: 0, effect: 'stop' },
    ]);
    await expect(h.manager.open(PROFILE, userActor())).rejects
      .toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
    expect(h.sandbox.openCalls).toHaveLength(1);

    await h.manager.stop(PROFILE);
    expect(h.sims[0].stopCalls).toBe(2);
    expect(h.network.closedLeases).toBe(1);
    expect(removeCommands(h)).toHaveLength(1);
    expect(await h.manager.byProfiles([PROFILE])).toEqual([]);

    const reopened = await h.manager.open(PROFILE, userActor());
    expect(reopened.count).toBe(1);
    expect(h.sandbox.openCalls).toHaveLength(2);
    await h.manager.dispose();
  });

  it('身份网络回收失败时保留实例供重试，重试成功后清理', async () => {
    let fail = true;
    const h = makeHarness();
    await h.manager.open(PROFILE, userActor());
    h.vm.execImpl = async argv => {
      if (argv[0] === 'sh' && String(argv[3]).includes('ip netns del')) {
        if (fail) {
          fail = false;
          return { code: 1, stdout: '', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    await expect(h.manager.stop(PROFILE)).rejects.toThrow('隔离浏览器尚未彻底停止');
    expect(h.sandbox.closeCalls).toBe(1);
    expect(h.network.closedLeases).toBe(1);
    expect(removeCommands(h)).toHaveLength(1);
    expect(await h.manager.byProfiles([PROFILE])).toEqual([
      { profileId: PROFILE, label: LABEL, tabs: 0, effect: 'stop' },
    ]);
    await h.manager.stop(PROFILE);
    expect(h.sandbox.closeCalls).toBe(1);
    expect(h.network.closedLeases).toBe(1);
    expect(removeCommands(h)).toHaveLength(2);
    expect(await h.manager.byProfiles([PROFILE])).toEqual([]);
  });

  it('dispose 停止全部身份、取消订阅且之后不能再打开', async () => {
    const h = makeHarness();
    h.egress.set('profile-2', 'ns-2');
    await h.manager.open(PROFILE, userActor());
    await h.manager.open('profile-2', userActor());
    const changed = vi.fn();
    h.manager.onChange(changed);
    const before = changed.mock.calls.length;
    await h.manager.dispose();
    expect(h.sandbox.closeCalls).toBe(2);
    expect(h.network.closedLeases).toBe(2);
    expect(removeCommands(h)).toHaveLength(2);
    expect(changed.mock.calls.length).toBe(before);
    expect(h.onFailure).not.toHaveBeenCalled();
    expect(await h.manager.byProfiles([PROFILE, 'profile-2'])).toEqual([]);
    expect((await h.manager.list()).every(profile => profile.tabs === 0)).toBe(true);
    const ensures = h.vm.ensureCalls;
    await expect(h.manager.open(PROFILE, userActor())).rejects
      .toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    expect(h.vm.ensureCalls).toBe(ensures);
    await expect(h.manager.dispose()).resolves.toBeUndefined();
  });
});

describe('VmBrowserManager 并发启动与停止', () => {
  it('并发 open 同一身份只启动一次并返回同一会话', async () => {
    const gate = deferred<void>();
    const entered = deferred<void>();
    const h = makeHarness();
    h.vm.ensureImpl = async () => {
      entered.resolve();
      await gate.promise;
    };
    const first = h.manager.open(PROFILE, userActor());
    await entered.promise;
    const second = h.manager.open(PROFILE, userActor());
    gate.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(h.vm.ensureCalls).toBe(1);
    expect(h.network.ensureCalls).toEqual([NS]);
    expect(h.sandbox.openCalls).toHaveLength(1);
    expect(h.sims).toHaveLength(1);
    await h.manager.stop(PROFILE);
  });

  it('open 与 stop 并发时都按阻断处理，且 stop 不等待启动完成', async () => {
    const gate = deferred<void>();
    const entered = deferred<void>();
    const h = makeHarness();
    h.vm.ensureImpl = async () => {
      entered.resolve();
      await gate.promise;
    };
    const first = h.manager.open(PROFILE, userActor());
    await entered.promise;
    const second = h.manager.open(PROFILE, userActor());
    const started = Date.now();
    await h.manager.stop(PROFILE);
    expect(Date.now() - started).toBeLessThan(500);
    gate.resolve();
    await expect(first).rejects.toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
    await expect(second).rejects.toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
    expect(h.vm.ensureCalls).toBe(1);
    expect(removeCommands(h)).toHaveLength(0);
    expect(await h.manager.byProfiles([PROFILE])).toEqual([]);
  });

  for (const stage of [
    'vm.ensure', 'network.ensure', 'attachBrowser', 'verifyNetwork', 'openBrowser', 'browser.start',
  ] as const) {
    it(`启动停在 ${stage} 时 stop 不被挂起启动阻塞并晚到资源也会回收`, async () => {
      const gate = deferred<void>();
      const entered = deferred<void>();
      const h = makeHarness(stage === 'browser.start' ? {
        guest: () => ({ startGate: gate.promise, startHook: () => entered.resolve() }),
      } : {});
      if (stage === 'vm.ensure') {
        h.vm.ensureImpl = async () => {
          entered.resolve();
          await gate.promise;
        };
      } else if (stage === 'network.ensure') {
        h.network.ensureImpl = async namespaceId => {
          entered.resolve();
          await gate.promise;
          return { netns: '/run/netns/ns-' + namespaceId };
        };
      } else if (stage === 'attachBrowser') {
        const attach = h.network.attachBrowser.bind(h.network);
        h.network.attachBrowser = async spec => {
          entered.resolve();
          await gate.promise;
          return attach(spec);
        };
      } else if (stage === 'verifyNetwork') {
        h.vm.execImpl = async argv => {
          if (argv[0] === 'nsenter') {
            entered.resolve();
            await gate.promise;
            return { code: 0, stdout: 'net:[4242]\n', stderr: '' };
          }
          return { code: 0, stdout: '', stderr: '' };
        };
      } else if (stage === 'openBrowser') {
        const open = h.sandbox.openBrowser.bind(h.sandbox);
        h.sandbox.openBrowser = async spec => {
          entered.resolve();
          await gate.promise;
          return open(spec);
        };
      }
      const opening = h.manager.open(PROFILE, userActor());
      const settled = opening.then(() => 'fulfilled' as const, error => error);
      await entered.promise;
      const started = Date.now();
      await h.manager.stop(PROFILE);
      expect(Date.now() - started).toBeLessThan(500);
      gate.resolve();
      const error = await settled;
      expect(error).toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
      const early = stage === 'vm.ensure' || stage === 'network.ensure';
      const opened = !early;
      expect(h.network.closedLeases).toBe(early || stage === 'openBrowser' ? 0 : 1);
      expect(removeCommands(h)).toHaveLength(stage === 'vm.ensure' ? 0 : 1);
      expect(h.sandbox.openCalls).toHaveLength(opened ? 1 : 0);
      expect(h.sandbox.closeCalls).toBe(opened ? 1 : 0);
      expect(h.sims.length === 0 ? 0 : h.sims[0].stopCalls)
        .toBe(opened ? 1 : 0);
      expect(await h.manager.byProfiles([PROFILE])).toEqual([]);
    });
  }
});

describe('VmBrowserManager 复验整改：账目、重开屏障与启动信号', () => {
  it('stop 停在 openBrowser 阶段时晚到的 sandbox.close 失败会保留实例、上报并可重试 stop', async () => {
    const gate = deferred<void>();
    const entered = deferred<void>();
    const h = makeHarness();
    const open = h.sandbox.openBrowser.bind(h.sandbox);
    h.sandbox.openBrowser = async spec => {
      entered.resolve();
      await gate.promise;
      return open(spec);
    };
    let fail = true;
    h.sandbox.closeImpl = async () => {
      if (fail) {
        fail = false;
        throw new Error('关闭失败');
      }
    };
    const opening = h.manager.open(PROFILE, userActor());
    const settled = opening.then(() => 'fulfilled' as const, error => error);
    await entered.promise;
    await h.manager.stop(PROFILE);
    gate.resolve();
    const error = await settled;
    expect(error).toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
    expect(h.sandbox.closeCalls).toBe(1);
    expect(h.sims[0].stopCalls).toBe(1);
    expect(h.onFailure).toHaveBeenCalledTimes(1);
    expect(h.onFailure).toHaveBeenCalledWith(PROFILE);
    expect(removeCommands(h)).toHaveLength(1);
    expect(await h.manager.byProfiles([PROFILE])).toEqual([
      { profileId: PROFILE, label: LABEL, tabs: 0, effect: 'stop' },
    ]);
    await h.manager.stop(PROFILE);
    expect(h.sandbox.closeCalls).toBe(2);
    expect(await h.manager.byProfiles([PROFILE])).toEqual([]);
  });

  it('stop 停在 network.ensure 阶段时晚到的 removeNetwork 失败会保留实例、上报并可重试 stop', async () => {
    const gate = deferred<void>();
    const entered = deferred<void>();
    const h = makeHarness();
    h.network.ensureImpl = async namespaceId => {
      entered.resolve();
      await gate.promise;
      return { netns: '/run/netns/ns-' + namespaceId };
    };
    let removes = 0;
    let fail = true;
    h.vm.execImpl = async argv => {
      if (argv[0] === 'sh' && String(argv[3] ?? '').includes('ip netns del')) {
        removes++;
        if (fail) {
          fail = false;
          return { code: 1, stdout: '', stderr: '' };
        }
      }
      if (argv[0] === 'nsenter') return { code: 0, stdout: 'net:[4242]\n', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    const opening = h.manager.open(PROFILE, userActor());
    const settled = opening.then(() => 'fulfilled' as const, error => error);
    await entered.promise;
    await h.manager.stop(PROFILE);
    gate.resolve();
    const error = await settled;
    expect(error).toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
    expect(removes).toBe(1);
    expect(h.network.attachCalls).toHaveLength(0);
    expect(h.onFailure).toHaveBeenCalledTimes(1);
    expect(h.onFailure).toHaveBeenCalledWith(PROFILE);
    expect(await h.manager.byProfiles([PROFILE])).toEqual([
      { profileId: PROFILE, label: LABEL, tabs: 0, effect: 'stop' },
    ]);
    await h.manager.stop(PROFILE);
    expect(removes).toBe(2);
    expect(await h.manager.byProfiles([PROFILE])).toEqual([]);
  });

  it('stop 后立即重开同一身份要等旧流程晚到清理完成，旧清理先于新实例建网与取租约', async () => {
    const gate = deferred<void>();
    const entered = deferred<void>();
    const h = makeHarness();
    const order: string[] = [];
    let oldEnsure = true;
    h.network.ensureImpl = async namespaceId => {
      order.push('network.ensure');
      if (oldEnsure) {
        oldEnsure = false;
        entered.resolve();
        await gate.promise;
      }
      h.network.setState(namespaceId, 'ok');
      return { netns: '/run/netns/ns-' + namespaceId };
    };
    h.vm.execImpl = async argv => {
      const script = String(argv[3] ?? '');
      if (argv[0] === 'sh' && script.includes('ip netns add')) {
        order.push('prepare');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'sh' && script.includes('ip netns del')) {
        order.push('remove');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'nsenter') {
        order.push('verify');
        return { code: 0, stdout: 'net:[4242]\n', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    const attach = h.network.attachBrowser.bind(h.network);
    h.network.attachBrowser = async spec => {
      order.push('attach');
      return attach(spec);
    };
    const opening = h.manager.open(PROFILE, userActor());
    const oldSettled = opening.then(() => 'fulfilled' as const, error => error);
    await entered.promise;
    await h.manager.stop(PROFILE);
    const fresh = h.manager.open(PROFILE, userActor());
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(order).toEqual(['network.ensure']);
    expect(h.network.ensureCalls).toEqual([NS]);
    expect(h.sandbox.openCalls).toHaveLength(0);

    gate.resolve();
    expect(await oldSettled).toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
    const session = await fresh;
    expect(session.count).toBe(1);
    const removeIndex = order.indexOf('remove');
    const freshEnsure = order.indexOf('network.ensure', 1);
    expect(removeIndex).toBeGreaterThanOrEqual(0);
    expect(freshEnsure).toBeGreaterThan(removeIndex);
    expect(order.indexOf('prepare')).toBeGreaterThan(removeIndex);
    expect(order.indexOf('attach')).toBeGreaterThan(removeIndex);
    expect(removeCommands(h)).toHaveLength(1);
    expect(h.network.closedLeases).toBe(0);

    await h.manager.stop(PROFILE);
    expect(h.network.closedLeases).toBe(1);
    expect(removeCommands(h)).toHaveLength(2);
  });

  it('等待上一轮清理期间响应 stop/abort，立即报可重试 EGRESS_BLOCKED', async () => {
    const gate = deferred<void>();
    const entered = deferred<void>();
    const h = makeHarness();
    h.network.ensureImpl = async namespaceId => {
      entered.resolve();
      await gate.promise;
      return { netns: '/run/netns/ns-' + namespaceId };
    };
    const opening = h.manager.open(PROFILE, userActor());
    const oldSettled = opening.then(() => 'fulfilled' as const, error => error);
    await entered.promise;
    await h.manager.stop(PROFILE);
    const fresh = h.manager.open(PROFILE, userActor());
    const freshSettled = fresh.then(() => 'fulfilled' as const, error => error);
    await new Promise(resolve => setTimeout(resolve, 10));
    const started = Date.now();
    await h.manager.stop(PROFILE);
    const error = await freshSettled;
    expect(Date.now() - started).toBeLessThan(500);
    expect(error).toMatchObject({ error: { code: 'EGRESS_BLOCKED', retryable: true } });
    expect(h.network.ensureCalls).toEqual([NS]);
    gate.resolve();
    expect(await oldSettled).toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
  });

  it('等待上一轮清理超时报可重试 EGRESS_BLOCKED', async () => {
    vi.useFakeTimers();
    try {
      const gate = deferred<void>();
      const entered = deferred<void>();
      const h = makeHarness();
      h.network.ensureImpl = async namespaceId => {
        entered.resolve();
        await gate.promise;
        return { netns: '/run/netns/ns-' + namespaceId };
      };
      const opening = h.manager.open(PROFILE, userActor());
      const oldSettled = opening.then(() => 'fulfilled' as const, error => error);
      await entered.promise;
      await h.manager.stop(PROFILE);
      const fresh = h.manager.open(PROFILE, userActor());
      const freshSettled = fresh.then(() => 'fulfilled' as const, error => error);
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(10000);
      const error = await freshSettled;
      expect(error).toMatchObject({ error: { code: 'EGRESS_BLOCKED', retryable: true } });
      gate.resolve();
      await oldSettled;
    } finally {
      vi.useRealTimers();
    }
  });

  it('启动把 AbortSignal 传到 vm.ensure、prepareNetwork、verifyNetwork 与 session.start，stop 时中止', async () => {
    const h = makeHarness();
    await h.manager.open(PROFILE, userActor());
    expect(h.vm.ensureOptions).toHaveLength(1);
    const ensureSignal = h.vm.ensureOptions[0]?.signal;
    const prepareIndex = h.vm.execs.findIndex(argv =>
      argv[0] === 'sh' && String(argv[3]).includes('ip netns add'));
    const verifyIndex = h.vm.execs.findIndex(argv => argv[0] === 'nsenter');
    expect(prepareIndex).toBeGreaterThanOrEqual(0);
    expect(verifyIndex).toBeGreaterThanOrEqual(0);
    const prepareSignal = h.vm.execOptions[prepareIndex]?.signal;
    const verifySignal = h.vm.execOptions[verifyIndex]?.signal;
    const startSignal = h.sims[0].startSignals[0];
    for (const signal of [ensureSignal, prepareSignal, verifySignal, startSignal]) {
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal!.aborted).toBe(false);
    }
    await h.manager.stop(PROFILE);
    for (const signal of [ensureSignal, prepareSignal, verifySignal, startSignal]) {
      expect(signal!.aborted).toBe(true);
    }
  });
});

describe('VmBrowserManager 独立复验整改：故障上报去重、retiring 账目与 dispose', () => {
  async function setupRetiringOnly(): Promise<Harness> {
    const gate = deferred<void>();
    const entered = deferred<void>();
    const h = makeHarness();
    let sandboxCloses = 0;
    h.sandbox.closeImpl = async () => {
      sandboxCloses++;
      if (sandboxCloses === 1) throw new Error('关闭失败');
    };
    const attach = h.network.attachBrowser.bind(h.network);
    let leaseCloses = 0;
    h.network.attachBrowser = async spec => {
      entered.resolve();
      await gate.promise;
      const lease = await attach(spec);
      return {
        verified: lease.verified,
        close: async () => {
          leaseCloses++;
          if (leaseCloses === 1) throw new Error('租约关闭失败');
          await lease.close();
        },
      };
    };
    const first = h.manager.open(PROFILE, userActor());
    const firstSettled = first.then(() => 'fulfilled' as const, error => error);
    await entered.promise;
    await expect(h.manager.stop(PROFILE)).rejects.toThrow('隔离浏览器尚未彻底停止');
    const second = h.manager.open(PROFILE, userActor());
    const secondSettled = second.then(() => 'fulfilled' as const, error => error);
    gate.resolve();
    expect(await firstSettled).toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
    expect(await secondSettled).toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
    return h;
  }

  it('被动故障与晚到清理失败同一实例只调用一次 onFailure', async () => {
    const gate = deferred<void>();
    const entered = deferred<void>();
    const h = makeHarness();
    const open = h.sandbox.openBrowser.bind(h.sandbox);
    h.sandbox.openBrowser = async spec => {
      entered.resolve();
      await gate.promise;
      return open(spec);
    };
    let closes = 0;
    h.sandbox.closeImpl = async () => {
      closes++;
      if (closes === 1) throw new Error('关闭失败');
    };
    const opening = h.manager.open(PROFILE, userActor());
    const settled = opening.then(() => 'fulfilled' as const, error => error);
    await entered.promise;
    h.egress.setInfo(PROFILE, { state: 'blocked' });
    await until(() => h.onFailure.mock.calls.length === 1);
    expect(h.onFailure).toHaveBeenCalledTimes(1);
    gate.resolve();
    expect(await settled).toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
    expect(h.sandbox.closeCalls).toBe(1);
    expect(h.onFailure).toHaveBeenCalledTimes(1);
    expect(h.onFailure).toHaveBeenCalledWith(PROFILE);
    expect(await h.manager.byProfiles([PROFILE])).toEqual([
      { profileId: PROFILE, label: LABEL, tabs: 0, effect: 'stop' },
    ]);
    await h.manager.stop(PROFILE);
    expect(h.sandbox.closeCalls).toBe(2);
    expect(removeCommands(h)).toHaveLength(1);
    expect(await h.manager.byProfiles([PROFILE])).toEqual([]);
    expect(h.onFailure).toHaveBeenCalledTimes(1);
  });

  it('byProfiles 在仅剩 retiring 实例时仍返回 stop', async () => {
    const h = await setupRetiringOnly();
    expect(h.onFailure).toHaveBeenCalledTimes(1);
    expect(await h.manager.byProfiles([PROFILE])).toEqual([
      { profileId: PROFILE, label: LABEL, tabs: 0, effect: 'stop' },
    ]);
    await h.manager.dispose();
  });

  it('dispose 停止仍有资源的 retiring 实例并关闭沙箱、移除 netns', async () => {
    const h = await setupRetiringOnly();
    expect(h.sandbox.closeCalls).toBe(2);
    expect(removeCommands(h)).toHaveLength(0);
    expect(await h.manager.byProfiles([PROFILE])).toEqual([
      { profileId: PROFILE, label: LABEL, tabs: 0, effect: 'stop' },
    ]);
    await h.manager.dispose();
    expect(h.sandbox.closeCalls).toBe(2);
    expect(removeCommands(h)).toHaveLength(1);
    expect(await h.manager.byProfiles([PROFILE])).toEqual([]);
    expect(h.onFailure).toHaveBeenCalledTimes(1);
  });

  it('同一实例连续收到多次被动故障只调用一次 onFailure', async () => {
    const h = makeHarness();
    await h.manager.open(PROFILE, userActor());
    h.sandbox.closeImpl = async () => { throw new Error('关闭失败'); };
    h.egress.setInfo(PROFILE, { state: 'blocked' });
    await until(() => h.sandbox.closeCalls === 1);
    expect(h.onFailure).toHaveBeenCalledTimes(1);
    const sim = h.sims[0];
    for (let i = 0; i < 3; i++) {
      h.egress.emit([PROFILE]);
      h.network.setState(NS, 'fault');
      h.vm.setStatus({ kind: 'wsl2', state: 'fault' });
      sim.fail();
    }
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(h.onFailure).toHaveBeenCalledTimes(1);
    expect(h.onFailure).toHaveBeenCalledWith(PROFILE);
    h.sandbox.closeImpl = undefined;
    await h.manager.stop(PROFILE);
    expect(await h.manager.byProfiles([PROFILE])).toEqual([]);
  });

  for (const [kind, failure] of [
    ['同步抛错', () => { throw new Error('回调同步失败'); }],
    ['返回被拒绝的 Promise', () => Promise.reject(new Error('回调异步失败'))],
  ] as const) {
    it(`onFailure ${kind} 时运行中故障仍完成清理且只上报一次`, async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
      process.on('unhandledRejection', onUnhandled);
      try {
        let reports = 0;
        const h = makeHarness({ onFailure: () => { reports++; return failure(); } });
        await h.manager.open(PROFILE, userActor());
        h.egress.setInfo(PROFILE, { state: 'blocked' });
        await until(async () => (await h.manager.byProfiles([PROFILE])).length === 0);
        expect(reports).toBe(1);
        expect(h.network.closedLeases).toBe(1);
        expect(removeCommands(h)).toHaveLength(1);
        expect(h.sandbox.closeCalls).toBe(1);
        expect(h.sims[0].stopCalls).toBe(1);
        for (let i = 0; i < 3; i++) {
          h.egress.emit([PROFILE]);
          h.network.setState(NS, 'fault');
          h.vm.setStatus({ kind: 'wsl2', state: 'fault' });
        }
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(reports).toBe(1);
        await h.manager.stop(PROFILE);
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(await h.manager.byProfiles([PROFILE])).toEqual([]);
        expect(reports).toBe(1);
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it(`onFailure ${kind} 时晚到清理失败仍记录去重并可重试停止`, async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
      process.on('unhandledRejection', onUnhandled);
      try {
        const gate = deferred<void>();
        const entered = deferred<void>();
        let reports = 0;
        const h = makeHarness({ onFailure: () => { reports++; return failure(); } });
        const open = h.sandbox.openBrowser.bind(h.sandbox);
        h.sandbox.openBrowser = async spec => {
          entered.resolve();
          await gate.promise;
          return open(spec);
        };
        const opening = h.manager.open(PROFILE, userActor());
        const settled = opening.then(() => 'fulfilled' as const, error => error);
        await entered.promise;
        await h.manager.stop(PROFILE);
        h.sandbox.closeImpl = async () => {
          h.sandbox.closeImpl = undefined;
          throw new Error('关闭失败');
        };
        gate.resolve();
        expect(await settled).toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
        await until(() => reports === 1);
        expect(reports).toBe(1);
        expect(await h.manager.byProfiles([PROFILE])).toEqual([
          { profileId: PROFILE, label: LABEL, tabs: 0, effect: 'stop' },
        ]);
        await h.manager.stop(PROFILE);
        expect(h.sandbox.closeCalls).toBe(2);
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(await h.manager.byProfiles([PROFILE])).toEqual([]);
        expect(reports).toBe(1);
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });
  }
});
