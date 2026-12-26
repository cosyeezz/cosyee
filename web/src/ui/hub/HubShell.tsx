// 管家模式外壳：居中会话流 + 右上任务胶囊（点开右侧抽屉）+ 磨砂输入框。
// 数据全由 props 传入；后端（前台 / 调度 / 任务表）接入前 MainApp 不传，界面显示空态。
// 入口：app/MainApp.tsx 在 mode === 'hub' 时渲染它，替代三栏 AppShell。演示：?dev=fleet-demo。
import { useCallback, useEffect, useState } from 'react';
import { Icon } from '../icons/Icon';
import { IconButton } from '../kit';
import { HubComposer } from './HubComposer';
import { HubFlow } from './HubFlow';
import { ItemsCapsule } from './ItemsCapsule';
import { ItemsDrawer } from './ItemsDrawer';
import { ModeSwitch } from './ModeSwitch';
import { WorkspaceDialog } from './WorkspaceDialog';
import type { FlowEntry, HubAction, HubItem, SendTarget, TaskTab, Workspace } from './types';
import './hub.css';
import './task.css';

const NO_ITEMS: HubItem[] = [];
const NO_FLOW: FlowEntry[] = [];
const NO_WORKSPACES: Workspace[] = [];
const AUTO: SendTarget = { kind: 'auto' };

export type HubView = 'none' | 'list' | 'workspaces' | number;

export interface HubShellProps {
  /** 无客户端标题栏时在顶栏左侧放「工作台 | 管家」切换 */
  showModeSwitch: boolean;
  items?: HubItem[];
  flow?: FlowEntry[];
  workspaces?: Workspace[];
  /** 不传时输入框不可发送（前台未接入） */
  onSend?: (text: string, target: SendTarget) => void;
  /** 卡片回复：按任务 ID 直投执行方 */
  onReply?: (itemId: number, text: string) => void;
  /** 歧义候选：id 为 null 表示「都不是，新开一件」 */
  onPick?: (entryKey: string, itemId: number | null) => void;
  /** 匹配 / 意图 / 决定 / 交付卡和工作空间上的操作 */
  onAction?: (a: HubAction) => void;
  /** 在工作台打开该任务的会话 */
  onOpenSession?: (itemId: number) => void;
  /** 倒计时倍速，0 为停住；默认 1 */
  countdownRate?: number;
  /** 从外部打开某个面板；seq 变化时生效 */
  openRequest?: { view: HubView; tab?: TaskTab; seq: number };
  /** 打开账号、代理节点和虚拟机的统一配置（ui/manage）；不传时不显示入口 */
  onOpenSettings?: () => void;
}

export function HubShell({
  showModeSwitch, items = NO_ITEMS, flow = NO_FLOW, workspaces = NO_WORKSPACES,
  onSend, onReply, onPick, onAction, onOpenSession, countdownRate, openRequest, onOpenSettings,
}: HubShellProps) {
  const [view, setView] = useState<HubView>('none');
  const [target, setTarget] = useState<SendTarget>(AUTO);
  const close = useCallback(() => setView('none'), []);
  useEffect(() => {
    if (openRequest) setView(openRequest.view);
    // 只认 seq：同一个 view 再次请求也要生效
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRequest?.seq]);
  const drawer = view === 'workspaces' ? 'none' : view;

  return (
    <div className="cz-hub">
      <header className="cz-hub__top">
        {showModeSwitch && <ModeSwitch mode="hub" />}
        <span className="cz-hub-grow" />
        {onOpenSettings && (
          <IconButton aria-label="管理账号、代理节点和虚拟机" onClick={onOpenSettings}><Icon name="settings" size={16} /></IconButton>
        )}
        <ItemsCapsule items={items} open={drawer !== 'none'} onClick={() => setView(drawer === 'none' ? 'list' : 'none')} />
      </header>

      <main className="cz-hub__main">
        <div className="cz-hub__scroll">
          <HubFlow flow={flow} items={items} workspaces={workspaces} countdownRate={countdownRate} onOpen={setView} onReply={onReply} onPick={onPick} onAction={onAction} />
        </div>
        <div className="cz-hub__dock">
          <HubComposer
            // 发完改回自动匹配，避免下一句误发给上一个任务
            onSend={onSend && ((text, t) => { onSend(text, t); setTarget(AUTO); })}
            target={target}
            onTarget={setTarget}
            items={items}
            workspaces={workspaces}
            onManageWorkspaces={() => setView('workspaces')}
          />
        </div>
      </main>

      {drawer !== 'none' && (
        <ItemsDrawer
          items={items}
          view={drawer}
          onView={setView}
          onClose={close}
          tabRequest={openRequest}
          onReply={onReply}
          onOpenSession={onOpenSession}
          onPickReply={onSend && ((itemId) => { setTarget({ kind: 'task', itemId }); close(); })}
        />
      )}
      {view === 'workspaces' && <WorkspaceDialog workspaces={workspaces} onAction={onAction} onClose={close} />}
    </div>
  );
}
