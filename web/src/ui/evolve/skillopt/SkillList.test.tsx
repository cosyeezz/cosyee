// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SkillList } from './SkillList';
import type { MergedSkill } from './types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeSkill(name: string, removable = true): MergedSkill {
  return {
    id: name,
    name,
    short: name,
    target: null,
    source: 'user',
    kind: 'user',
    isPlugin: false,
    isProject: false,
    mode: 'on',
    tokens: 100,
    removable,
    onDisk: true,
    row: null,
    ctx: null,
    stages: ['todo', 'todo', 'todo', 'todo', 'todo'],
    stageAt: [null, null, null, null, null],
  };
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: JSX.Element) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (host) {
    host.remove();
    host = null;
  }
  document.body.innerHTML = '';
});

function clickBtn(label: string | RegExp) {
  const btns = Array.from(document.querySelectorAll<HTMLButtonElement>('button'));
  const target = btns.find((b) => {
    const text = b.textContent?.trim() ?? '';
    return typeof label === 'string' ? text === label : label.test(text);
  });
  if (!target) throw new Error(`button not found: ${String(label)}`);
  act(() => {
    target.click();
  });
}

describe('evolve/skillopt/SkillList', () => {
  it('批量移除确认后关闭弹窗，再勾选其他 skill 不重开，且 onBatchRemove 收到打开时的名单', () => {
    const onBatchRemove = vi.fn();
    mount(
      <SkillList
        skills={[makeSkill('alpha'), makeSkill('beta')]}
        loading={false}
        selId={null}
        onSel={vi.fn()}
        canBatchMode={false}
        canBatchRemove
        onBatchMode={vi.fn()}
        onBatchRemove={onBatchRemove}
        undoAvailable={false}
        onUndo={vi.fn()}
        upstream={null}
        upstreamBusy={false}
        onCheckUpstream={vi.fn()}
      />,
    );

    clickBtn('选择');
    clickBtn('alpha');
    clickBtn('移除 (1)');

    const dlg = document.body.querySelector('[role="alertdialog"]');
    expect(dlg).not.toBeNull();
    expect(dlg!.textContent).toContain('移除 1 个自装 skill？');

    clickBtn('移除 1 个 skill');

    expect(onBatchRemove).toHaveBeenCalledTimes(1);
    expect(onBatchRemove).toHaveBeenCalledWith(['alpha']);
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();

    // 再次勾选其他 skill，确认弹窗不会自己冒出来
    clickBtn('beta');
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
  });
});
