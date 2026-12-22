// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OPTIONAL_CAPS, REQUIRED_CAPS, type CapabilityDecl, type EgressInfo, type EngineDescriptor,
} from '@cosyee/shared';
import { canUse, EgressStatus, EngineCapabilities, EngineIdentity } from './EngineDisplay';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const capabilities: CapabilityDecl[] = [...REQUIRED_CAPS, 'effort', 'images'].map((id) => ({ id, version: 1 }));
const engine: EngineDescriptor = {
  type: 'test-echo', label: '回声', icon: 'unregistered', contractVersion: 1, machine: 'east',
  available: true, capabilities,
};

let root: Root;
let host: HTMLDivElement;
const http = vi.fn();
beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  http.mockReset();
  vi.stubGlobal('fetch', http);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  document.body.style.pointerEvents = '';
});
const render = (node: ReactNode) => act(async () => root.render(node));

describe('引擎身份', () => {
  it('名称和图标按描述符解析，未知资源不发外部请求', async () => {
    await render(<EngineIdentity engine={{ ...engine, label: '新引擎', icon: 'pi' }} />);
    expect(host.textContent).toBe('新引擎');
    expect(host.querySelector('[data-brand="pi"]')).toBeTruthy();
    await render(<EngineIdentity engine={{ ...engine, icon: 'https://invalid.example/image' }} />);
    expect(host.querySelector('img')).toBeNull();
    expect(host.querySelector('svg')).toBeTruthy();
    expect(http).not.toHaveBeenCalled();
  });
});

describe('能力与出口', () => {
  it('所有未声明的可选能力、未知 ID 均无入口，停用只显示原因，按会话而非目录声明', async () => {
    for (const id of OPTIONAL_CAPS) expect(canUse([], id)).toBe(false);
    const caps = [{ id: 'future', version: 2 }, { id: 'effort', version: 1, disabledReason: '请升级' }];
    await render(<EngineCapabilities capabilities={caps} />);
    expect(host.textContent).toBe('思考强度暂不可用，请升级');
    expect(http).not.toHaveBeenCalled();
  });

  it.each<[EgressInfo['state'], string]>([
    ['idle', '待启动'], ['applying', '应用中'], ['ok', '正常'], ['blocked', '已阻断'], ['fault', '故障'],
  ])('出口 %s 只读', async (state, label) => {
    await render(<EgressStatus egress={{ mode: 'direct', state }} />);
    expect(host.textContent).toContain('直连 · ' + label);
    expect(host.querySelector('button')).toBeNull();
  });
});
