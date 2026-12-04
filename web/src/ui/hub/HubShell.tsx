// 管家模式外壳：居中会话流 + 右上事项胶囊（点开右侧抽屉）+ 磨砂输入框。
// 数据全由 props 传入；后端（前台 / 调度 / 事项表）接入前 MainApp 不传，界面显示空态。
// 入口：app/MainApp.tsx 在 mode === 'hub' 时渲染它，替代三栏 AppShell。
import { useCallback, useState } from 'react';
import { HubComposer } from './HubComposer';
import { HubFlow } from './HubFlow';
import { ItemsCapsule } from './ItemsCapsule';
import { ItemsDrawer } from './ItemsDrawer';
import { ModeSwitch } from './ModeSwitch';
import type { FlowEntry, HubItem } from './types';
import './hub.css';

const NO_ITEMS: HubItem[] = [];
const NO_FLOW: FlowEntry[] = [];

export interface HubShellProps {
  /** 无客户端标题栏时在顶栏左侧放「工作台 | 管家」切换 */
  showModeSwitch: boolean;
  items?: HubItem[];
  flow?: FlowEntry[];
  /** 不传时输入框不可发送（前台未接入） */
  onSend?: (text: string) => void;
  /** 卡片回复：按事项 ID 直投执行方 */
  onReply?: (itemId: number, text: string) => void;
  /** 歧义候选：id 为 null 表示「都不是，新开一件」 */
  onPick?: (entryKey: string, itemId: number | null) => void;
  /** 在工作台打开该事项的会话 */
  onOpenSession?: (itemId: number) => void;
}

export function HubShell({ showModeSwitch, items = NO_ITEMS, flow = NO_FLOW, onSend, onReply, onPick, onOpenSession }: HubShellProps) {
  const [drawer, setDrawer] = useState<'none' | 'list' | number>('none');
  const close = useCallback(() => setDrawer('none'), []);

  return (
    <div className="cz-hub">
      <header className="cz-hub__top">
        {showModeSwitch && <ModeSwitch mode="hub" />}
        <span className="cz-hub-grow" />
        <ItemsCapsule items={items} open={drawer !== 'none'} onClick={() => setDrawer(drawer === 'none' ? 'list' : 'none')} />
      </header>

      <main className="cz-hub__main">
        <div className="cz-hub__scroll">
          <HubFlow flow={flow} items={items} onOpen={setDrawer} onReply={onReply} onPick={onPick} />
        </div>
        <div className="cz-hub__dock">
          <HubComposer onSend={onSend} />
        </div>
      </main>

      {drawer !== 'none' && (
        <ItemsDrawer items={items} view={drawer} onView={setDrawer} onClose={close} onReply={onReply} onOpenSession={onOpenSession} />
      )}
    </div>
  );
}
