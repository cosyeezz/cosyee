// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOPOLOGY_ROUTES, type TopologyView } from '@cosyee/shared';
import { NetworkPanel } from './NetworkPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sampleView: TopologyView = {
  machine: 'local',
  version: 1,
  vm: { kind: 'wsl2', state: 'running', version: '1.0.0' },
  namespaces: [{ id: 'work', name: '工作', nodeId: 'n1', state: 'ok' }],
  nodes: [
    { id: 'n1', name: '东京 01', protocol: 'vless', address: 'n1.example.net:443', source: 'manual', state: 'ok', latencyMs: 60 },
    { id: 'n2', name: '新加坡 02', protocol: 'vless', address: 'n2.example.net:443', source: 'manual', state: 'ok', latencyMs: 90 },
  ],
  subscriptions: [],
  members: [
    { member: { kind: 'account', type: 'codex', accountId: 'a1' }, label: '演示账号', groupLabel: 'Codex', icon: 'codex', namespaceId: 'work', active: 0 },
  ],
  importable: { nodes: 0, subscriptions: 0 },
};

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (String(url).includes(TOPOLOGY_ROUTES.view)) {
      return new Response(JSON.stringify(sampleView), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({}), { status: 404 });
  }));
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

describe('NetworkPanel', () => {
  it('渲染标题、语义角色与内容区，关闭后焦点回到打开它的按钮', async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" id="opener" onClick={() => setOpen(true)}>打开窗口</button>
          {open && <NetworkPanel onClose={() => setOpen(false)} />}
        </div>
      );
    }

    act(() => root!.render(<Harness />));
    const opener = document.getElementById('opener') as HTMLButtonElement;
    act(() => {
      opener.focus();
      opener.click();
    });
    await flush();

    const dialog = document.querySelector<HTMLElement>('.cz-evolve.cz-modal[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute('aria-label')).toBe('虚拟机与网络');
    expect(dialog!.querySelector('h2')?.textContent).toBe('虚拟机与网络');
    expect(dialog!.querySelector('.cz-netpanel__body')).not.toBeNull();

    // Esc 关闭后焦点回到 opener
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush();
    expect(document.querySelector('.cz-evolve.cz-modal')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('点内部弹窗和按 Esc 只关最上层，不误关外层窗口', async () => {
    const onClose = vi.fn();
    act(() => root!.render(<NetworkPanel onClose={onClose} />));
    await flush();

    // 打开内置的虚拟机状态弹窗（原生 dialog）
    const vmBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('Linux VM'));
    expect(vmBtn).toBeTruthy();
    act(() => { vmBtn!.click(); });
    await flush();

    const innerDialog = document.querySelector<HTMLDialogElement>('dialog[open]');
    expect(innerDialog).not.toBeNull();

    // 点击内部 dialog 里的内容不会关闭外层窗口
    act(() => {
      innerDialog!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    // 按一次 Esc 只关内层 dialog，外层窗口仍在
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush();
    expect(document.querySelector('dialog[open]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // 再按一次 Esc 才关闭外层窗口
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
