import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { AccountCapabilities, AccountKind, Route, TopologyNode } from '@cosyee/shared';
import { Button, Dialog, Select } from '../kit';
import { KINDS, routeLabel } from './logic';
import { listVms } from './vmApi';
import type { ManageClient } from './client';

type Location = { id: string; name: string };
export function useAccountRoutes(client: ManageClient, nodes: TopologyNode[]) {
  const [machines, setMachines] = useState<Location[] | null>();
  const pending = useRef<Promise<void> | null>(null);
  function load() {
    return pending.current ??= (client.listLocations?.() ?? listVms()).then(setMachines, () => setMachines(null))
      .finally(() => { pending.current = null; });
  }
  function info(route: Route) {
    const vm = route.place === 'vm' && machines?.find(m => m.id === route.vmId);
    const error = route.place === 'host' ? undefined : !route.vmId ? '缺少虚拟机信息'
      : machines && !vm ? '虚拟机不存在' : route.via === 'unset' ? '未指定线路' : undefined;
    return { label: routeLabel(route, nodes, vm ? vm.name : undefined), error };
  }
  return { machines, nodes, load, info };
}
export const AccountRoutes = createContext<ReturnType<typeof useAccountRoutes> | null>(null);
export function useRoutes() { return useContext(AccountRoutes)!; }

export function RouteMenu({ kind, capabilities, vmId, switchKind, onPick, close }: {
  kind: AccountKind; capabilities?: AccountCapabilities; vmId?: string;
  switchKind(kind: AccountKind): void; onPick(route: Route): void; close(): void;
}) {
  const { machines, nodes, load } = useRoutes();
  const [location, setLocation] = useState(vmId ? `vm:${vmId}` : '');
  const [line, setLine] = useState('');
  const canVm = capabilities?.places.includes('vm');
  useEffect(() => { if (canVm) void load(); }, [canVm]);
  const places = [
    ...(capabilities?.places.includes('host') ? [{ value: 'host', label: '本机' }] : []),
    ...(canVm ? machines ?? [] : []).map(m => ({ value: `vm:${m.id}`, label: m.name })),
  ];
  const lines = [{ value: 'direct', label: '直连', disabled: false },
    ...(location === 'host' ? [] : nodes).map(n => ({ value: `node:${n.id}`, label: n.name, disabled: n.state === 'failed' }))];
  const valid = places.some(p => p.value === location) && lines.some(l => l.value === line && !l.disabled);
  const select = () => {
    if (!valid) return;
    const id = location.slice(3);
    onPick(location === 'host' ? { place: 'host' } : line === 'direct' ? { place: 'vm', vmId: id, via: 'direct' }
      : { place: 'vm', vmId: id, via: 'node', nodeId: line.slice(5) });
  };
  return <Dialog title={vmId ? '原线路已删除或已过期' : '新增账号'} dismiss="outside" onClose={close} className="cz-mg-login"
    footer={d => <><Button onClick={d.close}>取消</Button><Button variant="primary" disabled={!valid} onClick={select}>继续</Button></>}>
    {!vmId && <>
      <label className="ui-field">引擎<Select aria-label="账号类型" value={kind} onValueChange={switchKind} options={KINDS.map(k => ({ value: k.kind, label: k.title }))} /></label>
      <label className="ui-field">位置<Select aria-label="位置" placeholder="选择位置" value={location} options={places}
        onValueChange={next => { setLocation(next); setLine(''); }} /></label>
    </>}
    <label className="ui-field">线路<Select aria-label="线路" placeholder="选择线路" value={line} disabled={!location} options={lines} onValueChange={setLine} /></label>
    {canVm && machines === null && <Button size="sm" onClick={load}>重新读取虚拟机</Button>}
  </Dialog>;
}
