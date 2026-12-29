// 管家模式外壳：居中会话流 + 右上任务胶囊（点开右侧抽屉）+ 磨砂输入框。
// MainApp 使用服务端快照；演示页单独传入场景数据。
// 调试时隐藏、不卸载，保留当前身份的草稿、目标和抽屉。
import { useCallback, useEffect, useState } from 'react';
import { Icon } from '../icons/Icon';
import { IconButton } from '../kit';
import { HubComposer } from './HubComposer';
import { HubFlow } from './HubFlow';
import { DrawerDrafts } from './ItemsDrawer';
import { ItemsCapsule } from './ItemsCapsule';
import { ItemsDrawer } from './ItemsDrawer';
import { WorkspaceDialog } from './WorkspaceDialog';
import type { FlowEntry, HubAction, HubItem, HubSubmission, SendTarget, TaskTab, Workspace } from './types';
import './hub.css';
import './task.css';

const NO_ITEMS: HubItem[] = [];
const NO_FLOW: FlowEntry[] = [];
const NO_WORKSPACES: Workspace[] = [];
const AUTO: SendTarget = { kind: 'auto' };

export type HubView = 'none' | 'list' | 'workspaces' | number;

export interface HubShellProps {
  /** 旧预览调用只允许显式关闭；不存在切换入口。 */
  showModeSwitch?: false;
  suspended?: boolean;
  live?: boolean;
  error?: string;
  failedText?: string;
  busy?: boolean;
  items?: HubItem[];
  flow?: FlowEntry[];
  workspaces?: Workspace[];
  /** 不传时输入框不可发送（前台未接入） */
  onSend?: (text: string, target: SendTarget) => HubSubmission;
  /** 卡片回复：按任务 ID 直投执行方 */
  onReply?: (itemId: number, text: string) => HubSubmission;
  /** 歧义候选：id 为 null 表示「都不是，新开一件」 */
  onPick?: (entryKey: string, itemId: number | null) => void;
  /** 匹配 / 意图 / 决定 / 交付卡和工作空间上的操作 */
  onAction?: (a: HubAction) => HubSubmission;
  /** 倒计时倍速，0 为停住；默认 1 */
  countdownRate?: number;
  /** 从外部打开某个面板；seq 变化时生效 */
  openRequest?: { view: HubView; tab?: TaskTab; seq: number };
  /** 打开账号、代理节点和虚拟机的统一配置（ui/manage）；不传时不显示入口 */
  onOpenSettings?: () => void;
}

export function HubShell({
  suspended, live, busy, error, failedText, items = NO_ITEMS, flow = NO_FLOW, workspaces = NO_WORKSPACES,
  onSend, onReply, onPick, onAction, countdownRate, openRequest, onOpenSettings,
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
    <div className="cz-hub" style={suspended ? { display: 'none' } : undefined}>
      <header className="cz-hub__top">
        <span className="cz-hub-grow" />
        {onOpenSettings && (
          <IconButton aria-label="管理账号、代理节点和虚拟机" onClick={onOpenSettings}><Icon name="settings" size={16} /></IconButton>
        )}
        <ItemsCapsule items={items} open={drawer !== 'none'} onClick={() => setView(drawer === 'none' ? 'list' : 'none')} />
      </header>

      <main className="cz-hub__main">
        <div className="cz-hub__scroll">
          <HubFlow flow={flow} items={items} workspaces={workspaces} live={live} countdownRate={countdownRate}
            onOpen={setView} onReply={busy ? undefined : onReply} onPick={onPick} onAction={busy ? undefined : onAction} />
        </div>
        <div className="cz-hub__dock">
          <HubComposer
            onSend={onSend}
            live={live}
            busy={busy}
            error={error}
            failedText={failedText}
            target={target}
            onTarget={setTarget}
            items={items}
            workspaces={workspaces}
            onManageWorkspaces={live ? undefined : () => setView('workspaces')}
          />
        </div>
      </main>

      <DrawerDrafts>
      {drawer !== 'none' && (
        <ItemsDrawer
          live={live}
          items={items}
          view={drawer}
          error={error}
          onView={setView}
          onClose={close}
          tabRequest={openRequest}
          onReply={busy ? undefined : onReply}
          suspended={suspended}
          onPickReply={!busy && onSend ? ((itemId) => { setTarget({ kind: 'task', itemId }); close(); }) : undefined}
        />
      )}
      </DrawerDrafts>
      {!live && view === 'workspaces' && <WorkspaceDialog workspaces={workspaces} onAction={onAction} onClose={close} />}
    </div>
  );
}
