// 统一配置页（账号 / 代理节点 / 虚拟机）的界面辅助类型；领域类型全部来自 @cosyee/shared。
import type { ReactNode } from 'react';
import type {
  EngineVmStatus,
  LoginFlowView,
  TopologyNode,
  TopologySubscription,
} from '@cosyee/shared';
import type { RowSummary } from '../sidebar/AccountManagerRow';

export type ManageTab = 'accounts' | 'nodes' | 'vm';

/** 账号在列表行里的可选展示补充（额度/套餐等由 8c 额度服务提供） */
export interface AccountDisplayMeta {
  title?: string;
  plan?: string | null;
  note?: string;
  summary?: RowSummary;
  detail?: ReactNode;
  problemText?: string | null;
}

/** 代理节点与虚拟机环境快照 */
export interface ManageEnvironment {
  nodes: TopologyNode[];
  subscriptions: TopologySubscription[];
  vm: EngineVmStatus;
  /** 运行 Cosyee 的电脑名，说明管理员确认弹在哪台电脑 */
  hostName?: string;
}

/** 登录页画面由外部提供（例如内置浏览器画面流）；没有时不渲染额外画框 */
export type RenderLoginView = (flow: LoginFlowView) => ReactNode;
