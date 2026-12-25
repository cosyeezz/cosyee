import type { AccountRef } from '@cosyee/shared';

/** 账号现在的运行位置和出口。unset 表示还没选网络，不能当成直连 */
export type Route =
  | { place: 'host' }
  | { place: 'vm'; via: 'direct' }
  | { place: 'vm'; via: 'node'; nodeId: string }
  | { place: 'vm'; via: 'unset' };

/** 查询位置的唯一入口。只读账号表和网络配置，不启动虚拟机 */
export interface RouteResolver {
  routeOf(ref: AccountRef): Route;
  onChange(cb: (refs: AccountRef[]) => void): () => void;
}
