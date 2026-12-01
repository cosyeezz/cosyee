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

  it('列出对象与问题，发起优化直接预填完整命令并关闭面板', async () => {
    stubFetch((url) => url.includes('/api/evolve/issues')
      ? { ok: true, status: 200, body: { issues: [issue], summary } }
      : { ok: true, status: 200, body: { changes: [] } });
    const p = props();
    mount(<EvolvePanel summary={summary} focusTarget="skill:browser" {...p} />);
    await flush();
    expect(document.body.textContent).toContain('重复执行同一条命令');
    expect(document.body.textContent).toContain('研究代理');
    const go = document.querySelector<HTMLButtonElement>('.cz-evolve__foot .is-primary')!;
    act(() => { go.click(); });
    expect(p.onStartInNewSession).toHaveBeenCalledWith('/cosyee:evolve skill:browser');
    // 测试环境没有 element.animate：关闭立即生效
    expect(p.onClose).toHaveBeenCalled();
  });

  it('对象上的发起按钮预填该对象的命令', async () => {
    stubFetch(() => ({ ok: true, status: 200, body: { issues: [issue], summary } }));
    const p = props();
    mount(<EvolvePanel summary={summary} {...p} />);
    await flush();
    const btn = document.querySelector<HTMLButtonElement>('[aria-label="发起优化 研究代理"]')!;
    act(() => { btn.click(); });
    expect(p.onStartInNewSession).toHaveBeenCalledWith('/cosyee:evolve agent:research');
  });

  it('只有 layer 为 code 的问题显示「复制为任务」', async () => {
    const codeIssue = { ...issue, id: 'i2', layer: 'code' as const, title: '需要改源码' };
    stubFetch(() => ({ ok: true, status: 200, body: { issues: [issue, codeIssue], summary } }));
    mount(<EvolvePanel summary={summary} focusTarget="skill:browser" {...props()} />);
    await flush();
    const copies = [...document.querySelectorAll('button')].filter((b) => b.textContent?.includes('复制为任务'));
    expect(copies).toHaveLength(1);
  });
});
