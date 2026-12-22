// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DecisionEndpoint, DecisionRegistryView } from '@cosyee/shared';
import { pickSelect, selectValue } from '../kit/selectTestUtils';
import { DecisionServices } from './DecisionServices';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
type Props = ComponentProps<typeof DecisionServices>;
const first: DecisionEndpoint = {
  id: 'a', label: '甲', model: 'one', url: 'https://a.invalid/check', protocol: 'jev', auth: 'bearer',
  configured: true, threshold: 0.5, timeoutMs: 5000,
};
const registry: DecisionRegistryView = {
  endpoints: [first, { ...first, id: 'b', label: '乙', model: 'two' }], revision: 'r1',
  status: {}, defaults: { default: 'a', discovery: 'b', candidates: 'b', categories: 'b' },
};
let root: Root | undefined;
let host: HTMLElement;
async function mount(overrides: Partial<Props> = {}) {
  const props = {
    read: vi.fn<Props['read']>().mockResolvedValue(registry),
    save: vi.fn<Props['save']>().mockImplementation(async value => ({ ...value, revision: 'r2', status: {} })),
    test: vi.fn<Props['test']>().mockResolvedValue({ connected: true, registry }), onDirty: vi.fn(), ...overrides,
  };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(<DecisionServices {...props} />));
  return props;
}
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host.remove();
  document.body.style.pointerEvents = '';
});
const button = (name: string) => [...host.querySelectorAll('button')].find(b => b.textContent === name)!;
const click = async (name: string) => act(async () => button(name).click());

it('disables edits and tests when the registry has been isolated', async () => {
  const props = await mount({read:vi.fn<Props['read']>().mockResolvedValue({...registry,storageError:true,endpoints:[]})});
  expect(host.querySelector('[role=alert]')?.textContent).toContain('保留原文件');
  expect([...host.querySelectorAll('button')].map(b => b.textContent)).toEqual(['重新读取']);
  expect(host.querySelector('input, select, [role=combobox], [role=switch]')).toBeNull();
  expect(props.save).not.toHaveBeenCalled();
  expect(props.test).not.toHaveBeenCalled();
});
it('存储错误时可重新读取并恢复配置', async () => {
  const read = vi.fn<Props['read']>().mockResolvedValueOnce({ ...registry, storageError: true }).mockResolvedValue(registry);
  await mount({ read });
  await click('重新读取');
  expect(read).toHaveBeenCalledTimes(2);
  expect(host.textContent).not.toContain('配置无法读取');
});
const select = (name: string) => host.querySelector<HTMLElement>(`[aria-label="${name}"]`)!;
const pick = (name: string, value: string) => pickSelect(select(name), value);
const field = (name: string) => [...host.querySelectorAll('label')].find(l => l.textContent === name)!.querySelector('input')!;
function fill(name: string, value: string) {
  const input = field(name);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('决策服务', () => {
  it('本机密封不建同步条目，进程内旧密钥需主动重填且存储信息不回传', async () => {
    const { save } = await mount({ read: async () => ({ ...registry, credentialMode: 'local-vault', endpoints: [
      { ...first, credentialStorage: 'memory' }, { ...registry.endpoints[1], credentialStorage: 'local-vault' },
    ] }) });
    expect(host.textContent).toContain('仅存本机，不创建同步条目');
    expect(host.textContent).toContain('不会自动保存旧密钥');
    expect(host.textContent).toContain('另按作用域授权');
    expect(field('密钥').value).toBe('');
    await pick('当前服务', 'b');
    expect(host.textContent).not.toContain('旧密钥');
    await pick('当前服务', 'a');
    fill('密钥', 'mock-replacement');
    await click('保存配置');
    const value = vi.mocked(save).mock.calls[0][0];
    expect(value).not.toHaveProperty('credentialMode');
    expect(value.endpoints[0]).not.toHaveProperty('credentialStorage');
    expect(value.endpoints[0].secret).toBe('mock-replacement');
    expect(value.endpoints[1]).not.toHaveProperty('secret');
    expect(field('密钥').value).toBe('');
  });

  it('服务进程重启后未配置密钥，必须重填才能保存和测试', async () => {
    const { save, test } = await mount({ read: async () => ({ ...registry, credentialMode: 'memory',
      endpoints: [{ ...first, configured: false }, { ...registry.endpoints[1], credentialStorage: 'local-vault' }] }) });
    expect(host.textContent).toContain('未启用隐私库');
    expect(host.textContent).toContain('重启后需重填');
    expect(button('测试连接').disabled).toBe(true);
    fill('模型', 'changed');
    expect(button('保存配置').disabled).toBe(true);
    fill('密钥', 'mock-new');
    expect(button('保存配置').disabled).toBe(false);
    await pick('当前服务', 'b');
    expect(host.textContent).toContain('当前密钥由本机隐私库密封');
    expect(save).not.toHaveBeenCalled();
    expect(test).not.toHaveBeenCalled();
  });

  it('锁定暂停测试与修改，手动刷新可恢复，未知模式不推断存储策略', async () => {
    const read = vi.fn<Props['read']>().mockResolvedValueOnce({ ...registry, credentialMode: 'locked' }).mockResolvedValue(registry);
    const { save, test } = await mount({ read });
    expect(host.textContent).toContain('配置修改已暂停');
    for (const name of ['添加服务', '删除服务', '测试连接', '保存配置']) expect(button(name).disabled).toBe(true);
    expect(field('密钥').disabled).toBe(true);
    expect(select('全局默认').hasAttribute('disabled')).toBe(true);
    await click('刷新状态');
    expect(read).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('存放方式未知');
    expect(button('测试连接').disabled).toBe(false);
    expect(field('密钥').disabled).toBe(false);
    expect(save).not.toHaveBeenCalled();
    expect(test).not.toHaveBeenCalled();
  });

  it('刷新锁定状态保留草稿，跨版本不迁移草稿密钥', async () => {
    const read = vi.fn<Props['read']>().mockResolvedValueOnce(registry)
      .mockResolvedValueOnce({ ...registry, credentialMode: 'locked' })
      .mockResolvedValue({ ...registry, revision: 'other', endpoints: [{ ...first, url: 'https://new.invalid/' }] });
    const { onDirty, save } = await mount({ read });
    fill('密钥', 'mock-draft');
    await click('刷新状态');
    expect(field('密钥').disabled).toBe(true);
    expect(field('密钥').value).toBe('mock-draft');
    await click('刷新状态');
    expect(field('完整地址').value).toBe(first.url);
    expect(field('密钥').value).toBe('mock-draft');
    expect(button('保存配置').disabled).toBe(true);
    expect(save).not.toHaveBeenCalled();
    expect(onDirty).toHaveBeenLastCalledWith(true);
  });

  it('只主动测试已保存的服务，使用新版本并显示用量', async () => {
    const test = vi.fn<Props['test']>().mockResolvedValue({ connected: true, registry: {
      ...registry, revision: 'r2', status: { b: { requests: 1, succeeded: 1, failed: 0, input: 0, output: null, health: 'ok' } },
    } });
    const { save, onDirty } = await mount({ test });
    expect(host.textContent).toContain('状态未知');
    expect(host.textContent).toContain('可能收费');
    await pick('当前服务', 'b');
    fill('模型', 'new');
    expect(button('测试连接').disabled).toBe(true);
    expect(onDirty).toHaveBeenLastCalledWith(true);
    await click('保存配置');
    expect(vi.mocked(save).mock.calls[0][0].endpoints[1]).not.toHaveProperty('secret');
    expect(onDirty).toHaveBeenLastCalledWith(false);
    expect(test).not.toHaveBeenCalled();
    await click('测试连接');
    expect(test).toHaveBeenCalledTimes(1);
    expect(test).toHaveBeenCalledWith({ revision: 'r2', id: 'b' }, expect.anything());
    expect(host.textContent).toContain('输入 0 · 输出 —');
    expect(host.textContent).toContain('连接成功');
  });

  it('逐项覆盖、恢复继承并删除所有关联引用', async () => {
    const { save } = await mount();
    await pick('全局默认', 'b');
    await pick('分类判断', '-');
    expect(select('分类判断').textContent).toContain('继承能力发现');
    await pick('候选筛选', 'a');
    await pick('当前服务', 'b');
    await click('删除服务');
    expect(select('分类判断').textContent).toContain('继承全局默认');
    await click('保存配置');
    expect(vi.mocked(save).mock.calls[0][0]).toEqual({ revision: 'r1', endpoints: [first], defaults: { candidates: 'a' } });
  });

  it('新增服务需完整有效配置，支持无认证和零阈值', async () => {
    const { save } = await mount({ read: async () => ({ ...registry, endpoints: [], defaults: {} }) });
    await click('添加服务');
    const id = selectValue(select('当前服务'));
    fill('服务名称', '丙');
    fill('模型', 'three');
    await pick('协议', 'decision2');
    await pick('认证方式', 'none');
    fill('完整地址', 'http://remote.invalid/path');
    expect(button('保存配置').disabled).toBe(true);
    fill('完整地址', 'https://remote.invalid/path?key=x');
    expect(button('保存配置').disabled).toBe(true);
    fill('完整地址', 'http://localhost/path');
    fill('超时（毫秒）', '19');
    expect(button('保存配置').disabled).toBe(true);
    fill('超时（毫秒）', '20');
    fill('判断阈值', '1.1');
    expect(button('保存配置').disabled).toBe(true);
    fill('判断阈值', '0');
    await pick('全局默认', id);
    await click('保存配置');
    expect(vi.mocked(save).mock.calls[0][0]).toMatchObject({ defaults: { default: id }, endpoints: [{ id, auth: 'none', threshold: 0, protocol: 'decision2' }] });
  });

  it.each(['完整地址', '协议', '认证方式'])('%s 改变清空新密钥且不能复用原密钥', async name => {
    const { save } = await mount();
    expect(field('密钥').type).toBe('password');
    expect(field('密钥').value).toBe('');
    fill('密钥', 'mock-before');
    if (name === '完整地址') fill(name, 'https://new.invalid/check');
    else await pick(name, name === '协议' ? 'gemini' : 'google');
    expect(field('密钥').value).toBe('');
    expect(button('保存配置').disabled).toBe(true);
    fill('密钥', 'mock-after');
    await pick('当前服务', 'b');
    expect(field('密钥').value).toBe('');
    await click('保存配置');
    const endpoints = vi.mocked(save).mock.calls[0][0].endpoints;
    expect(endpoints[0].secret).toBe('mock-after');
    expect(endpoints[1]).not.toHaveProperty('secret');
    await pick('当前服务', 'a');
    expect(field('密钥').value).toBe('');
  });

  it('保存冲突保留草稿，不展示原始错误或自动覆盖', async () => {
    const save = vi.fn<Props['save']>().mockRejectedValue({ status: 409, message: 'private-detail' });
    const { read, onDirty } = await mount({ save });
    fill('模型', 'draft');
    await click('保存配置');
    expect(host.textContent).not.toContain('private-detail');
    expect(field('模型').value).toBe('draft');
    expect(button('保存配置').disabled).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    await click('放弃修改并重新读取');
    expect(field('模型').value).toBe('one');
    expect(onDirty).toHaveBeenLastCalledWith(false);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('权限不足可手动重读，过期测试不采纳新版本', async () => {
    const read = vi.fn<Props['read']>().mockRejectedValueOnce({ status: 403, message: 'private-detail' }).mockResolvedValue(registry);
    await mount({ read, test: async () => ({ connected: true, registry: { ...registry, revision: 'other' } }) });
    expect(host.textContent).toContain('权限不足');
    expect(host.textContent).not.toContain('private-detail');
    await click('重新读取');
    await click('测试连接');
    expect(host.textContent).toContain('配置已更改');
    expect(button('测试连接').disabled).toBe(true);
  });

  it.each([400, 502])('测试异常 %i 不展示正文，不重试', async status => {
    const test = vi.fn<Props['test']>().mockRejectedValue({ status, message: 'private-detail' });
    const { read } = await mount({ test });
    await click('测试连接');
    expect(host.textContent).not.toContain('private-detail');
    expect(button('测试连接').disabled).toBe(status === 400);
    expect(test).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('慢保存期间锁定，卸载取消并清脏，忽略迟到回复', async () => {
    let finish!: (view: DecisionRegistryView) => void;
    const save = vi.fn<Props['save']>().mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const { onDirty } = await mount({ save });
    fill('模型', 'next');
    await click('保存配置');
    expect(field('模型').disabled).toBe(true);
    expect(button('保存配置').disabled).toBe(true);
    act(() => root!.unmount());
    root = undefined;
    expect(save.mock.calls[0][1].aborted).toBe(true);
    expect(onDirty).toHaveBeenLastCalledWith(false);
    vi.mocked(onDirty).mockClear();
    await act(async () => finish(registry));
    expect(onDirty).not.toHaveBeenCalled();
  });
});
