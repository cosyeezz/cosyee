// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SessionSummary } from '@cosyee/shared';
import CollabPanel, { collabOsKey, collabReceived, type CollabClient, type CollabPanelProps } from './CollabPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function s(id: string, machine: string, src: string, title: string, at: number, dot: SessionSummary['dot'] = null): SessionSummary {
  return { id, cwd: '/home/u', title, lastActiveAt: at, dot, peer: { machine, sessionId: src, title } } as unknown as SessionSummary;
}

const client = (over: Partial<CollabClient> = {}): CollabClient => ({
  peers: vi.fn(async () => ({
    self: 'me',
    peers: [
      { name: 'mac', agent: 'mac', url: 'http://1.2.3.4:7878', os: 'macOS', version: '1.0.0', online: true },
      { name: 'nas', agent: 'nas', url: 'http://1.2.3.5:7878', online: false },
    ],
  })),
  info: vi.fn(async () => ({ version: '1', machine: 'me', workspace: '/home/u', defaults: { model: 'sonnet', effort: 'medium' as const } })),
  settings: vi.fn(async () => ({})),
  saveSettings: vi.fn(async (x) => x),
  ...over,
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function mount(props: Partial<CollabPanelProps> & { client: CollabClient }) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<CollabPanel open inline onClose={() => {}} sessions={[]} onJump={() => true} {...props} />);
  });
  return host;
}

const byText = (el: HTMLElement, text: string) =>
  [...el.querySelectorAll<HTMLElement>('*')].find((n) => n.children.length === 0 && n.textContent === text) ?? null;

describe('collabReceived', () => {
  it('按来源机器 + 来源会话归组，按最近活动倒序，运行中任一即运行中', () => {
    const out = collabReceived([
      s('a', 'mac', 'x', '旧标题', 10),
      { ...s('b', 'mac', 'x', '新标题', 30, 'attention'), running: true },
      s('c', 'pc', 'y', '别的', 20),
      { id: 'local', cwd: '/', title: 't', lastActiveAt: 99, dot: null } as unknown as SessionSummary,
    ]);
    expect(out.map((r) => [r.machine, r.count, r.latestId, r.title, r.running])).toEqual([
      ['mac', 2, 'b', '新标题', true],
      ['pc', 1, 'c', '别的', false],
    ]);
  });

  it('系统名映射到磁贴配色', () => {
    expect(collabOsKey('macOS')).toBe('mac');
    expect(collabOsKey('windows')).toBe('win');
    expect(collabOsKey('linux')).toBe('linux');
    expect(collabOsKey(undefined)).toBe('other');
  });
});

describe('CollabPanel', () => {
  it('显示在线台数、机器与收到的会话，点会话跳转', async () => {
    const onJump = vi.fn(() => true);
    const el = await mount({ client: client(), sessions: [s('a', 'mac', 'x', '修复构建', 5)], onJump });
    expect(el.querySelector('.cz-collab__big b')?.textContent).toBe('1');
    expect(el.textContent).toContain('本机 me');
    expect(byText(el, 'nas')).toBeTruthy();
    expect(el.textContent).toContain('离线');
    act(() => el.querySelector<HTMLButtonElement>('.cz-collab-recv')!.click());
    expect(onJump).toHaveBeenCalledWith('a');
  });

  it('读取失败显示错误', async () => {
    const el = await mount({ client: client({ peers: vi.fn(async () => { throw new Error('boom'); }) }) });
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('boom');
  });

  it('保存协同工作空间后回报新目录', async () => {
    const onWorkspaceChange = vi.fn();
    const c = client({ info: vi.fn(async () => ({ version: '1', machine: 'me', workspace: '/w', defaults: { model: 'sonnet', effort: 'medium' as const } })) });
    const el = await mount({ client: c, onWorkspaceChange });
    act(() => [...el.querySelectorAll('button')].find((b) => b.textContent === '更改')!.click());
    const input = el.querySelector<HTMLInputElement>('input[aria-label="协同工作空间"]')!;
    act(() => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      set.call(input, '/w');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => [...el.querySelectorAll('button')].find((b) => b.textContent === '保存')!.click());
    expect(c.saveSettings).toHaveBeenCalledWith({ workspace: '/w' });
    expect(onWorkspaceChange).toHaveBeenCalledWith('/w');
  });
});
