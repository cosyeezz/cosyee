// 「工作台 | 管家」分段切换：纯浏览器（没有客户端标题栏）时放在顶栏最前面。
// 点击派发 cosyee:mode（与桌面标题栏同一个事件），圆形揭幕的圆心取被点分段的中心。
import { useRef } from 'react';
import { SegmentedControl } from '../kit';
import { requestMode, type AppMode } from '../../core/hubMode';

export function ModeSwitch({ mode }: { mode: AppMode }) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <SegmentedControl<AppMode>
      ref={ref}
      size="sm"
      aria-label="模式"
      value={mode}
      onChange={(v) => requestMode(v, ref.current?.querySelector(`[data-v="${v}"]`))}
      items={[
        { value: 'work', label: <span data-v="work">工作台</span> },
        { value: 'hub', label: <span data-v="hub">管家</span> },
      ]}
    />
  );
}
