// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  Button,
  Card,
  Grid,
  Row,
  ScrollArea,
  Spacer,
  Split,
  Stack,
  Surface,
  Text,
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

describe('ui/kit layout & text', () => {
  it('Stack 设置 gap 变量、align 类名并转发 ref', () => {
    const ref = createRef<HTMLDivElement>();
    const el = mount(
      <Stack ref={ref} gap="4" align="center" className="extra" data-testid="s">
        <span>a</span>
      </Stack>,
    );
    const node = el.querySelector('[data-testid="s"]') as HTMLDivElement;
    expect(ref.current).toBe(node);
    expect(node.className).toContain('ui-stack');
    expect(node.className).toContain('ui-stack--center');
    expect(node.className).toContain('extra');
    expect(node.style.gap).toBe('var(--sp-4)');
  });

  it('Row 默认换行，支持 nowrap / collapse / align / justify', () => {
    const el = mount(
      <Row gap="2" align="baseline" justify="between" wrap={false} collapse="compact" data-testid="r">
        <span>1</span>
        <span>2</span>
      </Row>,
    );
    const node = el.querySelector('[data-testid="r"]') as HTMLDivElement;
    expect(node.className).toContain('ui-row');
    expect(node.className).toContain('ui-row--nowrap');
    expect(node.className).toContain('ui-row--collapse');
    expect(node.className).toContain('ui-row--align-baseline');
    expect(node.className).toContain('ui-row--justify-between');
    expect(node.style.gap).toBe('var(--sp-2)');
  });

  it('Row overflow=more 时超出宽度的尾部子项隐藏并渲染「更多」按钮', () => {
    const el = mount(
      <Row overflow="more" data-testid="r-more">
        <Button>按钮一</Button>
        <Button>按钮二</Button>
        <Button>按钮三</Button>
      </Row>,
    );
    const row = el.querySelector('[data-testid="r-more"]') as HTMLDivElement;
    expect(row.className).toContain('ui-row--nowrap');
    // 模拟窄容器与子项宽度
    Object.defineProperty(row, 'clientWidth', { configurable: true, value: 140 });
    const items = Array.from(row.querySelectorAll('.ui-row__item')) as HTMLElement[];
    items.forEach((it) => Object.defineProperty(it, 'offsetWidth', { configurable: true, value: 80 }));

    // 重新渲染触发测量（overflow 切换或 resize）
    act(() => {
      root!.render(
        <Row overflow="more" gap="2" data-testid="r-more">
          <Button>按钮一</Button>
          <Button>按钮二</Button>
          <Button>按钮三</Button>
        </Row>,
      );
    });
    // 140px 宽，更多按钮占 ~34px，剩 ~106px，只能放下 1 个 80px 的项
    const hidden = row.querySelectorAll('.ui-row__item--hidden');
    expect(hidden.length).toBe(2);
    const moreBtn = row.querySelector('button[aria-label="更多"]');
    expect(moreBtn).toBeTruthy();
  });

  it('Grid 设置 --ui-grid-min 与固定列数 --ui-grid-cols', () => {
    const el = mount(
      <>
        <Grid gap="3" minItem={180} data-testid="g-auto">
          <div>1</div>
        </Grid>
        <Grid minItem={160} cols={3} data-testid="g-fixed">
          <div>1</div>
        </Grid>
      </>,
    );
    const gAuto = el.querySelector('[data-testid="g-auto"]') as HTMLDivElement;
    expect(gAuto.className).toBe('ui-grid');
    expect(gAuto.style.getPropertyValue('--ui-grid-min')).toBe('180px');
    expect(gAuto.style.gap).toBe('var(--sp-3)');

    const gFixed = el.querySelector('[data-testid="g-fixed"]') as HTMLDivElement;
    expect(gFixed.className).toContain('ui-grid--fixed');
    expect(gFixed.style.getPropertyValue('--ui-grid-cols')).toBe('3');
    expect(gFixed.style.getPropertyValue('--ui-grid-min')).toBe('160px');
  });

  it('Split 渲染 side + main 结构并支持 side/sideWidth/collapse', () => {
    const el = mount(
      <Split side="end" sideWidth={260} collapse="medium" aside={<span>侧栏</span>} data-testid="sp">
        <span>主区</span>
      </Split>,
    );
    const sp = el.querySelector('[data-testid="sp"]') as HTMLDivElement;
    expect(sp.className).toContain('ui-split--end');
    expect(sp.className).toContain('ui-split--collapse-medium');
    expect(sp.style.getPropertyValue('--ui-split-side')).toBe('260px');
    expect(sp.querySelector('.ui-split__side')?.textContent).toBe('侧栏');
    expect(sp.querySelector('.ui-split__main')?.textContent).toBe('主区');
  });

  it('Surface / ScrollArea / Spacer / Text / Card 正确渲染类名与属性', () => {
    const el = mount(
      <Surface variant="glass" pad="5" data-testid="sf">
        <ScrollArea axis="both" data-testid="sc">
          <Text variant="title" tone="muted" truncate data-testid="tx">
            标题
          </Text>
          <Spacer data-testid="sp" />
          <Card variant="plain" data-testid="cd">
            卡片内容
          </Card>
        </ScrollArea>
      </Surface>,
    );
    const sf = el.querySelector('[data-testid="sf"]') as HTMLDivElement;
    expect(sf.className).toContain('ui-surface--glass');
    expect(sf.style.getPropertyValue('--ui-surface-pad')).toBe('var(--sp-5)');

    const sc = el.querySelector('[data-testid="sc"]') as HTMLDivElement;
    expect(sc.className).toContain('ui-scroll--both');

    const tx = el.querySelector('[data-testid="tx"]') as HTMLDivElement;
    expect(tx.className).toContain('ui-text--title');
    expect(tx.className).toContain('ui-text--muted');
    expect(tx.className).toContain('ui-text--truncate');

    const sp = el.querySelector('[data-testid="sp"]') as HTMLDivElement;
    expect(sp.className).toBe('ui-spacer');

    const cd = el.querySelector('[data-testid="cd"]') as HTMLDivElement;
    expect(cd.className).toBe('ui-card');
    expect(cd.textContent).toBe('卡片内容');
  });
});
