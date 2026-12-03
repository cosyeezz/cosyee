// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  Button,
  Card,
  Chip,
  CountBadge,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  GhostButton,
  IconButton,
  MeterBar,
  Popover,
  PopoverAnchor,
  PopoverClose,
  PopoverContent,
  PopoverTrigger,
  SegmentedControl,
  SettingRow,
  StatusDot,
  Switch,
  TextField,
} from './index';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

function mount(node: React.ReactNode) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
  return host;
}

describe('ui/kit', () => {
  it('SegmentedControl 再点已选中项不会清空，点另一项正常切换', () => {
    const onChange = vi.fn();
    function Demo() {
      const [val, setVal] = useState<'a' | 'b' | 'c'>('a');
      return (
        <SegmentedControl
          items={[
            { value: 'a', label: '概览' },
            { value: 'b', label: '配置' },
            { value: 'c', label: '日志', disabled: true },
          ]}
          value={val}
          onChange={(v) => {
            onChange(v);
            setVal(v);
          }}
        />
      );
    }

    const el = mount(<Demo />);
    const buttons = Array.from(el.querySelectorAll('button'));
    expect(buttons).toHaveLength(3);
    expect(buttons[0].getAttribute('data-state')).toBe('on');
    expect(buttons[1].getAttribute('data-state')).toBe('off');
    expect(buttons[2].disabled).toBe(true);

    // 再点已选中项：不触发 onChange，仍保持 on
    act(() => buttons[0].click());
    expect(onChange).not.toHaveBeenCalled();
    expect(buttons[0].getAttribute('data-state')).toBe('on');

    // 点另一项：触发 onChange('b') 并切换 data-state
    act(() => buttons[1].click());
    expect(onChange).toHaveBeenCalledWith('b');
    expect(buttons[0].getAttribute('data-state')).toBe('off');
    expect(buttons[1].getAttribute('data-state')).toBe('on');
  });

  it('Switch 切换 data-state 在 unchecked / checked 之间变化', () => {
    const onCheckedChange = vi.fn();
    function Demo() {
      const [checked, setChecked] = useState(false);
      return (
        <Switch
          aria-label="自动同步"
          size="sm"
          checked={checked}
          onCheckedChange={(v) => {
            onCheckedChange(v);
            setChecked(v);
          }}
        />
      );
    }

    const el = mount(<Demo />);
    const sw = el.querySelector('button[role="switch"]') as HTMLButtonElement;
    expect(sw).toBeTruthy();
    expect(sw.className).toContain('ui-switch--sm');
    expect(sw.getAttribute('data-state')).toBe('unchecked');

    act(() => sw.click());
    expect(onCheckedChange).toHaveBeenCalledWith(true);
    expect(sw.getAttribute('data-state')).toBe('checked');

    act(() => sw.click());
    expect(onCheckedChange).toHaveBeenCalledWith(false);
    expect(sw.getAttribute('data-state')).toBe('unchecked');
  });

  it('Button loading 时自动 disabled 且带 is-loading，支持 asChild', () => {
    const onClick = vi.fn();
    const el = mount(
      <>
        <Button variant="primary" loading onClick={onClick}>
          保存
        </Button>
        <Button asChild variant="ghost" size="sm">
          <a href="#doc">文档</a>
        </Button>
      </>,
    );
    const btn = el.querySelector('button')!;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute('aria-busy')).toBe('true');
    expect(btn.className).toContain('ui-btn--primary');
    expect(btn.className).toContain('is-loading');
    act(() => btn.click());
    expect(onClick).not.toHaveBeenCalled();

    const link = el.querySelector('a')!;
    expect(link.className).toContain('ui-btn');
    expect(link.className).toContain('ui-btn--ghost');
    expect(link.className).toContain('ui-btn--sm');
  });

  it('DropdownMenu 与 Popover 正常渲染 trigger', () => {
    const el = mount(
      <>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button>更多操作</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>重命名</DropdownMenuItem>
            <DropdownMenuCheckboxItem checked>启用</DropdownMenuCheckboxItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem>删除</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Popover>
          <PopoverAnchor asChild>
            <span>锚点</span>
          </PopoverAnchor>
          <PopoverTrigger asChild>
            <IconButton aria-label="筛选">⚙</IconButton>
          </PopoverTrigger>
          <PopoverContent>
            <p className="ui-popover__title">筛选</p>
            <PopoverClose asChild>
              <Button size="sm">关闭</Button>
            </PopoverClose>
          </PopoverContent>
        </Popover>
      </>,
    );

    const buttons = el.querySelectorAll('button');
    expect(buttons).toHaveLength(2);
    expect(buttons[0].textContent).toBe('更多操作');
    expect(buttons[0].getAttribute('aria-haspopup')).toBe('menu');
    expect(buttons[0].getAttribute('data-state')).toBe('closed');
    expect(buttons[1].getAttribute('aria-label')).toBe('筛选');
    expect(buttons[1].getAttribute('aria-haspopup')).toBe('dialog');
    expect(buttons[1].getAttribute('data-state')).toBe('closed');
  });

  it('Chip / TextField / Card / 面板通用组件正常渲染与交互', () => {
    const onRemove = vi.fn();
    const el = mount(
      <Card variant="glass" header={<span>标题</span>} footer={<GhostButton>重置</GhostButton>}>
        <Chip selected onRemove={onRemove}>
          标签一
        </Chip>
        <TextField size="sm" invalid prefix={<span>@</span>} suffix={<span>.ts</span>} placeholder="名称" />
        <SettingRow label="用量">
          <CountBadge>3</CountBadge>
          <StatusDot tone="ok" />
        </SettingRow>
        <MeterBar
          ariaLabel="占比"
          segments={[{ key: 'a', pct: 40, color: 'var(--ctx-1)' }]}
          hot="a"
        />
      </Card>,
    );

    expect(el.querySelector('.ui-card--glass')).toBeTruthy();
    expect(el.querySelector('.ui-card__header')?.textContent).toBe('标题');
    expect(el.querySelector('.ui-card__footer button')?.className).toContain('ui-btn--ghost');

    const removeBtn = el.querySelector('.ui-chip__remove') as HTMLButtonElement;
    expect(removeBtn).toBeTruthy();
    act(() => removeBtn.click());
    expect(onRemove).toHaveBeenCalledTimes(1);

    const input = el.querySelector('input')!;
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(el.querySelector('.ui-input-wrap--sm.is-invalid')).toBeTruthy();

    const seg = el.querySelector('.ui-meter__seg') as HTMLElement;
    expect(seg.style.getPropertyValue('--seg-w')).toBe('40%');
    expect(seg.style.getPropertyValue('--seg-bg')).toBe('var(--ctx-1)');
    expect(el.querySelector('.ui-status-dot--ok')).toBeTruthy();
    expect(el.querySelector('.ui-count-badge')?.textContent).toBe('3');
  });
});
