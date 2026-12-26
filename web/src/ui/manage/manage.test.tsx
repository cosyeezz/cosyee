// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_KIND_CONTINUITY, ACCOUNT_KINDS, type AccountKind } from '@cosyee/shared';
import {
  createMockManageClient,
  DEFAULT_CAPABILITIES,
  type MockManageClient,
  type MockManageOptions,
  type MockScene,
} from '../../dev/manage/mock';
import { kindTitle } from './logic';
import { ManageDialog } from './ManageDialog';
import type { ManageTab } from './types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const flush = async (ticks = 5) => {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
};

const renderNode = async (node: ReactNode) => {
  await act(async () => {
    root.render(node);
  });
  await flush(8);
};

const bodyText = () => document.body.textContent ?? '';
const queryAll = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)];

const findButton = (label: string): HTMLButtonElement => {
  const matches = queryAll('button').filter(
    (b) => b.getAttribute('aria-label') === label || b.textContent?.trim() === label,
  );
  const el = matches.at(-1) as HTMLButtonElement | undefined;
  if (!el) {
    throw new Error(
      `找不到按钮：${label}\n当前按钮：${queryAll('button').map((b) => b.textContent?.trim() || b.getAttribute('aria-label')).join(' | ')}`,
    );
  }
  return el;
};

const clickButton = async (label: string) => {
  const btn = findButton(label);
  await act(async () => {
    btn.click();
  });
  await flush(8);
};

const openMenu = async (label: string) => {
  const btn = findButton(label);
  await act(async () => {
    btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  await flush(5);
};

const pickMenuItem = async (startsWith: string) => {
  const el = queryAll('[role="menuitem"]').find((m) => m.textContent?.trim().startsWith(startsWith));
  if (!el) {
    throw new Error(
      `菜单里没有：${startsWith}\n当前菜单项：${queryAll('[role="menuitem"]').map((m) => m.textContent?.trim()).join(' | ')}`,
    );
  }
  await act(async () => {
    el.click();
  });
  await flush(8);
};

const setInputValue = async (el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) => {
  await act(async () => {
    const proto = Object.getPrototypeOf(el);
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    desc?.set?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await flush(4);
};

let mountSeq = 0;

async function mountDialog(
  scene: MockScene = 'default',
  options?: MockManageOptions,
  props?: { initialTab?: ManageTab; initialKind?: AccountKind; initialFlowId?: string | null },
): Promise<MockManageClient> {
  const client = createMockManageClient(scene, options);
  const key = ++mountSeq;
  await renderNode(
    <ManageDialog
      key={key}
      client={client}
      onClose={() => {}}
      initialTab={props?.initialTab}
      initialKind={props?.initialKind}
      initialFlowId={props?.initialFlowId !== undefined ? props.initialFlowId : client.initialFlowId}
      loginView={(flow) => (
        <button type="button" onClick={() => client.simulateAuthorize(flow.flowId)}>
          测试模拟授权完成
        </button>
      )}
    />,
  );
  return client;
}

describe('全部 10 种登录流程状态', () => {
  it('need-vm：展示管理员确认说明，点安装后进入 installing', async () => {
    const client = await mountDialog('need-vm');
    expect(bodyText()).toContain('Linux 虚拟机');
    expect(bodyText()).toContain('管理员确认');
    await clickButton('安装并继续登录');
    expect(client.getSnapshot().flows[0]?.status).toBe('installing');
    expect(bodyText()).toContain('正在安装虚拟机');
  });

  it('installing：展示安装进度，可放后台关闭窗口', async () => {
    const client = await mountDialog('installing');
    expect(bodyText()).toContain('正在安装虚拟机环境 48%');
    await clickButton('在后台继续');
    expect(client.getSnapshot().flows.length).toBe(1);
    expect(bodyText()).toContain('查看进度');
  });

  it('install-failed：展示失败原因并支持重新安装', async () => {
    const client = await mountDialog('install-failed');
    expect(bodyText()).toContain('虚拟机安装未能完成');
    await clickButton('重新安装');
    expect(client.getSnapshot().flows[0]?.status).toBe('installing');
  });

  it('restart：提示重启电脑后继续', async () => {
    await mountDialog('restart');
    expect(bodyText()).toContain('请重启 DEMO-PC');
    expect(bodyText()).toContain('我已重启');
  });

  it('preparing：展示准备环境进度并允许取消', async () => {
    const client = await mountDialog('preparing');
    expect(bodyText()).toContain('正在启动隔离环境');
    await clickButton('取消登录');
    expect(client.getSnapshot().flows.length).toBe(0);
  });

  it('node-down：提供重试、换节点、改用直连三选，绝不自动改直连', async () => {
    const client = await mountDialog('node-down');
    expect(bodyText()).toContain('绝不会自动切换');
    // 1. 重试仍指向不通节点 -> 保持 node-down，不会自动改直连
    await clickButton('重试');
    expect(client.getSnapshot().flows[0]?.status).toBe('node-down');
    const rAfterRetry = client.getSnapshot().flows[0]?.route;
    expect(rAfterRetry?.place === 'vm' && rAfterRetry.via === 'node').toBe(true);
    // 2. 换可用节点 -> 进入 waiting
    await openMenu('换节点');
    await pickMenuItem('日本东京');
    expect(client.getSnapshot().flows[0]?.status).toBe('waiting');
    expect(client.getSnapshot().flows[0]?.route).toEqual({ place: 'vm', via: 'node', nodeId: 'node-jp' });
  });

  it('node-down：明确点「改用直连」才会切换直连', async () => {
    const client = await mountDialog('node-down');
    await clickButton('改用直连');
    expect(client.getSnapshot().flows[0]?.status).toBe('waiting');
    expect(client.getSnapshot().flows[0]?.route).toEqual({ place: 'vm', via: 'direct' });
  });

  it('waiting（设备码/授权码、交互式选择）：支持提交授权码和提交选择', async () => {
    const clientCode = await mountDialog('waiting-code');
    expect(bodyText()).toContain('DEMO-4829');
    const codeInput = document.querySelector<HTMLInputElement>('input[placeholder*="授权码"]')!;
    await setInputValue(codeInput, 'AUTH-OK-123');
    await clickButton('提交');
    expect(clientCode.getSnapshot().flows[0]?.status).toBe('done');

    const clientPrompt = await mountDialog('waiting-prompt');
    expect(bodyText()).toContain('请选择要绑定的工作区');
    await clickButton('个人工作区');
    expect(clientPrompt.getSnapshot().flows[0]?.status).toBe('done');
  });

  it('duplicate：展示两个位置并支持选择「改用这一处」', async () => {
    const client = await mountDialog('duplicate');
    expect(bodyText()).toContain('这个账号已经在本机登录过');
    await clickButton('改用这一处');
    expect(client.getSnapshot().flows[0]?.status).toBe('done');
  });

  it('done 与带 warning 的 done：分别展示完成与提醒文案', async () => {
    await mountDialog('done');
    expect(bodyText()).toContain('已添加到账号列表');
    await mountDialog('done-warning');
    expect(bodyText()).toContain('已添加到账号列表');
    expect(bodyText()).toContain('暂未读取到历史会话');
  });

  it('failed：展示失败原因并支持重试', async () => {
    const client = await mountDialog('failed');
    expect(bodyText()).toContain('授权页返回超时');
    await clickButton('重试');
    expect(client.getSnapshot().flows[0]?.status).toBe('waiting');
  });
});

describe('登录流程生命周期与防错', () => {
  it('关窗不中断流程，再从横幅接回原流程；点取消才结束且不留空账号', async () => {
    const client = await mountDialog('waiting');
    const beforeCount = client.getSnapshot().accounts.length;
    await clickButton('在后台继续');
    expect(client.getSnapshot().flows.length).toBe(1);
    expect(bodyText()).toContain('继续登录');
    await clickButton('继续登录');
    expect(bodyText()).toContain('请在浏览器中确认授权');
    await clickButton('取消登录');
    expect(client.getSnapshot().flows.length).toBe(0);
    expect(client.getSnapshot().accounts.length).toBe(beforeCount);
  });

  it('同一账号已有登录流程时，再次触发重登自动接回原流程', async () => {
    const client = await mountDialog('default');
    let startedId = '';
    await act(async () => {
      const started = await client.startLogin({
        kind: 'claude',
        method: 'oauth',
        route: { place: 'host' },
        accountId: 'acc-claude-err',
      });
      startedId = started.flowId;
    });
    await flush(6);
    // 点失效账号行的「重新登录」-> startLogin 抛 LoginInProgressError -> 自动接回 startedId
    await clickButton('重新登录');
    expect(client.getSnapshot().flows.filter((f) => f.targetAccountId === 'acc-claude-err').length).toBe(1);
    expect(client.getSnapshot().flows[0]?.flowId).toBe(startedId);
    expect(bodyText()).toContain('请在打开的网页中完成授权');
  });

  it('防重复提交：startLogin 未返回时再次点击不会发起第二次请求', async () => {
    const client = await mountDialog('default', undefined, { initialKind: 'api' });
    let resolveStart!: (v: Awaited<ReturnType<MockManageClient['startLogin']>>) => void;
    let callCount = 0;
    client.startLogin = () => {
      callCount++;
      return new Promise((resolve) => {
        resolveStart = resolve;
      });
    };

    await openMenu('新增账号');
    await pickMenuItem('本机');
    const inputs = queryAll('input');
    await setInputValue(inputs[0] as HTMLInputElement, '测试接口');
    await setInputValue(inputs[1] as HTMLInputElement, 'https://api.example.test');
    await setInputValue(inputs[2] as HTMLInputElement, 'sk-demo-1234');

    const submitBtn = findButton('验证并添加');
    await act(async () => {
      submitBtn.click();
      submitBtn.click();
    });
    expect(callCount).toBe(1);
    expect(submitBtn.disabled).toBe(true);

    await act(async () => {
      resolveStart({
        flowId: 'flow-manual',
        kind: 'api',
        family: 'claude',
        route: { place: 'host' },
        mode: 'add',
        targetAccountId: null,
        accountId: 'acc-api-new',
        status: 'done',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    });
    await flush(6);
  });
});

describe('换位置、能力约束与缺省边界', () => {
  it('换位置确认框按 ACCOUNT_KIND_CONTINUITY 显示会话续接提示，并处理换位置遇重复', async () => {
    const client = await mountDialog('default', {
      relocateDuplicateMap: {
        'acc-claude-vm': { existingAccountId: 'default', existingPlace: 'host' },
      },
    });
    // 展开工作副号的线路栏
    const routeBtn = queryAll('button').find((b) => b.textContent?.includes('虚拟机 · 日本东京'))!;
    await act(async () => {
      routeBtn.click();
    });
    await flush(5);
    await openMenu('改连接方式');
    await pickMenuItem('本机');
    expect(ACCOUNT_KIND_CONTINUITY.claude).toBe('native');
    expect(bodyText()).toContain('直接接着聊');
    await clickButton('继续换位置');
    expect(bodyText()).toContain('目标处已有同一个账号');
    await clickButton('改用那一个');
    const snap = client.getSnapshot();
    expect(snap.accounts.find((a) => a.id === 'default')?.isDefault).toBe(true);
  });

  it('supportsRelogin=false 明确显示不可重登原因；canMoveLocalDefault=false 显示不可挪原因', async () => {
    await mountDialog('default', undefined, { initialKind: 'dsh' });
    await openMenu('「demo-dsh@example.test」更多操作');
    expect(bodyText()).toContain('此类账号不支持重新登录');

    await mountDialog('default', undefined, { initialKind: 'claude' });
    const mainRouteBtn = queryAll('button').find((b) => b.textContent?.trim() === '本机')!;
    await act(async () => {
      mainRouteBtn.click();
    });
    await flush(5);
    await openMenu('改连接方式');
    expect(bodyText()).toContain('本机默认账号暂不支持迁移到虚拟机');
  });

  it('能力为空或只有一处位置时仍能正常渲染并显示原因', async () => {
    await mountDialog('default', { emptyCapabilities: true });
    await openMenu('新增账号');
    expect(bodyText()).toContain('暂无可用的运行位置');

    await mountDialog('default', {
      capabilitiesOverride: {
        claude: {
          places: ['host'],
          vmUnavailableReason: '当前系统未启用虚拟化，暂不支持虚拟机位置',
        },
      },
    });
    expect(bodyText()).toContain('当前系统未启用虚拟化');
  });
});

describe('全部 8 种账号类型都能在假数据下走完添加流程', () => {
  for (const kind of ACCOUNT_KINDS) {
    it(`${kindTitle(kind)}（${kind}）完整添加流程`, async () => {
      const client = await mountDialog('default', undefined, { initialKind: kind });
      const before = client.getSnapshot().accounts.filter((a) => a.kind === kind).length;
      const cap = DEFAULT_CAPABILITIES[kind];

      await openMenu('新增账号');
      await pickMenuItem('本机');

      const firstMethod = cap.loginMethods[0]!;
      const submitLabel = firstMethod.needsApiKey ? '验证并添加' : '开始登录';
      // 如果进入了 DraftLoginDialog（多方式或含字段），自动填表并提交
      if (queryAll('button').some((b) => b.textContent?.trim() === submitLabel)) {
        const textInputs = queryAll('input');
        let textIdx = 0;
        for (const f of firstMethod.fields) {
          if (f.type === 'select') continue; // select 已默认选第一项
          const inp = textInputs[textIdx++] as HTMLInputElement | undefined;
          if (!inp) continue;
          const val = f.type === 'url'
            ? 'https://api.example.test'
            : f.type === 'secret'
              ? 'demo-secret-key-9999'
              : '演示新账号';
          await setInputValue(inp, val);
        }
        await clickButton(submitLabel);
      }

      // 如果进入了 waiting（浏览器授权类），模拟浏览器端授权完成
      if (queryAll('button').some((b) => b.textContent?.trim() === '测试模拟授权完成')) {
        await clickButton('测试模拟授权完成');
      }

      expect(bodyText()).toContain('已添加到账号列表');
      const after = client.getSnapshot().accounts.filter((a) => a.kind === kind).length;
      expect(after).toBe(before + 1);
    });
  }
});
