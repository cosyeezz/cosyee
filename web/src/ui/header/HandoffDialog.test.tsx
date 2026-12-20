// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { HANDOFF_RUNNING_HINT, HandoffDialog, type HandoffDialogProps } from './HandoffDialog';
import { openSelect, pickSelect, selectValue } from '../kit/selectTestUtils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

const MODELS = {
  list: [
    { value: 'm1', displayName: 'M1', efforts: ['low', 'medium', 'high'] },
    { value: 'm2', displayName: 'M2', efforts: ['low', 'medium', 'high'] },
    { value: 'm3', displayName: 'M3', efforts: ['low', 'medium', 'high'] },
  ] as never,
  map: null,
};

const PI_MODELS = {
  list: [
    {
      value: 'p/a', displayName: 'A', description: '模型 A 的说明',
      efforts: ['high', 'none'], defaultEffort: 'none',
      effortDescriptions: {
        none: '关闭', high: '高强度',
        ultra: 'Maximum reasoning with automatic task delegation',
        persistent: 'Keep working on long-running tasks',
      },
      unsupportedEfforts: ['ultra', 'persistent'],
    },
    { value: 'p/b', displayName: 'B', efforts: ['low'] },
  ] as never,
  map: null,
};

function mount(p: Partial<HandoffDialogProps> = {}) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const props: HandoffDialogProps = {
    from: { id: 'a', label: '个人 Max' },
    accounts: [
      { id: 'a', label: '个人 Max', quota: null },
      { id: 'b', label: '团队 Pro', quota: null },
      { id: 'c', label: '备用', disabled: true, note: '未登录' },
    ],
    models: { a: MODELS, b: MODELS },
    memory: { a: { model: 'm2', effort: 'low' }, b: { model: 'm3', effort: 'high' } },
    defaults: { model: 'm1', effort: 'medium' },
    session: { model: 'm3', effort: 'high' },
    running: false,
    onConfirm: vi.fn(),
    onClose: vi.fn(),
    ...p,
  };
  act(() => root!.render(<HandoffDialog {...props} />));
  return props;
}
const dlg = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const trig = (label: string) => dlg().querySelector<HTMLElement>(`[aria-label="${label}"]`)!;
const sel = (label: string) => ({ value: selectValue(trig(label)) });
const btn = (text: string) => [...dlg().querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text)!;
const click = async (el: Element) => act(async () => void el.dispatchEvent(new MouseEvent('click', { bubbles: true })));

describe('HandoffDialog', () => {
  const agy = {
    defaults: { model: 'm1', effort: 'medium' },
    accounts: [
      { id: 'a', label: 'Agy 同名', quota: [{ key: 'm1', label: 'M1', percent: 80, severity: 'normal', resetsAt: null }] },
      { id: 'agy2', label: 'Agy 备用', quota: [{ key: 'm1', label: 'M1', percent: 10, severity: 'normal', resetsAt: null }] },
    ],
  } satisfies NonNullable<HandoffDialogProps['targets']>['agy'];

  it('不传 targets 时隐藏引擎切换', () => {
    mount();
    expect(trig('会话引擎')).toBeNull();
  });

  it('切到 Agy 后提交剩余额度最多的 Agy 账号，整理仍用原账号', async () => {
    const { onConfirm } = mount({ targets: { agy } });
    await click(btn('Agy'));
    expect(sel('新会话用账号').value).toBe('agy2');
    await click(btn('交给新会话'));
    expect(onConfirm).toHaveBeenCalledWith({
      organize: expect.objectContaining({ account: 'a' }),
      target: expect.objectContaining({ engine: 'agy', account: 'agy2' }),
    });
  });

  it('Agy 账号均停用时提示并禁止交接', async () => {
    mount({ targets: { agy: { ...agy, accounts: [{ ...agy.accounts[0], disabled: true }] } } });
    await click(btn('Agy'));
    expect(dlg().textContent).toContain('没有可用的 Agy 账号');
    expect(btn('交给新会话').disabled).toBe(true);
  });

  it('Agy 账号未读到时提示读取中并禁止交接', async () => {
    mount({ targets: { agy: { ...agy, accounts: null } } });
    await click(btn('Agy'));
    expect(dlg().textContent).toContain('正在读取账号…');
    expect(btn('交给新会话').disabled).toBe(true);
  });

  it('跨引擎同 ID 账号不标当前', async () => {
    mount({ targets: { agy } });
    await click(btn('Agy'));
    await openSelect(trig('新会话用账号'));
    const row = [...document.querySelectorAll('[role="option"]')].find(el => el.textContent?.includes('Agy 同名'));
    expect(row).toBeDefined();
    expect(row!.textContent).not.toContain('当前');
  });

  it('按记忆恢复目标引擎和账号', () => {
    mount({ targets: { agy }, pref: {
      organize: { account: 'a', model: 'm1' },
      target: { engine: 'agy', account: 'a', model: 'm1' },
    } });
    expect(btn('Agy').getAttribute('aria-checked')).toBe('true');
    expect(sel('新会话用账号').value).toBe('a');
  });

  it('没有记忆：整理 = 原账号 + 会话当前模型，新会话 = 原账号 + 该账号默认模型', () => {
    mount();
    expect(sel('整理用账号').value).toBe('a');
    expect(sel('整理用模型').value).toBe('m3');
    expect(sel('整理用思考程度').value).toBe('high');
    expect(sel('新会话用账号').value).toBe('a');
    expect(sel('新会话用模型').value).toBe('m2');
    expect(sel('新会话用思考程度').value).toBe('low');
  });

  it('有记忆：两组按记忆取值', () => {
    mount({ pref: { organize: { account: 'b', model: 'm1', effort: 'medium' }, target: { account: 'b', model: 'm3', effort: 'high' } } });
    expect(sel('整理用账号').value).toBe('b');
    expect(sel('整理用模型').value).toBe('m1');
    expect(sel('新会话用账号').value).toBe('b');
    expect(sel('新会话用模型').value).toBe('m3');
    expect(sel('新会话用思考程度').value).toBe('high');
  });

  it('记忆里的账号不可用：落回原账号', () => {
    mount({ pref: { organize: { account: 'c', model: 'm1' }, target: { account: 'zz', model: 'm1' } } });
    expect(sel('整理用账号').value).toBe('a');
    expect(sel('新会话用账号').value).toBe('a');
  });

  it('执行中：主按钮置灰并提示', () => {
    mount({ running: true });
    expect(btn('交给新会话').disabled).toBe(true);
    expect(dlg().textContent).toContain(HANDOFF_RUNNING_HINT);
  });

  it.each([true, false])('有委派时提示收尾和时限，双击仅提交一次（主轮执行中=%s）', (running) => {
    const onConfirm = vi.fn(() => new Promise<void>(() => {}));
    mount({ running, delegatesRunning: 3, onConfirm });
    expect(dlg().textContent).toContain('将请 3 个子代理先收尾，最多等待 2 分钟');
    expect(dlg().textContent).toContain('收尾消息无法撤回');
    expect(dlg().textContent).not.toContain(HANDOFF_RUNNING_HINT);
    const submit = btn('交给新会话');
    expect(submit.disabled).toBe(false);
    act(() => { submit.click(); submit.click(); });
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(submit.disabled).toBe(true);
  });

  it('仅保存设置不受收尾、执行或其他后台工作影响', async () => {
    const { onConfirm } = mount({ mode: 'settings', running: true, delegatesRunning: 2, blocker: 'background' });
    expect(dlg().querySelector('.cz-handoff__running')).toBeNull();
    expect(btn('保存').disabled).toBe(false);
    await click(btn('保存'));
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it('提交：回调收到两组生效值（换账号后模型取该账号默认）', async () => {
    const onConfirm = vi.fn();
    mount({ onConfirm });
    await pickSelect(trig('新会话用账号'), 'b');
    expect(sel('新会话用模型').value).toBe('m3');
    await click(btn('交给新会话'));
    expect(onConfirm).toHaveBeenCalledWith({
      organize: { account: 'a', model: 'm3', effort: 'high' },
      target: { account: 'b', model: 'm3', effort: 'high' },
    });
  });

  it('Codex：思考程度只列真实档位 + 默认项，保留支持的持续档位；换模型不支持回 default', async () => {
    const CODEX = {
      list: [
        { value: 'astra', displayName: 'Astra', efforts: ['low', 'medium', 'high', 'persistent'], defaultEffort: 'low' },
        { value: 'mini', displayName: 'Mini', efforts: ['low', 'high'], defaultEffort: 'high' },
      ] as never,
      map: null,
    };
    const onConfirm = vi.fn();
    mount({
      sourceEngine: 'codex',
      models: { a: CODEX, b: CODEX },
      memory: { a: { model: 'astra', effort: 'persistent' } },
      defaults: { model: 'astra', effort: 'default' },
      session: { model: 'astra', effort: 'persistent' },
      onConfirm,
    });
    expect(sel('整理用思考程度').value).toBe('persistent');
    expect(sel('新会话用思考程度').value).toBe('persistent');
    expect(await openSelect(trig('新会话用思考程度'))).toEqual(['默认（低）', '低', '中等', '高', '持续']);
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    await pickSelect(trig('新会话用模型'), 'mini');
    expect(sel('新会话用思考程度').value).toBe('default');
    await click(btn('交给新会话'));
    expect(onConfirm).toHaveBeenCalledWith({
      organize: { account: 'a', model: 'astra', effort: 'persistent' },
      target: { account: 'a', model: 'mini', effort: 'default' },
    });
  });

  it('Pi 动态模型：默认档、顺序/描述与未支持禁用；空表与缺失提示且禁止交接', async () => {
    const p = mount({
      sourceEngine: 'pi', models: { a: PI_MODELS, b: PI_MODELS },
      memory: {}, defaults: { model: '', effort: 'medium' }, session: null, pref: null,
    });
    expect(sel('整理用模型').value).toBe('p/a');
    expect(sel('整理用思考程度').value).toBe('none');
    expect(await openSelect(trig('整理用模型'))).toEqual(['A', 'B']);
    const modelOption = document.querySelector<HTMLElement>('[role="option"][data-value="p/a"]')!;
    expect(modelOption.getAttribute('title')).toBe('模型 A 的说明');
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    expect(await openSelect(trig('整理用思考程度'))).toEqual([
      '高', '关闭', '极致（暂不可用）', '持续（暂不可用）',
    ]);
    const highOption = document.querySelector<HTMLElement>('[role="option"][data-value="high"]')!;
    expect(highOption.getAttribute('title')).toBe('高强度');
    const noneOption = document.querySelector<HTMLElement>('[role="option"][data-value="none"]')!;
    expect(noneOption.getAttribute('title')).toBeNull();
    const disabled = document.querySelector<HTMLElement>('[role="option"][data-value="ultra"]');
    expect(disabled?.getAttribute('aria-disabled')).toBe('true');
    expect(disabled?.textContent).toBe('极致（暂不可用）');
    expect(disabled?.textContent).not.toContain('Maximum');
    expect(disabled?.getAttribute('title')).toBe(
      '当前 pi 不支持该档位\nMaximum reasoning with automatic task delegation',
    );
    expect(disabled?.classList.contains('has-tooltip')).toBe(true);
    const disabledPersistent = document.querySelector<HTMLElement>('[role="option"][data-value="persistent"]');
    expect(disabledPersistent?.getAttribute('aria-disabled')).toBe('true');
    expect(disabledPersistent?.textContent).toBe('持续（暂不可用）');
    expect(disabledPersistent?.textContent).not.toContain('Keep working');
    expect(disabledPersistent?.getAttribute('title')).toBe(
      '当前 pi 不支持该档位\nKeep working on long-running tasks',
    );
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    await click(btn('交给新会话'));
    expect(p.onConfirm).toHaveBeenCalledWith({
      organize: expect.objectContaining({ account: 'a', model: 'p/a', effort: 'none' }),
      target: expect.objectContaining({ account: 'a', model: 'p/a', effort: 'none' }),
    });

    act(() => root!.unmount());
    host!.remove();
    root = host = null;
    mount({
      sourceEngine: 'pi', models: { a: { list: [], map: null } },
      memory: {}, defaults: { model: '', effort: 'medium' }, session: null, pref: null,
    });
    expect(dlg().textContent).toContain('该账号暂无可用模型');
    expect(btn('交给新会话').disabled).toBe(true);
    act(() => root!.unmount());
    host!.remove();
    root = host = null;
    mount({
      sourceEngine: 'pi', models: { a: { list: undefined, map: null } },
      memory: {}, defaults: { model: '', effort: 'medium' }, session: null, pref: null,
    });
    expect(dlg().textContent).toContain('正在加载模型…');
    expect(btn('交给新会话').disabled).toBe(true);
  });

  it('Pi 目标引擎按动态模型取默认档；记忆里已移除的模型回落到可用默认', async () => {
    const p = mount({
      targets: { pi: {
        accounts: [{ id: 'a', label: 'Pi 账号', quota: null }],
        models: { a: PI_MODELS }, memory: {}, defaults: { model: '', effort: 'medium' },
      } },
    });
    await click(btn('Pi'));
    expect(sel('新会话用模型').value).toBe('p/a');
    expect(sel('新会话用思考程度').value).toBe('none');
    await click(btn('交给新会话'));
    expect(p.onConfirm).toHaveBeenCalledWith({
      organize: expect.objectContaining({ account: 'a', model: 'm3', effort: 'high' }),
      target: expect.objectContaining({ engine: 'pi', account: 'a', model: 'p/a', effort: 'none' }),
    });

    act(() => root!.unmount());
    host!.remove();
    root = host = null;
    mount({
      sourceEngine: 'pi', models: { a: PI_MODELS, b: PI_MODELS },
      memory: { a: { model: 'removed', effort: 'high' } },
      defaults: { model: '', effort: 'medium' }, session: null,
      pref: {
        organize: { account: 'a', model: 'removed', effort: 'high' },
        target: { account: 'a', model: 'p/b', effort: 'low' },
      },
    });
    expect(sel('整理用模型').value).toBe('p/a');
    expect(sel('整理用思考程度').value).toBe('high');
    expect(sel('新会话用模型').value).toBe('p/b');
    expect(sel('新会话用思考程度').value).toBe('low');
  });

  it('提交失败：错误显示在框内，保留选择并可重试', async () => {
    const onClose = vi.fn();
    const onConfirm = vi.fn().mockRejectedValueOnce(new Error(HANDOFF_RUNNING_HINT)).mockResolvedValueOnce(undefined);
    mount({ onConfirm, onClose });
    await pickSelect(trig('新会话用账号'), 'b');
    await click(btn('交给新会话'));
    expect(dlg().textContent).toContain(HANDOFF_RUNNING_HINT);
    expect(onClose).not.toHaveBeenCalled();
    expect(btn('交给新会话').disabled).toBe(false);
    expect(sel('新会话用账号').value).toBe('b');
    await click(btn('交给新会话'));
    expect(onConfirm).toHaveBeenCalledTimes(2);
    expect(onConfirm.mock.calls[1]).toEqual(onConfirm.mock.calls[0]);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('下拉打开时按 Esc 只关下拉，再按 Esc 才关弹窗', async () => {
    const onClose = vi.fn();
    mount({ onClose });
    await openSelect(trig('新会话用账号'));
    expect(document.querySelectorAll('[role="option"]').length).toBeGreaterThan(0);

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelectorAll('[role="option"]').length).toBe(0);

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
