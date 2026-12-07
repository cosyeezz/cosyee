// 管家入场预览：?dev=hub-entry&theme=dark|light。走正式的 runModeTransition（与应用内切换同一路径）。
// 点标题栏「管家」或左下「重播」看入场；切回工作台是圆形揭幕。
import { useLayoutEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { Button, SegmentedControl } from '../ui/kit';
import { HubShell } from '../ui/hub/HubShell';
import { runModeTransition } from '../ui/hub/modeTransition';
import { TitleBar, WorkMock, type Mode } from './hub-draft';
import './hub-draft.css';
import './hub-entry.css';

export default function HubEntry() {
  const q = new URLSearchParams(location.search);
  const [theme, setTheme] = useState<'dark' | 'light'>(q.get('theme') === 'light' ? 'light' : 'dark');
  const [mode, setMode] = useState<Mode>('work');
  useLayoutEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);

  const go = (next: Mode, from: HTMLElement | null) => {
    const r = from?.getBoundingClientRect();
    runModeTransition(next, () => setMode(next), r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : undefined);
  };
  const replay = () => {
    flushSync(() => setMode('work'));
    requestAnimationFrame(() => go('hub', document.querySelector('.hb-title__switch [data-v="hub"]')));
  };

  return (
    <div className="hb-dev">
      <TitleBar mode={mode} onMode={(m, el) => m !== mode && go(m, el)} />
      <div className="hx-stage">
        {mode === 'work' ? <WorkMock /> : <HubShell showModeSwitch={false} />}
      </div>
      <div className="hx-dev__ctl">
        <SegmentedControl size="sm" value={theme} onChange={setTheme}
          items={[{ value: 'dark', label: '深色' }, { value: 'light', label: '浅色' }]} />
        <Button size="sm" onClick={replay}>重播</Button>
      </div>
    </div>
  );
}
