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
      value: 'p/a', displayName: 'A',
      efforts: ['high', 'none'], defaultEffort: 'none',
      effortDescriptions: { none: '关闭', high: '高强度', persistent: 'Keep working on long-running tasks' },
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

  it('初开、切类型和换号不读模型；键盘展开只请求对应组和引擎的目标账号', async () => {
    const source = vi.fn();
    const target = vi.fn();
    mount({
      sourceEngine: 'pi', models: {}, onNeedModels: source,
      targets: { codex: {
        accounts: [{ id: 'a', label: '同名' }, { id: 'b', label: '备用' }],
        defaults: { model: '', effort: 'medium' }, onNeedModels: target,
      } },
    });
    await click(btn('Codex'));
    expect(btn('交给新会话').disabled).toBe(true);
    expect(trig('新会话用模型').closest('.cz-handoff__field')?.querySelector('[role="status"]')?.textContent)
      .toBe('请展开模型列表并选择模型。');
    expect(trig('整理用模型').closest('.cz-handoff__field')?.textContent).not.toContain('请展开模型列表');
    await pickSelect(trig('新会话用账号'), 'b');
    await pickSelect(trig('整理用账号'), 'b');
    expect(source).not.toHaveBeenCalled();
    expect(target).not.toHaveBeenCalled();
    expect(await openSelect(trig('新会话用模型'))).toEqual(['正在加载模型…']);
    expect(target.mock.calls).toEqual([['b']]);
    expect(source).not.toHaveBeenCalled();
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    await openSelect(trig('整理用模型'));
    expect(source.mock.calls).toEqual([['b']]);
    expect(target).toHaveBeenCalledTimes(1);
  });

  it('Codex 目录未读可用默认值交接；展开后明确返回空表才拦截', async () => {
    const codex = {
      accounts: [{ id: 'b', label: '备用' }], defaults: { model: 'm1', effort: 'medium' as const }, onNeedModels: vi.fn(),
    };
    const p = mount({ targets: { codex } });
    await click(btn('Codex'));
    expect(btn('交给新会话').disabled).toBe(false);
    expect(dlg().textContent).not.toContain('请展开模型列表');
    expect(codex.onNeedModels).not.toHaveBeenCalled();
    await openSelect(trig('新会话用模型'));
    act(() => root!.render(<HandoffDialog {...p} targets={{ codex: { ...codex, models: { b: { list: [], map: null } } } }} />));
    expect(codex.onNeedModels.mock.calls).toEqual([['b']]);
    expect(dlg().textContent).not.toContain('请展开模型列表');
    expect(dlg().textContent).toContain('该账号暂无可用模型');
    expect(btn('交给新会话').disabled).toBe(true);
  });

  it('切到无默认模型的引擎时提示展开；列表到达后提示消失且可直接交接', async () => {
    const codex = {
      accounts: [{ id: 'b', label: '备用' }], defaults: { model: '', effort: 'medium' as const }, onNeedModels: vi.fn(),
    };
    const p = mount({ targets: { codex } });
    await click(btn('Codex'));
    expect(dlg().textContent).toContain('请展开模型列表并选择模型。');
    expect(btn('交给新会话').disabled).toBe(true);
    expect(codex.onNeedModels).not.toHaveBeenCalled();
    const trigger = trig('新会话用模型');
    await openSelect(trigger);
    act(() => root!.render(<HandoffDialog {...p} targets={{ codex: { ...codex, models: { b: MODELS } } }} />));
    expect(codex.onNeedModels.mock.calls).toEqual([['b']]);
    expect(trig('新会话用模型')).toBe(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(sel('新会话用模型').value).toBe('m1');
    expect(dlg().textContent).not.toContain('请展开模型列表');
    expect(btn('交给新会话').disabled).toBe(false);
  });

  it('Pi 目录未读时会话模型、账号记忆可直接交接，不请求模型', async () => {
    const p = mount({ sourceEngine: 'pi', models: {}, onNeedModels: vi.fn() });
    await pickSelect(trig('新会话用账号'), 'b');
    expect(btn('交给新会话').disabled).toBe(false);
    await click(btn('交给新会话'));
    expect(p.onConfirm).toHaveBeenCalledWith({
      organize: { account: 'a', model: 'm3', effort: 'high' },
      target: { account: 'b', model: 'm3', effort: 'high' },
    });
    expect(p.onNeedModels).not.toHaveBeenCalled();
  });

  it('Pi 没有任何默认模型时可展开；同账号两组随目录到达更新，手选只改本组', async () => {
    const p = mount({
      sourceEngine: 'pi', models: {}, memory: {}, session: null,
      defaults: { model: '', effort: 'medium' }, onNeedModels: vi.fn(),
    });
    expect(btn('交给新会话').disabled).toBe(true);
    const trigger = trig('新会话用模型');
    await openSelect(trigger);
    act(() => root!.render(<HandoffDialog {...p} models={{ a: PI_MODELS }} />));
    expect(trig('新会话用模型')).toBe(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(sel('整理用模型').value).toBe('p/a');
    expect(sel('整理用思考程度').value).toBe('none');
    const opt = document.querySelector<HTMLElement>('[role="option"][data-value="p/b"]')!;
    await act(async () => { opt.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(p.onNeedModels).toHaveBeenCalledTimes(1);
    expect(p.onNeedModels).toHaveBeenCalledWith('a');
    await click(btn('交给新会话'));
    expect(p.onConfirm).toHaveBeenCalledWith({
      organize: { account: 'a', model: 'p/a', effort: 'none' },
      target: { account: 'a', model: 'p/b', effort: 'low' },
    });
  });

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

  it('Pi 动态模型：默认档、顺序/描述与未支持禁用；空表与缺失提示且禁止交接', async () => {
    const p = mount({
      sourceEngine: 'pi', models: { a: PI_MODELS, b: PI_MODELS },
      memory: {}, defaults: { model: '', effort: 'medium' }, session: null, pref: null,
    });
    expect(sel('整理用模型').value).toBe('p/a');
    expect(sel('整理用思考程度').value).toBe('none');
    expect(await openSelect(trig('整理用思考程度'))).toEqual(['高', '关闭', '极致', '持续']);
    expect(document.querySelector<HTMLElement>('[role="option"][title="高强度"]')?.textContent).toBe('高');
    const disabledOpt = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.textContent?.includes('极致'));
    expect(disabledOpt?.getAttribute('aria-disabled')).toBe('true');
    expect(disabledOpt?.getAttribute('title')).toBe('当前 pi 不支持该档位');
    const persistentOpt = document.querySelector<HTMLElement>('[role="option"][data-value="persistent"]')!;
    expect(persistentOpt.textContent).toBe('持续');
    expect(persistentOpt.getAttribute('aria-disabled')).toBe('true');
    expect(persistentOpt.getAttribute('title')).toBe('当前 pi 不支持该档位 · Keep working on long-running tasks');
    expect(document.body.textContent).not.toContain('Keep working on long-running tasks');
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

  it('提交失败：错误显示在框内，不关闭', async () => {
    const onClose = vi.fn();
    mount({ onConfirm: () => Promise.reject(new Error('会话正在执行，停下后再交接')), onClose });
    await click(btn('交给新会话'));
    expect(dlg().textContent).toContain('会话正在执行，停下后再交接');
    expect(onClose).not.toHaveBeenCalled();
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
