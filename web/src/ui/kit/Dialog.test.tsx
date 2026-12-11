// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createRef, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useDismiss } from '../sidebar/useDismiss';
import { MethodList, type MethodItem } from '../sidebar/MethodList';
import { Button } from './Button';
import { Dialog, type DialogGuard, type DialogHandle } from './Dialog';
import { Select } from './Select';
import { openSelect } from './selectTestUtils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

function render(node: React.ReactNode) {
  if (!host) {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  }
  act(() => root!.render(node));
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  document.body.style.pointerEvents = '';
});

const GUARD: DialogGuard = { text: '已填的内容还没保存', keep: '继续编辑', discard: '放弃' };

const fireEsc = (init: KeyboardEventInit = {}) => {
  const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init });
  act(() => {
    document.dispatchEvent(ev);
  });
  return ev;
};

describe('kit/Dialog', () => {
  it('按 Esc 和点右上角 ✕ 关闭', () => {
    const onClose1 = vi.fn();
    render(
      <Dialog title="测试弹窗" dismiss="form" onClose={onClose1}>
        <p>正文</p>
      </Dialog>,
    );
    fireEsc();
    expect(onClose1).toHaveBeenCalledTimes(1);

    const onClose2 = vi.fn();
    render(
      <Dialog key="b" title="测试弹窗2" dismiss="form" onClose={onClose2}>
        <p>正文</p>
      </Dialog>,
    );
    const closeBtn = document.querySelector<HTMLButtonElement>('.ui-dialog__x')!;
    act(() => closeBtn.click());
    expect(onClose2).toHaveBeenCalledTimes(1);
  });

  it('换步骤拆掉了聚焦的按钮：焦点接到新步骤的 data-autofocus；焦点在弹窗外的元素上时不抢', () => {
    const step = (n: number) => (
      <>
        <input id="elsewhere" />
        <Dialog title="分步" dismiss="form" onClose={() => {}}>
          {n === 1 ? <button key="1" type="button" id="next">下一步</button>
            : n === 2 ? <input key="2" id="code" data-autofocus />
              : <button key="3" type="button" id="done" data-autofocus disabled>完成</button>}
        </Dialog>
      </>
    );
    render(step(1));
    document.getElementById('next')!.focus();
    render(step(2));
    expect(document.activeElement?.id).toBe('code');
    // 标记的元素禁用着：落到面板上，不掉到 body
    render(step(3));
    expect(document.activeElement).toBe(document.querySelector('.ui-dialog'));

    render(step(1));
    document.getElementById('next')!.focus();
    document.getElementById('elsewhere')!.focus();
    render(step(2));
    expect(document.activeElement?.id).toBe('elsewhere');
  });

  it('dismiss="form" 点外面不关，"outside" 点外面才关', () => {
    const onCloseForm = vi.fn();
    render(
      <Dialog title="表单" dismiss="form" onClose={onCloseForm}>
        <p>正文</p>
      </Dialog>,
    );
    const scrimForm = document.querySelector<HTMLElement>('.ui-dialog__scrim')!;
    act(() => {
      scrimForm.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onCloseForm).not.toHaveBeenCalled();

    const onCloseOut = vi.fn();
    render(
      <Dialog key="out" title="只读" dismiss="outside" onClose={onCloseOut}>
        <p>正文</p>
      </Dialog>,
    );
    const panelOut = document.querySelector<HTMLElement>('.ui-dialog')!;
    const scrimOut = document.querySelector<HTMLElement>('.ui-dialog__scrim')!;
    act(() => {
      panelOut.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onCloseOut).not.toHaveBeenCalled();
    act(() => {
      scrimOut.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onCloseOut).toHaveBeenCalledTimes(1);
  });

  it('guard 触发底栏询问：默认焦点在继续，再按 Esc = 继续，确认放弃先 onDiscard 再 onClose', () => {
    const order: string[] = [];
    const onDiscard = vi.fn(() => order.push('discard'));
    const onClose = vi.fn(() => order.push('close'));
    render(
      <Dialog
        title="编辑"
        dismiss="form"
        guard={GUARD}
        onDiscard={onDiscard}
        onClose={onClose}
        footer={({ close }) => <Button onClick={close}>取消</Button>}
      >
        <input data-autofocus aria-label="备注" />
      </Dialog>,
    );
    const input = document.querySelector<HTMLInputElement>('input')!;
    expect(document.activeElement).toBe(input);

    // 第一次 Esc → 进入询问，焦点落到「继续编辑」
    fireEsc();
    expect(onClose).not.toHaveBeenCalled();
    const ask = document.querySelector<HTMLElement>('.ui-dialog__foot--ask')!;
    expect(ask).toBeTruthy();
    expect(ask.textContent).toContain(GUARD.text);
    const buttons = Array.from(ask.querySelectorAll<HTMLButtonElement>('button'));
    const discardBtn = buttons.find((b) => b.textContent === GUARD.discard)!;
    const keepBtn = buttons.find((b) => b.textContent === GUARD.keep)!;
    expect(document.activeElement).toBe(keepBtn);

    // 二次 Esc → 继续编辑，焦点还给输入框
    fireEsc();
    expect(document.querySelector('.ui-dialog__foot--ask')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input);

    // 再次点取消进入询问，再点「继续编辑」
    const cancelBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('.ui-dialog__foot button')).find((b) => b.textContent === '取消')!;
    act(() => cancelBtn.click());
    expect(document.querySelector('.ui-dialog__foot--ask')).toBeTruthy();
    const keepBtn2 = Array.from(document.querySelectorAll<HTMLButtonElement>('.ui-dialog__foot--ask button')).find((b) => b.textContent === GUARD.keep)!;
    act(() => keepBtn2.click());
    expect(document.querySelector('.ui-dialog__foot--ask')).toBeNull();

    // 再次 Esc 进入询问，点「放弃」→ 先 onDiscard 再 onClose
    fireEsc();
    const discardBtn2 = Array.from(document.querySelectorAll<HTMLButtonElement>('.ui-dialog__foot--ask button')).find((b) => b.textContent === GUARD.discard)!;
    expect(discardBtn).toBeTruthy();
    act(() => discardBtn2.click());
    expect(order).toEqual(['discard', 'close']);
  });

  it('无 footer 的弹窗触发 guard 也能显示询问底栏，且 guard 变 null 自动退出询问', () => {
    const onClose = vi.fn();
    function Demo() {
      const [g, setG] = useState<DialogGuard | null>(GUARD);
      return (
        <Dialog title="无底栏" dismiss="form" guard={g} onClose={onClose}>
          <button type="button" onClick={() => setG(null)}>完成</button>
        </Dialog>
      );
    }
    render(<Demo />);
    expect(document.querySelector('.ui-dialog__foot')).toBeNull();
    fireEsc();
    expect(document.querySelector('.ui-dialog__foot--ask')).toBeTruthy();

    const doneBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent === '完成')!;
    act(() => doneBtn.click());
    expect(document.querySelector('.ui-dialog__foot--ask')).toBeNull();
    expect(document.querySelector('.ui-dialog__foot')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('leave(after) 跳过 guard 并执行 after', () => {
    const onClose = vi.fn();
    const after = vi.fn();
    const ref = createRef<DialogHandle>();
    render(
      <Dialog ref={ref} title="带 guard" dismiss="form" guard={GUARD} onClose={onClose}>
        <p>正文</p>
      </Dialog>,
    );
    act(() => ref.current!.leave(after));
    expect(after).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('busy 时 Esc / ✕ / 外点都不关闭', () => {
    const onClose = vi.fn();
    render(
      <Dialog title="提交中" dismiss="outside" busy onClose={onClose}>
        <p>正文</p>
      </Dialog>,
    );
    fireEsc();
    act(() => document.querySelector<HTMLButtonElement>('.ui-dialog__x')!.click());
    act(() => {
      document.querySelector<HTMLElement>('.ui-dialog__scrim')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('忽略 defaultPrevented 和输入法组合中的 Esc', () => {
    const onClose = vi.fn();
    render(
      <Dialog title="输入" dismiss="form" onClose={onClose}>
        <p>正文</p>
      </Dialog>,
    );
    const prevented = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    prevented.preventDefault();
    act(() => {
      document.dispatchEvent(prevented);
    });
    expect(onClose).not.toHaveBeenCalled();

    const composing = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: true });
    act(() => {
      document.dispatchEvent(composing);
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('嵌套两层时 Esc 只关最上层', () => {
    const closeLower = vi.fn();
    const closeUpper = vi.fn();
    function Nested() {
      const [upper, setUpper] = useState(true);
      return (
        <>
          <Dialog title="下层" dismiss="form" onClose={closeLower}><p>下层</p></Dialog>
          {upper && (
            <Dialog title="上层" dismiss="form" onClose={() => { closeUpper(); setUpper(false); }}>
              <p>上层</p>
            </Dialog>
          )}
        </>
      );
    }
    render(<Nested />);
    fireEsc();
    expect(closeUpper).toHaveBeenCalledTimes(1);
    expect(closeLower).not.toHaveBeenCalled();

    fireEsc();
    expect(closeLower).toHaveBeenCalledTimes(1);
  });

  it('内含 kit Select 打开时按 Esc 先关下拉不关弹窗', async () => {
    const onClose = vi.fn();
    function WithSelect() {
      const [v, setV] = useState('a');
      return (
        <Dialog title="选择" dismiss="form" onClose={onClose}>
          <Select value={v} onValueChange={setV} aria-label="选项" options={[{ value: 'a', label: '甲' }, { value: 'b', label: '乙' }]} />
        </Dialog>
      );
    }
    render(<WithSelect />);
    await openSelect(document.querySelector<HTMLElement>('.ui-select-btn')!);
    expect(document.querySelectorAll('[role="option"]').length).toBe(2);

    fireEsc();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelectorAll('[role="option"]').length).toBe(0);

    fireEsc();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('重复触发关闭只调一次 onClose', () => {
    const onClose = vi.fn();
    const ref = createRef<DialogHandle>();
    render(
      <Dialog ref={ref} title="防重入" dismiss="outside" onClose={onClose}>
        <p>正文</p>
      </Dialog>,
    );
    act(() => {
      ref.current!.close();
      ref.current!.close();
      document.querySelector<HTMLButtonElement>('.ui-dialog__x')!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('useDismiss escOnly', () => {
  it('不响应外部 mousedown，保护下层不被外点误关，且阻止 Esc 冒泡到 window', () => {
    const lowerDismiss = vi.fn();
    const upperDismiss = vi.fn();
    const windowKey = vi.fn();
    window.addEventListener('keydown', windowKey);
    try {
      function Layers() {
        const lowerRef = useRef<HTMLDivElement>(null);
        const upperRef = useRef<HTMLDivElement>(null);
        useDismiss(true, lowerRef, lowerDismiss);
        useDismiss(true, upperRef, upperDismiss, { escOnly: true });
        return (
          <div>
            <div ref={lowerRef}>lower</div>
            <div ref={upperRef}>upper</div>
          </div>
        );
      }
      render(<Layers />);

      // 点在两层之外：escOnly 层的 inside 恒为 true，所以上下两层都不会被 mousedown 关闭
      act(() => {
        document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      });
      expect(upperDismiss).not.toHaveBeenCalled();
      expect(lowerDismiss).not.toHaveBeenCalled();

      // 输入法组合中或已 defaultPrevented 的 Esc 不触发
      const composing = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: true });
      act(() => { document.dispatchEvent(composing); });
      expect(upperDismiss).not.toHaveBeenCalled();

      const prevented = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      prevented.preventDefault();
      act(() => { document.dispatchEvent(prevented); });
      expect(upperDismiss).not.toHaveBeenCalled();

      // 正常 Esc：只关上层，且 preventDefault + stopPropagation（window 监听收不到）
      windowKey.mockClear();
      const ev = fireEsc();
      expect(upperDismiss).toHaveBeenCalledTimes(1);
      expect(lowerDismiss).not.toHaveBeenCalled();
      expect(ev.defaultPrevented).toBe(true);
      expect(windowKey).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', windowKey);
    }
  });

  it('非 reducedMotion 收回动画期间，父组件改 title 不会覆盖画面，动画结束后再调 onClose', () => {
    const origAnimate = Element.prototype.animate;
    const origGetAnimations = Element.prototype.getAnimations;
    const finishes: Array<() => void> = [];
    Element.prototype.getAnimations = () => [];
    Element.prototype.animate = (() => {
      const anim = {
        onfinish: null as (() => void) | null,
        cancel() {},
      };
      finishes.push(() => anim.onfinish?.());
      return anim as unknown as Animation;
    }) as typeof Element.prototype.animate;

    const prevMotion = document.documentElement.dataset.motion;
    delete document.documentElement.dataset.motion;

    try {
      const onClose = vi.fn();
      function Demo() {
        const [open, setOpen] = useState(true);
        const [count, setCount] = useState(3);
        if (!open) return null;
        return (
          <Dialog
            title={`删除 ${count} 个会话？`}
            dismiss="form"
            alert
            onClose={() => {
              onClose();
              setOpen(false);
            }}
            footer={({ leave }) => (
              <button
                type="button"
                onClick={() => {
                  setCount(0);
                  leave();
                }}
              >
                删除 {count} 个会话
              </button>
            )}
          >
            <p>共 {count} 条</p>
          </Dialog>
        );
      }

      render(<Demo />);
      expect(document.querySelector('.ui-dialog__title')?.textContent).toBe('删除 3 个会话？');

      const confirmBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === '删除 3 个会话',
      )!;
      act(() => confirmBtn.click());

      // 收回动画未结束：onClose 尚未调用，标题/正文/按钮仍锁在 leave 触发那一刻
      expect(onClose).not.toHaveBeenCalled();
      expect(document.querySelector('.ui-dialog__title')?.textContent).toBe('删除 3 个会话？');
      expect(document.querySelector('.ui-dialog__body')?.textContent).toBe('共 3 条');
      expect(document.querySelector('.ui-dialog__foot')?.textContent).toContain('删除 3 个会话');

      // 动画结束：触发 onClose 并卸载
      act(() => {
        for (const f of finishes) f();
      });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    } finally {
      Element.prototype.animate = origAnimate;
      Element.prototype.getAnimations = origGetAnimations;
      if (prevMotion === undefined) delete document.documentElement.dataset.motion;
      else document.documentElement.dataset.motion = prevMotion;
    }
  });
});

describe('sidebar/MethodList', () => {
  type Kind = 'web' | 'import' | 'key';
  const ITEMS: MethodItem<Kind>[] = [
    { value: 'web', label: '浏览器登录', desc: '打开浏览器' },
    { value: 'import', label: '导入本地', desc: '读取本机配置', disabled: '未检测到本地配置' },
    { value: 'key', label: 'API Key', desc: '按量计费' },
  ];

  it('方向键切换并跳过禁用项，禁用项显示原因且不可点击', () => {
    const onChange = vi.fn();
    function Demo() {
      const [val, setVal] = useState<Kind>('web');
      return (
        <MethodList<Kind>
          items={ITEMS}
          value={val}
          onChange={(v) => {
            onChange(v);
            setVal(v);
          }}
        />
      );
    }
    render(<Demo />);

    const radios = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    expect(radios).toHaveLength(3);
    expect(radios[0]!.getAttribute('aria-checked')).toBe('true');
    expect(radios[1]!.disabled).toBe(true);
    expect(radios[1]!.textContent).toContain('未检测到本地配置');

    // 点禁用项无效
    act(() => radios[1]!.click());
    expect(onChange).not.toHaveBeenCalled();

    // ArrowDown 跳过禁用项直接到 key
    act(() => {
      radios[0]!.focus();
      radios[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    });
    expect(onChange).toHaveBeenLastCalledWith('key');
    expect(document.activeElement).toBe(radios[2]);
    expect(radios[2]!.getAttribute('aria-checked')).toBe('true');

    // ArrowUp 跳过禁用项回到 web
    act(() => {
      radios[2]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    });
    expect(onChange).toHaveBeenLastCalledWith('web');
    expect(document.activeElement).toBe(radios[0]);
  });
});
