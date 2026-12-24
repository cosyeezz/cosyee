// 任务协作演示：?dev=fleet-demo&scene=0..17&speed=1|4&theme=dark|light。
// 界面用正式的 HubShell，数据来自 dev/fleet 的场景脚本，不连后端。
import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { HubShell } from '../ui/hub/HubShell';
import { Icon } from '../ui/icons/Icon';
import { Button, IconButton, SegmentedControl, Select } from '../ui/kit';
import { TitleBar } from './hub-draft';
import { act, advance, autoAction, finished, type DemoAction, type Playback } from './fleet/engine';
import { SCENES } from './fleet/scenes';
import './hub-draft.css';
import './fleet-demo.css';

const start = (i: number): Playback => ({ state: SCENES[i].start(), index: 0 });
const OPTIONS = SCENES.map((s, i) => ({ value: String(i), label: `${i} ${s.title}` }));

export default function FleetDemo() {
  const q = new URLSearchParams(location.search);
  const [theme, setTheme] = useState<'dark' | 'light'>(q.get('theme') === 'light' ? 'light' : 'dark');
  const [speed, setSpeed] = useState<'1' | '4'>(q.get('speed') === '4' ? '4' : '1');
  const [scene, setScene] = useState(() => Math.min(SCENES.length - 1, Math.max(0, Math.trunc(Number(q.get('scene'))) || 0)));
  // run 变化时整个界面重新挂载，清掉上一场打开的抽屉和倒计时
  const [run, setRun] = useState(0);
  const [paused, setPaused] = useState(false);
  const [play, setPlay] = useState<Playback>(() => start(scene));
  useLayoutEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);

  const { steps } = SCENES[scene];
  const step = steps[play.index];
  const over = finished(play, steps);
  const rate = Number(speed);

  const go = (i: number) => {
    setScene(i);
    setPlay(start(i));
    setRun((n) => n + 1);
    setPaused(false);
    const u = new URL(location.href);
    u.searchParams.set('scene', String(i));
    history.replaceState(null, '', u);
  };
  useEffect(() => {
    if (paused || over || !step || step.until) return;
    const t = setTimeout(() => setPlay((p) => advance(p, steps)), step.wait / rate);
    return () => clearTimeout(t);
  }, [paused, over, step, steps, rate, play.index, run]);

  const dispatch = useCallback((a: DemoAction) => setPlay((p) => act(p, steps, a)), [steps]);
  const waiting = !over && !!step?.until;
  const forMe = () => {
    const a = step && autoAction(play.state, step);
    if (a) dispatch(a);
  };

  return (
    <div className="hb-dev">
      <TitleBar mode="hub" onMode={() => {}} />
      <div className="fd-stage">
        <HubShell
          key={run}
          showModeSwitch={false}
          items={play.state.items}
          flow={play.state.flow}
          workspaces={play.state.workspaces}
          openRequest={play.state.open}
          countdownRate={paused ? 0 : rate}
          onSend={(text, target) => dispatch({ type: 'send', text, target })}
          onReply={(itemId, text) => dispatch({ type: 'reply', itemId, text })}
          onPick={(key, itemId) => dispatch({ type: 'pick', key, itemId })}
          onAction={dispatch}
        />
      </div>
      <div className="fd-bar" role="toolbar" aria-label="演示控制">
        <div className="fd-bar__pick">
          <IconButton aria-label="上一个场景" size="sm" disabled={scene === 0} onClick={() => go(scene - 1)}><Icon name="chevron-left" size={14} /></IconButton>
          <Select aria-label="场景" size="sm" value={String(scene)} onValueChange={(v) => go(Number(v))} options={OPTIONS} />
          <IconButton aria-label="下一个场景" size="sm" disabled={scene === SCENES.length - 1} onClick={() => go(scene + 1)}><Icon name="chevron-right" size={14} /></IconButton>
        </div>
        <p className="fd-bar__cap" aria-live="polite">
          <span>{over ? '结束' : waiting ? '等你操作' : `${play.index + 1}/${steps.length}`}</span>
          {play.state.caption}
        </p>
        <div className="fd-bar__ctl">
          {waiting && <Button size="sm" onClick={forMe}>替我操作</Button>}
          <IconButton aria-label={paused ? '播放' : '暂停'} size="sm" disabled={over} onClick={() => setPaused((v) => !v)}><Icon name={paused ? 'play' : 'pause'} size={14} /></IconButton>
          <IconButton aria-label="重来" size="sm" onClick={() => go(scene)}><Icon name="refresh" size={14} /></IconButton>
          <SegmentedControl size="sm" aria-label="速度" value={speed} onChange={setSpeed} items={[{ value: '1', label: '1×' }, { value: '4', label: '4×' }]} />
          <SegmentedControl size="sm" aria-label="主题" value={theme} onChange={setTheme} items={[{ value: 'dark', label: '深色' }, { value: 'light', label: '浅色' }]} />
        </div>
      </div>
    </div>
  );
}
