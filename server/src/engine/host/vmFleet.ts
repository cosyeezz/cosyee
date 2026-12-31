import { LineService } from '../../egress/lines.js';
import { migrateLines } from '../../egress/lineStore.js';
import { TopologyStore } from '../../egress/store.js';
import { isDeepStrictEqual } from 'node:util';
import type { AccountRef, VmDirectory, VmInstanceView } from '@cosyee/shared';
import { fault, type RouteResolver } from '../contract.js';
import { RuntimeGate } from '../runtime/gate.js';
import { VmRegistry, createInstanceHost, unregisterInstance } from '../../vm/instances.js';
import { openTerminal } from '../../vm/terminal.js';
import { validateDirectories } from '../../vm/directories.js';
import { blockedVm, openProcessPlacement, type PlacementSources, type ProcessPlacement } from './processPlacement.js';
import { routeBindings } from './virtualPlacement.js';

type Unit = Awaited<ReturnType<typeof openProcessPlacement>>;
export interface VmFleet {
  forAccount(ref: AccountRef): Unit;
  forVm(id: string): Unit;
  list(target?: AccountRef): Promise<VmInstanceView[]>;
  action(body: unknown): Promise<void>;
  preflightRemove?: (ref: AccountRef, vmId: string) => void;
  forgetGuestVm?: (id: string) => void;
  removeAccount?: (ref: AccountRef, vmId: string) => Promise<void>;
  boundAccounts?: (vmId: string) => { ref: AccountRef; label?: string }[];
  logins?: (id: string) => string[];
  cancelLogin?: (flowId: string) => Promise<void>;
  has(id: string): boolean;
}

/** 单个服务持有根拓扑锁。各机使用独立拓扑、生命周期、命令行管理器与磁盘，账号互斥锁跨机共享。 */
export async function openVmFleet(home: string, setting: string, sources: PlacementSources): Promise<ProcessPlacement> {
  const registry = await VmRegistry.open(home);
  const store = new TopologyStore(home, 'global');
  const unlock = await store.hold();
  const initial = await migrateLines(store, [home, ...registry.list().map(row => registry.homeFor(row.id))])
    .catch(async error => { await unlock(); throw error; });
  let lines: LineService | undefined;
  const library = () => lines?.config ?? initial;
  const gate = new RuntimeGate();
  const units = new Map<string, Unit>();
  const listeners = new Set<(refs: AccountRef[]) => void>();
  const off = new Map<string, () => void>();
  const suspended = new Set<string>();
  const notify = (refs: AccountRef[]) => {
    for (const cb of listeners) {
      try { cb(refs); } catch { /* 单个监听者不能中断其他账号的路由失效通知。 */ }
    }
  };
  const summary = (rows: { ref: AccountRef; label?: string }[]) => rows.map(({ ref, label }) => ({
    type: ref.type, accountId: ref.accountId, ...(label !== undefined && { name: label }),
  }));
  const accounts = async (id: string) => (await sources.accounts?.() ?? []).filter(a =>
    sources.places.placeOf(a.ref) === 'vm' && sources.places.vmIdOf?.(a.ref) === id);
  const forVm = (id: string): Unit => {
    const unit = units.get(id);
    if (!unit || suspended.has(id)) throw fault('EGRESS_BLOCKED', '指定虚拟机不存在或正在维护，请检查账号运行位置');
    return unit;
  };
  const idOf = (ref: AccountRef) => {
    const targets = [...units].filter(([, u]) => u.topology.loginTargets.lookup(ref));
    if (targets.length > 1) throw fault('EGRESS_BLOCKED', '账号登录位置冲突');
    if (targets.length) return targets[0]![0];
    const id = sources.places.vmIdOf?.(ref);
    if (!id) throw fault('EGRESS_BLOCKED', '请先为账号选择虚拟机和出口');
    return id;
  };
  const forAccount = (ref: AccountRef) => forVm(idOf(ref));
  const route: RouteResolver = {
    routeOf(ref) {
      if (sources.places.placeOf(ref) !== 'vm') return root.route.routeOf(ref);
      const vmId = idOf(ref);
      const selected = forVm(vmId).route.routeOf(ref);
      if (selected.place !== 'vm') throw fault('EGRESS_BLOCKED', '账号运行位置已变化');
      return { ...selected, vmId };
    },
    onChange(cb) { listeners.add(cb); return () => listeners.delete(cb); },
  };
  const bindings = routeBindings(route, { bindings: {
    namespaceOf: ref => forAccount(ref).topology.bindings.namespaceOf(ref),
    info: ref => forAccount(ref).topology.bindings.info(ref), onChange: route.onChange,
  } });
  function occupants(id: string, rows: { ref: AccountRef }[]) {
    const uses: VmInstanceView['uses'] = units.get(id)?.topology.lifecycle.occupants() ?? [];
    // 启动中的任务可能已进入账号门禁，但尚未取得虚拟机租约，也必须参与确认快照。
    for (const { ref } of rows) {
      for (const { label, sessionId } of gate.holders(ref)) {
        if (sessionId && uses.some(u => u.id === sessionId || u.id === `${u.kind}:${sessionId}`)) continue;
        uses.push({ kind: label, id: sessionId ?? `${ref.type}:${ref.accountId}` });
      }
    }
    // 等待查重或安装的登录可能暂时没有沙箱租约，仍须列在影响范围中。
    for (const flowId of fleet.logins?.(id) ?? []) {
      if (!uses.some(u => u.kind === 'login' && u.id === flowId)) uses.push({ kind: 'login', id: flowId });
    }
    return uses;
  }
  let busy = false;
  let closed = false;
  let root: Unit;
  const fleet: VmFleet = {
    forVm, forAccount, has: id => units.has(id),
    async list(target) {
      // 输入框发送只核对实际账号的持久化停机意图，不探测 WSL 或枚举其他账号。
      if (target) {
        if (sources.places.placeOf(target) !== 'vm') return [];
        const id = sources.places.vmIdOf?.(target);
        if (!id) return [];
        const { lifecycle } = forVm(id).topology;
        return [{ ...registry.get(id), status: lifecycle.status(), manuallyStopped: lifecycle.manuallyStopped(),
          uses: [], accounts: summary([{ ref: target }]) }];
      }
      return Promise.all(registry.list().map(async instance => {
        const unit = units.get(instance.id);
        const rows = fleet.boundAccounts?.(instance.id) ?? await accounts(instance.id);
        const status = await unit?.vm.status().catch(() => undefined);
        return { ...instance, status: status ?? { kind: 'none' as const, state: 'fault' as const, reason: '无法读取实例状态' },
          manuallyStopped: unit?.topology.lifecycle.manuallyStopped() ?? true,
          uses: occupants(instance.id, rows), accounts: summary(rows) };
      }));
    },
    async action(body) {
      if (busy || closed || lines?.applying) throw fault('CONFLICT', '虚拟机管理操作进行中');
      if (!body || typeof body !== 'object') throw fault('INVALID_ARGUMENT', '无效的虚拟机操作');
      const { id, action, force, name, directories, expected } = body as Record<string, unknown>;
      if (typeof id !== 'string' || typeof action !== 'string') throw fault('INVALID_ARGUMENT', '请选择虚拟机');
      busy = true;
      try {
        if (action === 'create' || action === 'rename') {
          if (typeof name !== 'string') throw fault('INVALID_ARGUMENT', '请输入虚拟机名称');
          if (action === 'rename') { await registry.rename(id, name); return; }
          const row = await registry.create(name);
          try { await add(row.id); } catch (error) { await registry.remove(row.id); throw error; }
          return;
        }
        const instance = registry.get(id);
        if (action === 'directories') {
          if (!Array.isArray(directories)) throw fault('INVALID_ARGUMENT', '目录列表无效');
          await registry.setDirectories(id, await validateDirectories(directories as VmDirectory[], home));
          return;
        }
        const unit = forVm(id);
        const lc = unit.topology.lifecycle;
        if (action === 'terminal') return await openTerminal(instance.distro, unit.vm, lc);
        if (action === 'start' || action === 'install' || action === 'update') {
          if (action === 'update') {
            if (lc.activeUses()) throw fault('CONFLICT', '请先结束该机任务再更新');
            if (lc.status().state === 'running') await lc.sleep();
          }
          await lc.start();
          return;
        }
        if (action === 'sleep') return await lc.sleep();
        if (action !== 'stop' && action !== 'delete') throw fault('INVALID_ARGUMENT', '未知虚拟机操作');
        const rows = fleet.boundAccounts?.(id) ?? await accounts(id);
        const uses = occupants(id, rows);
        const confirmed = summary(rows);
        const checkRoster = async (remaining: typeof confirmed) => {
          const current = fleet.boundAccounts?.(id) ?? await accounts(id);
          if (!isDeepStrictEqual(summary(current), remaining)) {
            throw fault('CONFLICT', '关联账号已变化，请重新确认');
          }
        };
        if ((force === true || expected !== undefined) && !isDeepStrictEqual(expected, { accounts: confirmed, uses })) {
          throw fault('CONFLICT', '关联账号或运行任务已变化，请重新确认');
        }
        if (force !== true && (uses.length || (action === 'delete' && rows.length))) {
          throw fault('CONFLICT', '虚拟机仍有任务或关联账号，请核对后确认强制操作');
        }
        if (action === 'delete' && rows.length && !fleet.removeAccount) throw fault('CONFLICT', '账号服务尚未就绪');
        suspended.add(id);
        try {
          // 先排空并停机，避免停机失败却已清除凭据。维护期间路由阻断新任务。
          if (force === true) {
            for (const flowId of fleet.logins?.(id) ?? []) await fleet.cancelLogin?.(flowId);
            await Promise.all(rows.map(({ ref }) => gate.exclusive(ref, '强制停止虚拟机', async () => {})));
          }
          await checkRoster(confirmed);
          await lc.stop();
          if (action === 'delete') {
            await checkRoster(confirmed);
            // 先检查整批可知的阻碍，再清除第一份凭据；实际清除时仍逐项复核。
            for (const { ref } of rows) fleet.preflightRemove?.(ref, id);
            for (const [index, { ref }] of rows.entries()) {
              await gate.exclusive(ref, '删除虚拟机', async () => {
                await checkRoster(confirmed.slice(index));
                await fleet.removeAccount!(ref, id);
              });
            }
            await checkRoster([]);
            await unregisterInstance(instance, home);
            // 保留注册表条目直到意图清除成功，失败可再次删除。
            fleet.forgetGuestVm?.(id);
            await registry.remove(id);
            units.delete(id);
            off.get(id)?.(); off.delete(id);
            // 根目录锁由服务持有到退出；旧标识立即失效。
            if (unit !== root) await unit.close();
            notify(rows.map(row => row.ref));
          }
        } finally { suspended.delete(id); }
      } finally { busy = false; }
    },
  };
  function attach(id: string, unit: Unit) {
    unit.topology.fleet = fleet;
    unit.topology.lines = lines;
    units.set(id, unit);
    off.set(id, unit.route.onChange(notify));
  }
  async function add(id: string) {
    const instance = registry.get(id);
    const unit = await openProcessPlacement(registry.homeFor(id), setting, {
      ...sources, library, sharedGate: gate, instanceId: id, instanceHost: createInstanceHost(instance, home), instanceName: () => registry.get(id).name,
      accounts: () => accounts(id), directories: () => registry.get(id).directories,
      browsers: { list: async () => [], byProfiles: async () => [], stop: async () => {}, onChange: () => () => {} }, push: undefined,
    });
    if (unit.routing.sandbox) unit.routing.sandbox.skillApi = () => root.routing.sandbox!.skillApi!();
    attach(id, unit);
  }
  const legacy = registry.list().find(row => row.id === 'legacy');
  root = await openProcessPlacement(home, setting, { ...sources, library, sharedGate: gate, instanceId: 'legacy',
    instanceHost: legacy ? sources.instanceHost : blockedVm('原虚拟机已删除'),
    instanceName: () => legacy && units.has('legacy') ? registry.get('legacy').name : '原虚拟机', accounts: () => accounts('legacy'),
    directories: () => registry.get('legacy').directories }).catch(async error => { await unlock(); throw error; });
  root.topology.fleet = fleet;
  lines = root.topology.lines = new LineService(store, initial, root.topology,
    () => new Map([...units].map(([id, unit]) => [id, unit.topology])),
    () => !busy && !closed && registry.list().length === units.size);
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const unsubscribe of off.values()) unsubscribe();
    lines?.close();
    await Promise.allSettled([...new Set([root, ...units.values()])].map(u => u.close()));
    await unlock();
  };
  try {
    for (const row of registry.list()) {
      if (row.id === 'legacy') attach(row.id, root);
      else await add(row.id).catch(() => console.warn('[vm] 实例无法打开', row.id));
    }
    const routing: ProcessPlacement['routing'] = { ...root.routing, bindings, route,
      forAccount: ref => forAccount(ref).routing, forVm: id => forVm(id).routing };
    return { ...root, fleet, forAccount, forVm, route, routing, close };
  } catch (error) { await close(); throw error; }
}
