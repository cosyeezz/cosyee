// 选线路的菜单：按 AccountCapabilities 展示可用位置与不可用原因，不硬编码引擎名单。
import { useRef, type ReactElement } from 'react';
import type { AccountCapabilities, Route, TopologyNode } from '@cosyee/shared';
import { Latency } from '../evolve/topology/NodePicker';
import { Icon } from '../icons/Icon';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../kit';
import { HOST_ROUTE, sameRoute, VM_DIRECT_ROUTE } from './logic';
import { NodeIcon } from './NodeIcon';

export function RouteMenu({
  capabilities,
  nodes,
  label,
  current,
  nodesOnly = false,
  moveVmBlockReason,
  children,
  onPick,
  onAddNode,
}: {
  capabilities?: AccountCapabilities;
  nodes: readonly TopologyNode[];
  label: string;
  /** 正在用的线路，标出来且不能再选 */
  current?: Route;
  nodesOnly?: boolean;
  /** 本机默认账号不允许迁到虚拟机时的明确说明 */
  moveVmBlockReason?: string | null;
  children: ReactElement;
  onPick: (route: Route) => void;
  onAddNode: () => void;
}) {
  const places = capabilities?.places ?? [];
  const canHost = places.includes('host');
  const canVmByCap = places.includes('vm');
  const vmBlockReason = !canVmByCap
    ? (capabilities?.vmUnavailableReason ?? '此类账号暂时只能在本机运行')
    : (moveVmBlockReason ?? null);
  const canVm = canVmByCap && !moveVmBlockReason;
  const pickedRef = useRef(false);
  const sub = nodesOnly ? undefined : 'cz-mg-menu__sub';

  const item = (
    route: Route,
    key: string,
    icon: ReactElement,
    name: string,
    hint: ReactElement | string,
    disabledExtra?: boolean,
  ) => {
    const using = !!current && sameRoute(current, route);
    return (
      <DropdownMenuItem
        key={key}
        className={route.place === 'vm' ? sub : undefined}
        disabled={using || disabledExtra}
        onSelect={() => {
          pickedRef.current = true;
          onPick(route);
        }}
      >
        <span className="cz-mg-menu__ico">{icon}</span>
        <span className="ui-menu__label" title={name}>{name}</span>
        <span className="cz-mg-menu__hint">{using ? '正在用' : hint}</span>
      </DropdownMenuItem>
    );
  };

  return (
    <DropdownMenu onOpenChange={(open) => { if (open) pickedRef.current = false; }}>
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="cz-mg-menu"
        aria-label={label}
        onCloseAutoFocus={(e) => {
          // 选中菜单项后常会立即打开二级弹窗或切换标签，阻止 Radix 把焦点拉回触发按钮
          if (pickedRef.current) {
            pickedRef.current = false;
            e.preventDefault();
          }
        }}
        onEscapeKeyDown={(e) => e.stopImmediatePropagation()}
      >
        {!nodesOnly && places.length === 0 && (
          <div className="cz-mg-menu__warn" role="status">
            当前类型暂无可用的运行位置
          </div>
        )}
        {!nodesOnly && places.length > 0 && (
          <>
            {canHost
              ? item(HOST_ROUTE, 'host', <Icon name="host-pc" size={21} />, '本机', '使用本机网络')
              : (
                <div className="cz-mg-menu__group is-disabled">
                  <span className="cz-mg-menu__ico"><Icon name="host-pc" size={21} /></span>
                  <span className="ui-menu__label">本机</span>
                  <span className="cz-mg-menu__hint">暂不支持</span>
                </div>
              )}
            <DropdownMenuSeparator />
            <div className={`cz-mg-menu__group${canVm ? '' : ' is-disabled'}`}>
              <span className="cz-mg-menu__ico"><Icon name="vm" size={21} /></span>
              <span className="ui-menu__label">虚拟机</span>
              <span className="cz-mg-menu__hint">{canVm ? '选连接方式' : '暂不可用'}</span>
            </div>
            {!canVm && vmBlockReason && (
              <div className={`cz-mg-menu__warn${sub ? ` ${sub}` : ''}`} role="note">
                {vmBlockReason}
              </div>
            )}
            {canVm && item(VM_DIRECT_ROUTE, 'direct', <Icon name="direct" size={21} />, '直连', '出口与本机相同')}
          </>
        )}
        {(nodesOnly || canVm) && (
          <>
            {nodes.map((n) => item(
              { place: 'vm', via: 'node', nodeId: n.id },
              n.id,
              <NodeIcon node={n} />,
              n.name,
              <Latency node={n} />,
            ))}
            <DropdownMenuItem className={sub} onSelect={() => { pickedRef.current = true; onAddNode(); }}>
              <span className="cz-mg-menu__ico"><Icon name="node-add" size={21} /></span>
              <span className="ui-menu__label">添加代理节点</span>
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
