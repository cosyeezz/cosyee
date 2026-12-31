import { createContext, useContext, useEffect, useRef, useState, type ReactElement } from 'react';
import { DIRECT_NAMESPACE_ID, type AccountCapabilities, type Route, type TopologyView, type VmInstanceView } from '@cosyee/shared';
import { Latency } from '../evolve/topology/NodePicker';
import { Icon } from '../icons/Icon';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuSubContent } from '../kit/DropdownMenu';
import { HOST_ROUTE, routeLabel, sameRoute } from './logic';
import { NodeIcon } from './NodeIcon';
import { listVms, vmTopology } from './vmApi';

// 同一次打开管理页共享机名及该机拓扑；只读取正在查看或选择的实例。
export function useAccountRoutes() {
  const [machines, setMachines] = useState<VmInstanceView[] | null>();
  const [views, setViews] = useState(new Map<string, TopologyView | null>());
  const pending = useRef(new Map<string, Promise<void>>());
  function load(id = '') {
    const current = pending.current.get(id);
    if (current) return current;
    const request = id
      ? vmTopology(id).catch(() => null).then(view => setViews(old => new Map(old).set(id, view)))
      : listVms().catch(() => null).then(setMachines);
    pending.current.set(id, request);
    return request.finally(() => pending.current.delete(id));
  }
  function info(route: Route) {
    if (route.place === 'host') return { label: '本机直连', nodes: [], error: undefined };
    const id = route.vmId;
    const vm = machines?.find(m => m.id === id);
    const view = id ? views.get(id) : undefined;
    const nodes = view?.nodes ?? [];
    const node = route.via === 'node' ? nodes.find(n => n.id === route.nodeId) : undefined;
    const error = !id ? '请先选择运行位置和出口'
      : machines === undefined ? '正在读取虚拟机…'
      : machines === null ? '无法读取虚拟机列表'
      : !vm ? '虚拟机不存在，请重新选择'
      : route.via === 'unset' ? '请先选择出口'
      : view === undefined ? '正在读取该机线路…'
      : view === null ? '无法读取该机线路'
      : view.blocked || (route.via === 'node' && (!node || node.state === 'failed') ? '指定线路不可用，请重新选择' : undefined);
    return { label: routeLabel(route, nodes, vm?.name), nodes, error };
  }
  return { machines, views, load, info };
}
export const AccountRoutes = createContext<ReturnType<typeof useAccountRoutes> | null>(null);
export function useRoutes() { return useContext(AccountRoutes)!; }

export function RouteMenu({ capabilities, label, current, nodesOnly, children, onPick, initiallyOpen }: {
  capabilities?: AccountCapabilities;
  label: string;
  current?: Route;
  nodesOnly?: boolean;
  children: ReactElement;
  onPick: (route: Route) => void;
  initiallyOpen?: boolean;
}) {
  const { machines, views, load } = useRoutes();
  const [open, setOpen] = useState(!!initiallyOpen);
  const [selected, setSelected] = useState('');
  const [ready, setReady] = useState('');
  const sequence = useRef(0);
  const picked = useRef(false);
  const canVm = capabilities?.places.includes('vm');
  useEffect(() => {
    if (open && canVm) void load();
  }, [open, canVm]);
  const using = (r: Route) => !!current && sameRoute(current, r);
  const pick = (route: Route) => { picked.current = true; onPick(route); };
  const available = !open ? [] : !nodesOnly ? machines : machines?.filter(m => current?.place === 'vm' && current.vmId === m.id);
  return <DropdownMenu open={open} onOpenChange={next => {
    setOpen(next); setSelected(''); setReady(''); ++sequence.current;
    if (next) picked.current = false;
  }}>
    <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="cz-mg-menu" aria-label={label}
      onCloseAutoFocus={e => { if (picked.current) e.preventDefault(); }} onEscapeKeyDown={e => e.stopImmediatePropagation()}>
      {!nodesOnly && capabilities?.places.includes('host') && <DropdownMenuItem disabled={using(HOST_ROUTE)} onSelect={() => pick(HOST_ROUTE)}>
        <span className="cz-mg-menu__ico"><Icon name="host-pc" size={21} /></span>
        <span className="ui-menu__label">本机直连</span>
      </DropdownMenuItem>}
      <div className="cz-mg-menu__group">虚拟机 · 选择出口</div>
      {!canVm || !available?.length ? <div className="cz-mg-menu__warn" role="status">
        {!capabilities?.places.length ? '当前类型暂无可用的运行位置' : !canVm ? capabilities?.vmUnavailableReason ?? '此类型暂不支持虚拟机' : machines === null ? '读取虚拟机失败，请重新打开' : !machines ? '正在读取虚拟机…' : nodesOnly ? '原虚拟机不存在' : '请先在虚拟机管理中添加实例'}
      </div> : available.map(vm => {
        const view = ready === vm.id ? views.get(vm.id) : undefined;
        const direct: Route = { place: 'vm', vmId: vm.id, via: 'direct' };
        return <DropdownMenuSub key={vm.id} open={selected === vm.id} onOpenChange={next => {
          setSelected(old => next ? vm.id : old === vm.id ? '' : old);
          if (next) {
            const seq = ++sequence.current;
            setReady('');
            void load(vm.id).then(() => { if (seq === sequence.current) setReady(vm.id); });
          }
        }}>
          <DropdownMenuSubTrigger><span className="cz-mg-menu__ico"><Icon name="vm" size={21} /></span>{vm.name}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="cz-mg-menu" aria-label={`${vm.name} 的出口`}>
            {!view || view.blocked ? <div className="cz-mg-menu__warn" role="status">{view?.blocked || (view === null ? '读取线路失败，请重试' : '正在读取线路…')}</div> : <>
              <DropdownMenuItem key={DIRECT_NAMESPACE_ID} disabled={using(direct)} onSelect={() => pick(direct)}>
                <span className="cz-mg-menu__ico"><Icon name="direct" size={21} /></span>直连
              </DropdownMenuItem>
              {view.nodes.map(node => {
                const route: Route = { place: 'vm', vmId: vm.id, via: 'node', nodeId: node.id };
                return <DropdownMenuItem key={`node:${node.id}`} disabled={using(route) || node.state === 'failed'} onSelect={() => pick(route)}>
                  <span className="cz-mg-menu__ico"><NodeIcon node={node} /></span><span className="ui-menu__label">{node.name}</span>
                  <span className="cz-mg-menu__hint">{node.state === 'failed' ? '不可用' : <Latency node={node} />}</span>
                </DropdownMenuItem>;
              })}
            </>}
          </DropdownMenuSubContent>
        </DropdownMenuSub>;
      })}
    </DropdownMenuContent>
  </DropdownMenu>;
}
