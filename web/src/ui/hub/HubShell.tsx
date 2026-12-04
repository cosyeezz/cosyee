// 中枢模式外壳：居中会话流 + 右上事项胶囊（点开右侧抽屉）+ 磨砂输入框。
// 数据暂用演示数据（demoData.ts），后端「前台 / Worker」接入前发送只留在本地。
// 入口：app/MainApp.tsx 在 mode === 'hub' 时渲染它，替代三栏 AppShell。
import { useCallback, useRef, useState } from 'react';
import { Badge } from '../kit';
import { HubComposer } from './HubComposer';
import { HubFlow, type LocalMsg } from './HubFlow';
import { ItemsCapsule } from './ItemsCapsule';
import { ItemsDrawer } from './ItemsDrawer';
import { ModeSwitch } from './ModeSwitch';
import './hub.css';

export interface HubShellProps {
  /** 无客户端标题栏时在顶栏左侧放「工作台 | 中枢」切换 */
  showModeSwitch: boolean;
}

export function HubShell({ showModeSwitch }: HubShellProps) {
  const [drawer, setDrawer] = useState<'none' | 'list' | number>('none');
  const [local, setLocal] = useState<LocalMsg[]>([]);
  const seq = useRef(0);
  const scrollRef = useRef<HTMLDivElement>(null);

  const send = useCallback((text: string) => {
    setLocal((l) => [...l, { id: ++seq.current, text }]);
    requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el) el.scrollTo({ top: el.scrollHeight });
    });
  }, []);
  const close = useCallback(() => setDrawer('none'), []);

  return (
    <div className="cz-hub">
      <header className="cz-hub__top">
        {showModeSwitch && <ModeSwitch mode="hub" />}
        <Badge className="cz-hub__demo">演示数据</Badge>
        <span className="cz-hub-grow" />
        <ItemsCapsule open={drawer !== 'none'} onClick={() => setDrawer(drawer === 'none' ? 'list' : 'none')} />
      </header>

      <main className="cz-hub__main">
        <div className="cz-hub__scroll" ref={scrollRef}>
          <HubFlow onOpen={setDrawer} local={local} />
        </div>
        <div className="cz-hub__dock">
          <HubComposer onSend={send} />
        </div>
      </main>

      {drawer !== 'none' && <ItemsDrawer view={drawer} onView={setDrawer} onClose={close} />}
    </div>
  );
}
