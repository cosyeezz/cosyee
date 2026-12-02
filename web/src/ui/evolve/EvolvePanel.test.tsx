// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { EvolveIssue, EvolveSummary } from '@cosyee/shared';
import { EvolvePanel } from './EvolvePanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
function mount(el: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(el));
}
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };

const summary: EvolveSummary = {
  enabled: true,
  threshold: 3,
  due: ['skill:browser'],
  sourceMode: false,
  targets: [
    { target: 'skill:browser', label: '浏览器', count: 4, severe: false, due: true, chars: { current: 900, factory: 800, limit: 920 } },
    { target: 'agent:research', label: '研究代理', count: 0, severe: false, due: false },
  ],
};
const issue: EvolveIssue = {
  id: 'i1', key: 'k', target: 'skill:browser', kind: 'repeat_cmd', layer: 'text', severe: false, title: '重复执行同一条命令',
  count: 4, firstAt: Date.now() - 1000, lastAt: Date.now() - 500, status: 'open', evidence: [],
};

function stubFetch(handler: (url: string) => { ok: boolean; status: number; body: unknown }) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const r = handler(String(url));
    return { ok: r.ok, status: r.status, json: async () => r.body };
  }));
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const props = () => ({
  rev: 0,
  onClose: vi.fn(),
  onJumpSession: vi.fn(() => true),
  onStartInNewSession: vi.fn(),
});

describe('EvolvePanel', () => {
  it('接口 404 时显示空态而不是崩溃', async () => {
    stubFetch(() => ({ ok: false, status: 404, body: {} }));
    mount(<EvolvePanel summary={null} {...props()} />);
    await flush();
    expect(document.querySelector('.cz-evolve')).not.toBeNull();
    expect(document.body.textContent).toContain('暂时读不到问题清单');
  });

  it('接口返回 200 但内容不对时也不崩溃', async () => {
    stubFetch(() => ({ ok: true, status: 200, body: {} }));
    mount(<EvolvePanel summary={null} {...props()} />);
    await flush();
    expect(document.body.textContent).toContain('暂时读不到问题清单');
  });

  it('列出对象与问题，「优化」直接发送不带对象的命令并关闭面板', async () => {
    stubFetch((url) => url.includes('/api/evolve/issues')
      ? { ok: true, status: 200, body: { issues: [issue], summary } }
      : { ok: true, status: 200, body: { changes: [] } });
    const p = props();
    mount(<EvolvePanel summary={summary} focusTarget="skill:browser" {...p} />);
    await flush();
    expect(document.body.textContent).toContain('重复执行同一条命令');
    expect(document.body.textContent).toContain('研究代理');
    const foot = document.querySelector('.cz-evolve__foot')!;
    expect(foot.textContent).toContain('直接发送');
    expect(foot.textContent).not.toContain('预填');
    const go = document.querySelector<HTMLButtonElement>('.cz-evolve__foot .is-primary')!;
    expect(go.textContent).toContain('优化');
    expect(go.title).toContain('直接发送');
    act(() => { go.click(); });
    expect(p.onStartInNewSession).toHaveBeenCalledWith('/cosyee:evolve');
    // 测试环境没有 element.animate：关闭立即生效
    expect(p.onClose).toHaveBeenCalled();
  });

  it('对象列表不再有逐个发起的按钮，问题行也没有「复制为任务」', async () => {
    const codeIssue = { ...issue, id: 'i2', layer: 'code' as const, title: '需要改源码' };
    stubFetch(() => ({ ok: true, status: 200, body: { issues: [issue, codeIssue], summary } }));
    mount(<EvolvePanel summary={summary} focusTarget="skill:browser" {...props()} />);
    await flush();
    expect(document.querySelector('.cz-evolve-obj__go, [aria-label^="发起优化"]')).toBeNull();
    expect([...document.querySelectorAll('button')].some((b) => b.textContent?.includes('复制为任务'))).toBe(false);
  });

  it('「解决 bug」仅源码模式（有 sourceRepo）显示', async () => {
    const codeIssue = { ...issue, id: 'i2', layer: 'code' as const, title: '需要改源码' };
    stubFetch(() => ({ ok: true, status: 200, body: { issues: [issue, codeIssue], summary } }));
    mount(<EvolvePanel summary={summary} {...props()} />);
    await flush();
    expect(document.querySelector('.cz-evolve__foot .is-bug')).toBeNull();
    expect(document.querySelector('.cz-evolve__foot .is-primary')).not.toBeNull();
  });

  it('源码模式下没有源码层问题时「解决 bug」禁用并说明原因', async () => {
    const src = { ...summary, sourceMode: true, sourceRepo: 'F:\\repo' };
    stubFetch(() => ({ ok: true, status: 200, body: { issues: [issue], summary: src } }));
    const p = props();
    mount(<EvolvePanel summary={src} {...p} />);
    await flush();
    const bug = document.querySelector<HTMLButtonElement>('.cz-evolve__foot .is-bug')!;
    expect(bug.disabled).toBe(true);
    // 数量为 0 时不显示数量胶囊；窄宽度下说明文字隐藏，title 里仍写明会在哪个目录开会话
    expect(bug.querySelector('.cz-evolve-btn__n')).toBeNull();
    expect(bug.title).toContain('F:\\repo');
    expect(document.querySelector('.cz-evolve__foot')!.textContent).toContain('没有待处理的源码层问题');
    act(() => { bug.click(); });
    expect(p.onStartInNewSession).not.toHaveBeenCalled();
  });

  it('「解决 bug」把所有未处理的源码层问题直接发为 /cosyee:evolve bug，会话开在源码仓库', async () => {
    const src = { ...summary, sourceMode: true, sourceRepo: 'F:\\repo' };
    const codeA = { ...issue, id: 'iss_a', layer: 'code' as const, title: '浏览器卡住不退出', lastAt: Date.now() - 100 };
    const codeB = { ...issue, id: 'iss_b', target: 'agent:research' as const, layer: 'code' as const, severe: true, title: '研究代理崩溃', lastAt: Date.now() - 9000 };
    stubFetch(() => ({ ok: true, status: 200, body: { issues: [issue, codeA, codeB], summary: src } }));
    const p = props();
    mount(<EvolvePanel summary={src} focusTarget="skill:browser" {...p} />);
    await flush();
    const bug = document.querySelector<HTMLButtonElement>('.cz-evolve__foot .is-bug')!;
    expect(bug.disabled).toBe(false);
    expect(bug.querySelector('.cz-evolve-btn__n')!.textContent).toBe('2');
    expect(bug.title).toContain('F:\\repo');
    expect(bug.title).toContain('直接发送');
    expect(document.querySelector('.cz-evolve__foot')!.textContent).toContain('直接发送');
    act(() => { bug.click(); });
    expect(p.onStartInNewSession).toHaveBeenCalledTimes(1);
    const [text, cwd] = p.onStartInNewSession.mock.calls[0]! as unknown as [string, string];
    expect(cwd).toBe('F:\\repo');
    expect(text.split('\n')[0]).toBe('/cosyee:evolve bug');
    // 选中的是浏览器，但另一个对象的源码层问题也要带上；严重的在前；文本层问题不带
    expect(text).toContain('研究代理崩溃');
    expect(text).toContain('浏览器卡住不退出');
    expect(text.indexOf('研究代理崩溃')).toBeLessThan(text.indexOf('浏览器卡住不退出'));
    expect(text).toContain('iss_a');
    expect(text).toContain('iss_b');
    expect(text).not.toContain('重复执行同一条命令');
    expect(text).toContain('\n\n需要修改源码的问题：浏览器卡住不退出');
    expect(p.onClose).toHaveBeenCalled();
  });

  it('已解决的问题显示修复提交短哈希，悬停看全哈希', async () => {
    const hash = 'a3f9c21e8b04d7f6c51e2a9b3d0f4e7c18a6b2d5';
    const fixed = { ...issue, id: 'r1', status: 'resolved' as const, layer: 'code' as const, title: '已修好的问题', fixCommit: hash };
    const plain = { ...issue, id: 'r2', status: 'resolved' as const, title: '文本改好的问题' };
    stubFetch((url) => url.includes('status=resolved')
      ? { ok: true, status: 200, body: { issues: [fixed, plain], summary } }
      : url.includes('/api/evolve/issues')
      ? { ok: true, status: 200, body: { issues: [issue], summary } }
      : { ok: true, status: 200, body: { changes: [] } });
    mount(<EvolvePanel summary={summary} {...props()} />);
    await flush();
    const tab = [...document.querySelectorAll<HTMLButtonElement>('.cz-evolve-seg__btn')].find((b) => b.textContent === '已解决')!;
    act(() => { tab.click(); });
    await flush();
    const chips = document.querySelectorAll<HTMLButtonElement>('.cz-evolve-commit');
    expect(chips).toHaveLength(1);
    expect(chips[0]!.textContent).toBe('a3f9c21');
    expect(chips[0]!.title).toContain(hash);
    // 每个已解决行都留提交位（没有提交的留空），计数列才对齐
    expect(document.querySelectorAll('.cz-evolve-issue__commit')).toHaveLength(2);
    // 展开行只展开，不会顺带复制
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const head = document.querySelector<HTMLButtonElement>('.cz-evolve-issue__head')!;
    act(() => { head.click(); });
    await flush();
    expect(head.getAttribute('aria-expanded')).toBe('true');
    expect(writeText).not.toHaveBeenCalled();
    expect(document.querySelector('.cz-evolve__notice')).toBeNull();
  });
});
