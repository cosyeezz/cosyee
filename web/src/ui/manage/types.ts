// 统一配置页（账号 / 代理节点 / 虚拟机）的界面辅助类型；领域类型全部来自 @cosyee/shared。
import type { ReactNode } from 'react';
import type {
  AccountRow, EngineVmStatus,
  LoginFlowView,
  TopologyNode,
  TopologySubscription,
  UsageSeverity,
} from '@cosyee/shared';
import type { RowSummary } from '../sidebar/AccountManagerRow';

export type ManageTab = 'user' | 'nodes' | 'vm' | 'models' | 'accounts' | 'usage';

/** 从别的页签跳到某台虚拟机；member 是要在拓扑里高亮的账号 */
export interface VmTarget { vmId: string; view: 'overview' | 'topology'; member?: { engine: string; id: string } }

/** 单条额度窗口输入（统一用 @cosyee/shared 的 quotaSeverity 计算严重度） */
export interface AccountQuotaItem {
  key: string;
  label: string;
  /** 已用百分比 0–100 */
  usedPercent: number | null;
  /** 上游明确上报的严重度（如 'critical' 表示上游拒绝请求），只会加重颜色 */
  reported?: UsageSeverity;
  rejected?: boolean;
  resetsAt?: number | null;
}

/** 账号在列表行里的可选展示补充（额度/套餐等由 8c 额度服务提供） */
export interface AccountDisplayMeta {
  row?: AccountRow;
  title?: string;
  plan?: string | null;
  note?: string;
  flag?: { text: string; tone: 'warn' | 'danger' };
  summary?: RowSummary;
  quotaWindows?: readonly AccountQuotaItem[];
  detail?: ReactNode;
  problemText?: string | null;
}

/** 代理节点与虚拟机环境快照 */
export interface ManageEnvironment {
  version?: number;
  blocked?: string;
  readOnly?: boolean;
  nodes: TopologyNode[];
  subscriptions: TopologySubscription[];
  vm: EngineVmStatus;
  /** 运行 Cosyee 的电脑名，说明管理员确认弹在哪台电脑 */
  hostName?: string;
}

/** 登录页画面由外部提供（例如内置浏览器画面流）；没有时不渲染额外画框 */
export type RenderLoginView = (flow: LoginFlowView) => ReactNode;

/** 页面顶部统一提示条（普通消息 / 失败原因） */
export interface PageNotice {
  text: string;
  tone?: 'info' | 'danger';
}

/** 三个配置页共用的异步操作执行器：防重复点、统一捕错提示、完成后独立刷新列表 */
export type RunManageTask = <T = void>(
  key: string,
  task: () => Promise<T>,
  options?: {
    pending?: string;
    success?: string | ((result: T) => string | null | undefined);
    refresh?: boolean;
  },
) => Promise<T | null>;

export type SnapshotState = 'loading' | 'ready' | 'error';
