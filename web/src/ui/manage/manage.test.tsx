// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACCOUNT_KIND_CONTINUITY,
  ACCOUNT_KINDS,
  MAIN_ENGINE_IDS, supportsVm, VM_CLI_REQUIRED_MESSAGE,
  type AccountKind,
  type AccountRow,
  type LoginFlowView,
  type ManagedAccountView,
  type StartLoginInput,
} from '@cosyee/shared';
import type { ManageClient } from './client';
import {
  createMockManageClient,
  DEFAULT_CAPABILITIES,
  type MockManageClient,
  type MockManageOptions,
  type MockScene,
} from '../../dev/manage/mock';
import { sanitizeErrorText } from './useLoginFlow';
import { kindTitle } from './logic';
import { ManageDialog } from './ManageDialog';
import { TopologyModel } from '../evolve/topology/topology';
import { createManageClient } from '../../core/manageClient';
import * as browserApi from '../../core/api';
import { HubShell } from '../hub/HubShell';
import { MANAGE_OPEN_EVENT, openManage } from './open';
import { openNetworkPanel } from '../network/open';
import { BROWSER_OPEN_EVENT } from '../browser/links';
import type { ManageTab } from './types';
import * as vmApi from './vmApi';
import * as vmServiceApi from './vmServices';

beforeEach(() => {
  const vmClient = createMockManageClient('default');
  vi.spyOn(vmServiceApi, 'vmServices').mockReturnValue(vmClient);
  vi.spyOn(vmApi, 'listVms').mockResolvedValue([{
    id: 'a', name: '测试机 A', distro: 'test-a', accounts: [], uses: [], directories: [], manuallyStopped: false,
    status: { kind: 'wsl2', state: 'running' },
  }]);
  vi.spyOn(vmApi, 'vmTopology').mockImplementation(async () => ({
    ...await createMockManageClient('default').getEnvironment(), machine: 'test', version: 1,
    namespaces: [], members: [], importable: { nodes: 0, subscriptions: 0 },
  }));
});

function withMachine<T extends { route: ManagedAccountView['route'] }>(item: T): T {
  return item.route?.place === 'vm' ? { ...item, route: { vmId: 'a', ...item.route } } : item;
}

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
  vi.restoreAllMocks();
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

const expandAccount = async (id = 'default') => {
  const head = document.querySelector<HTMLElement>(`[data-row="${id}"] .cz-am-row__head`)!;
  if (head.getAttribute('aria-expanded') === 'false') await act(async () => head.click());
};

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
  const { listAccounts, getLogin } = client;
  client.listAccounts = async kind => (await listAccounts(kind)).map(withMachine);
  client.getLogin = async id => { const f = await getLogin(id); return f && withMachine(f); };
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

describe('虚拟机命令行', () => {
  it.each(['light', 'dark'])('%s 主题按登记表显示，只有已开放类型可安装和取消', async theme => {
    const previous = document.documentElement.dataset.theme;
    document.documentElement.dataset.theme = theme;
    try {
      await mountDialog('default', undefined, { initialTab: 'vm' });
      const rows = queryAll('.cz-mg-page .cz-am-install');
      expect(rows).toHaveLength(MAIN_ENGINE_IDS.length);
      MAIN_ENGINE_IDS.forEach((type, i) => {
        expect(!!rows[i].querySelector('button')).toBe(supportsVm(type));
        expect(rows[i].textContent).toContain(supportsVm(type) ? '未安装' : '仅可在本机使用');
      });
      await clickButton('安装');
      expect(bodyText()).toContain('安装中');
      await clickButton('取消');
      expect(bodyText()).not.toContain('安装中');
    } finally {
      if (previous === undefined) delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = previous;
    }
  });
  it('登录缺少虚拟机命令行时跳转虚拟机页', async () => {
    const client = await mountDialog('waiting');
    await act(async () => { client.simulateAuthorize(client.initialFlowId!, { fail: VM_CLI_REQUIRED_MESSAGE }); });
    await flush(8);
    await clickButton('查看虚拟机');
    expect(bodyText()).toContain('虚拟机命令行');
    expect(queryAll('.cz-mg-page .cz-am-install')).toHaveLength(MAIN_ENGINE_IDS.length);
  });
});

describe('统一管理入口', () => {
  it('设置只有显式点击打开调试模式才切换，普通关闭不切换', async () => {
    const enter = vi.fn();
    const close = vi.fn();
    const client = createMockManageClient();
    await renderNode(<ManageDialog key="first" client={client} onClose={close} onEnterDebug={enter} />);
    await clickButton('关闭');
    expect(enter).not.toHaveBeenCalled();
    await renderNode(<ManageDialog key="second" client={client} onClose={close} onEnterDebug={enter} />);
    await clickButton('打开调试模式');
    expect(enter).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('管家入口可选，打开账号页，关闭后回到设置按钮', async () => {
    const label = '管理账号、代理节点和虚拟机';
    await renderNode(<HubShell showModeSwitch={false} />);
    expect(document.querySelector(`[aria-label="${label}"]`)).toBeNull();
    const shell = <HubShell showModeSwitch={false} onOpenSettings={() => openManage()} />;
    await renderNode(shell);
    const trigger = findButton(label);
    trigger.focus();
    const opened = vi.fn();
    window.addEventListener(MANAGE_OPEN_EVENT, opened, { once: true });
    await clickButton(label);
    const target = opened.mock.calls[0][0].detail;
    expect(target).toEqual({ initialTab: 'accounts' });
    const close = vi.fn();
    await renderNode(<>{shell}<ManageDialog {...target} client={createMockManageClient()} onClose={close} /></>);
    expect(document.getElementById('cz-mg-accounts')).not.toBeNull();
    await clickButton('关闭');
    expect(close).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(trigger);
  });

  it('没有指定账号的选择网络入口打开代理节点页', () => {
    const opened = vi.fn();
    window.addEventListener(MANAGE_OPEN_EVENT, opened, { once: true });
    openNetworkPanel();
    expect(opened.mock.calls[0][0].detail).toEqual({ initialTab: 'nodes' });
  });
});

describe('全部 10 种登录流程状态', () => {
  it('need-vm：展示管理员确认说明，点安装后进入 installing', async () => {
    const view = await vmApi.vmTopology('a');
    vi.mocked(vmApi.vmTopology).mockResolvedValue({ ...view, vm: { kind: 'wsl2', state: 'missing', needs: 'wsl' } });
    const client = await mountDialog('need-vm');
    expect(bodyText()).toContain('为所选虚拟机安装运行环境');
    expect(bodyText()).toContain('管理员确认');
    await clickButton('安装并继续登录');
    expect(client.getSnapshot().flows[0]?.status).toBe('installing');
    expect(bodyText()).toContain('正在安装虚拟机');
  });

  it('installing：展示安装进度，可放后台关闭窗口', async () => {
    const client = await mountDialog('installing');
    expect(bodyText()).toContain('正在安装虚拟机环境');
    expect(document.querySelector('[aria-label="安装进度"]')?.getAttribute('aria-valuenow')).toBe('48');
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
    await pickMenuItem('测试机 A');
    await pickMenuItem('日本东京');
    expect(client.getSnapshot().flows[0]?.status).toBe('waiting');
    expect(client.getSnapshot().flows[0]?.route).toEqual({ place: 'vm', vmId: 'a', via: 'node', nodeId: 'node-jp' });
  });

  it('node-down：明确点「改用直连」才会切换直连', async () => {
    const client = await mountDialog('node-down');
    await openMenu('换节点');
    await pickMenuItem('测试机 A');
    await pickMenuItem('直连');
    expect(client.getSnapshot().flows[0]?.status).toBe('waiting');
    expect(client.getSnapshot().flows[0]?.route).toEqual({ place: 'vm', vmId: 'a', via: 'direct' });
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
  it('重连补拉一次，卸载解绑，重新打开管理仍能找回登录', async () => {
    const client = createMockManageClient('waiting');
    const list = vi.spyOn(client, 'listLogins');
    let reconnect!: () => void;
    const off = vi.fn();
    const connected = { ...client, onReconnect(fn: () => void) { reconnect = fn; return off; } };
    const dialog = <ManageDialog client={connected} onClose={() => {}} />;
    await renderNode(dialog);
    list.mockClear();
    await act(async () => reconnect());
    expect(list).toHaveBeenCalledOnce();
    await renderNode(<div />);
    expect(off).toHaveBeenCalledOnce();
    await renderNode(dialog);
    expect(document.querySelector('.cz-am-nav')?.textContent).toContain('登录中');
    await clickButton('继续登录');
    expect(bodyText()).toContain('请在浏览器中确认授权');
  });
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
        accountId: 'acc-claude-relogin',
      });
      startedId = started.flowId;
    });
    await flush(6);
    // 点纯登录失效账号行的「重新登录」-> startLogin 抛 LoginInProgressError -> 自动接回 startedId
    await clickButton('重新登录');
    expect(client.getSnapshot().flows.filter((f) => f.targetAccountId === 'acc-claude-relogin').length).toBe(1);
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
    const inputs = queryAll('.cz-mg-login input');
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
        flowId: 'flow-manual', stopping: false, authClass: 'api',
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
    // 先把工作副号设为默认，确保目标账号 default 最初不是默认
    await client.setActive('claude', 'acc-claude-vm');
    await flush(6);
    expect(client.getSnapshot().accounts.find((a) => a.id === 'default')?.isDefault).toBe(false);

    // 展开工作副号的线路栏
    await expandAccount('acc-claude-vm');
    const routeBtn = queryAll('button').find((b) => b.textContent?.includes('测试机 A · 日本东京'))!;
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
    const source = snap.accounts.find((a) => a.id === 'acc-claude-vm');
    const target = snap.accounts.find((a) => a.id === 'default');
    expect(source?.movedTo).toBe('default');
    expect(target?.isDefault).toBe(true);
    expect(target?.label).toBe('工作副号');
    expect(target?.displayGroup).toBe('工作组');
    // 原账号已归到目标账号，列表中不再显示原账号行
    expect(document.querySelector('[data-row="acc-claude-vm"]')).toBeNull();
  });

  it('supportsRelogin=false 明确显示不可重登原因；旧默认标记不再限制选机', async () => {
    await mountDialog('default', {
      capabilitiesOverride: {
        dsh: { supportsRelogin: false },
        claude: { canMoveLocalDefault: false },
      },
    }, { initialKind: 'dsh' });
    await openMenu('「demo-dsh@example.test」更多操作');
    expect(bodyText()).toContain('此类账号不支持重新登录');

    await mountDialog('default', {
      capabilitiesOverride: {
        claude: { canMoveLocalDefault: false },
      },
    }, { initialKind: 'claude' });
    await expandAccount();
    const mainRouteBtn = queryAll('button').find((b) => b.textContent?.trim() === '本机直连')!;
    await act(async () => {
      mainRouteBtn.click();
    });
    await flush(5);
    await openMenu('改连接方式');
    expect(bodyText()).toContain('测试机 A');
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
        const textInputs = queryAll('.cz-mg-login input');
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('返工 1：并发竞态、节点优先与额度色阶', () => {
  it('1. 取消独立于其他操作：提交授权码未返回时点取消立刻发出，晚到结果不再改界面或弹窗', async () => {
    const client = createMockManageClient('waiting-code');
    const pendingSubmit = deferred<Awaited<ReturnType<MockManageClient['submitLoginCode']>>>();
    let cancelCalls = 0;
    const origCancel = client.cancelLogin.bind(client);
    client.submitLoginCode = () => pendingSubmit.promise;
    client.cancelLogin = async (id) => {
      cancelCalls += 1;
      return origCancel(id);
    };

    const key = ++mountSeq;
    await renderNode(
      <ManageDialog key={key} client={client} onClose={() => {}} initialFlowId={client.initialFlowId} />,
    );

    const codeInput = document.querySelector<HTMLInputElement>('input[placeholder*="授权码"]')!;
    await setInputValue(codeInput, 'AUTH-SLOW-1');
    await clickButton('提交');

    // 提交仍在进行中，此时点取消不应被静音忽略
    const cancelBtn = findButton('取消登录');
    expect(cancelBtn.disabled).toBe(false);
    await act(async () => {
      cancelBtn.click();
      cancelBtn.click(); // 防重复
    });
    await flush(6);
    expect(cancelCalls).toBe(1);
    expect(bodyText()).not.toContain('DEMO-4829');

    // 先前的 submitLoginCode 晚到返回 done，不得再改界面或重新弹出登录窗口
    await act(async () => {
      pendingSubmit.resolve({
        flowId: client.initialFlowId!, stopping: false, authClass: 'oauth',
        kind: 'codex',
        family: 'codex',
        route: { place: 'host' },
        mode: 'add',
        targetAccountId: null,
        accountId: 'acc-late',
        status: 'done',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    });
    await flush(6);
    expect(bodyText()).not.toContain('已添加到账号列表');
  });

  it('2. 请求编号防乱序：旧的 getLogin 与 listLogins 晚到不得覆盖新状态', async () => {
    const client = createMockManageClient('failed');
    const flowId = client.initialFlowId!;
    const origGet = client.getLogin.bind(client);
    const origList = client.listLogins.bind(client);

    const slowOldGet = deferred<Awaited<ReturnType<MockManageClient['getLogin']>>>();
    const slowOldList = deferred<Awaited<ReturnType<MockManageClient['listLogins']>>>();
    let interceptNextGet = false;
    let interceptNextList = false;

    client.getLogin = (id) => {
      if (interceptNextGet) {
        interceptNextGet = false;
        return slowOldGet.promise;
      }
      return origGet(id);
    };
    client.listLogins = () => {
      if (interceptNextList) {
        interceptNextList = false;
        return slowOldList.promise;
      }
      return origList();
    };

    const key = ++mountSeq;
    await renderNode(
      <ManageDialog key={key} client={client} onClose={() => {}} initialFlowId={flowId} />,
    );
    expect(bodyText()).toContain('授权页返回超时');

    // 触发一次较早发出的 getLogin + listLogins（经事件）并挂起
    interceptNextGet = true;
    interceptNextList = true;
    await act(async () => {
      client.pushFlowUpdate(flowId, { status: 'failed', error: '授权页返回超时' });
    });
    await flush(4);

    // 随后用户点「重试」，立刻返回新状态 waiting
    await clickButton('重试');
    expect(bodyText()).toContain('已重新发起登录');

    // 此时较早发出的 getLogin 晚到返回旧状态 node-down，以及较早发出的 listLogins 返回空列表
    await act(async () => {
      slowOldGet.resolve({
        flowId, stopping: false, authClass: 'oauth',
        kind: 'claude',
        family: 'claude',
        route: { place: 'vm', via: 'node', nodeId: 'node-sg' },
        mode: 'add',
        targetAccountId: null,
        accountId: null,
        status: 'node-down',
        error: '旧的节点不通回复',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      slowOldList.resolve([]);
    });
    await flush(6);

    // 新状态 waiting 必须保留，不得被旧的 node-down 盖掉
    expect(bodyText()).toContain('已重新发起登录');
    expect(bodyText()).not.toContain('旧的节点不通回复');

    // 关窗回到账号页：旧的空 listLogins 晚到不得清掉正在进行的后台登录条（建议 1：仅靠去掉列表序号判断即可测出）
    await clickButton('在后台继续');
    expect(bodyText()).toContain('未完成的登录');
    expect(bodyText()).toContain('继续登录');
  });

  it('3. 关窗后不再弹出：startLogin 未返回时用户关窗，返回后流程留后台、不自动弹窗', async () => {
    const client = createMockManageClient('default');
    const pendingStart = deferred<Awaited<ReturnType<MockManageClient['startLogin']>>>();
    const origStart = client.startLogin.bind(client);
    let realFlowPromise: ReturnType<MockManageClient['startLogin']> | null = null;
    client.startLogin = (input) => {
      realFlowPromise = origStart(input);
      return pendingStart.promise;
    };

    const key = ++mountSeq;
    await renderNode(
      <ManageDialog key={key} client={client} onClose={() => {}} initialKind="api" />,
    );

    await openMenu('新增账号');
    await pickMenuItem('本机');
    const inputs = queryAll('.cz-mg-login input');
    await setInputValue(inputs[0] as HTMLInputElement, '延迟接口');
    await setInputValue(inputs[1] as HTMLInputElement, 'https://api.example.test');
    await setInputValue(inputs[2] as HTMLInputElement, 'sk-demo-slow');

    // 发起 startLogin（尚未返回）
    await clickButton('验证并添加');
    // 在请求未返回前用户关闭窗口
    await clickButton('先关窗口');

    // 随后 startLogin 返回 waiting 流程
    await realFlowPromise;
    await act(async () => {
      const flow = await client.pushFlowUpdate('flow-1', {
        status: 'waiting',
        waiting: { authCode: 'none', url: 'https://auth.example.test/bg', input: 'none', openIn: null, progress: '后台等待授权' },
      });
      pendingStart.resolve(flow ?? {
        flowId: 'flow-bg', stopping: false, authClass: 'api',
        kind: 'api',
        family: 'claude',
        route: { place: 'host' },
        mode: 'add',
        targetAccountId: null,
        accountId: null,
        status: 'waiting',
        waiting: { authCode: 'none', url: 'https://auth.example.test/bg', input: 'none', openIn: null, progress: '后台等待授权' },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    });
    await flush(6);

    // 弹窗不得重新弹出，且后台列表里可以看到「继续登录」
    expect(bodyText()).not.toContain('后台等待授权');
    expect(bodyText()).toContain('继续登录');
  });

  it('4. 切换流程时不短暂显示旧流程的网址和设备码', async () => {
    const client = createMockManageClient('waiting-code');
    const flowAId = client.initialFlowId!;
    // 创建一个处于后台的流程 B
    const flowB = await client.startLogin({
      kind: 'codex',
      method: 'oauth',
      route: { place: 'host' },
    });

    const pendingGetB = deferred<Awaited<ReturnType<MockManageClient['getLogin']>>>();
    const origGet = client.getLogin.bind(client);
    client.getLogin = (id) => (id === flowB.flowId ? pendingGetB.promise : origGet(id));

    const key = ++mountSeq;
    await renderNode(
      <ManageDialog key={key} client={client} onClose={() => {}} initialKind="codex" initialFlowId={flowAId} />,
    );
    // 确认当前正在展示流程 A 的设备码和链接，同时后台横幅里已有流程 B 的「继续登录」
    expect(bodyText()).toContain('DEMO-4829');
    expect(bodyText()).toContain('https://auth.example.test/device');

    // 直接从已打开的 A 切换到 B（此时 getLogin(B) 挂起未返回）
    await clickButton('继续登录');
    // 切换瞬间必须清掉 A 的网址和设备码，显示加载中
    expect(bodyText()).not.toContain('DEMO-4829');
    expect(bodyText()).not.toContain('https://auth.example.test/device');
    expect(bodyText()).toContain('正在读取登录进度');

    // 放行 B 的回复后才展示 B 的内容
    await act(async () => {
      pendingGetB.resolve(flowB);
    });
    await flush(6);
    expect(bodyText()).toContain(`https://auth.example.test/login/${flowB.flowId}`);
  });

  it('默认折叠、展示分组按族解析，搜索与异常筛选可叠加和清除', async () => {
    const client = createMockManageClient('default');
    const groupId = '12345678-1234-1234-1234-123456789abc';
    const accounts = await client.listAccounts();
    client.listAccounts = async () => accounts.map(a => a.id === 'default' ? { ...a, displayGroup: groupId } : a);
    client.groups = vi.fn(async () => [
      { family: 'claude' as const, groupId, name: '生产组' },
      { family: 'codex' as const, groupId, name: '其他族' },
    ]);
    await mountWithClient(client);
    expect(queryAll('.cz-am-detail')).toHaveLength(0);
    expect(bodyText()).not.toContain(groupId);
    expect(bodyText()).toContain('生产组');
    expect(document.querySelector('[aria-label="全部类型"]')).toBeTruthy();
    const groups = document.querySelector('[aria-label="展示分组"]')!;
    await act(async () => { groups.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    const option = queryAll('[role="option"]').find(el => el.textContent === '生产组')!;
    await act(async () => { option.click(); });
    expect(queryAll('[data-row]').map(r => r.dataset.row)).toEqual(['default']);
    await clickButton('清除筛选');
    const field = document.querySelector<HTMLInputElement>('[aria-label="搜索账号"]')!;
    await setInputValue(field, '生产');
    expect(queryAll('[data-row]').map(r => r.dataset.row)).toEqual(['default']);
    await clickButton('异常');
    expect(queryAll('[data-row]')).toHaveLength(0);
    await clickButton('清除筛选');
    expect(queryAll('[data-row]').length).toBeGreaterThan(1);
    expect(client.groups).toHaveBeenCalledTimes(1);
  });

  it('定位无 vmId 的账号不依赖线路图，展开后可复制全名', async () => {
    await mountWithClient(createMockManageClient('default'), { initialAccount: 'acc-claude-vm' });
    const row = document.querySelector('[data-row="acc-claude-vm"]')!;
    expect(row.querySelector('.cz-am-row__head')?.getAttribute('aria-expanded')).toBe('true');
    expect(row.querySelector('.cz-mg-route')).toBeNull();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { writeText } } }));
    await clickButton('复制账号全名');
    expect(writeText).toHaveBeenCalledWith(row.querySelector('.cz-am-name')!.textContent);
    expect(row.textContent).toContain('已复制');
  });

  it('多币种余额不伪装为百分比进度', async () => {
    const client = createMockManageClient('default');
    client.getAccountDisplayMeta = () => ({ row: { family: 'dsh', authMode: 'account' } as AccountRow, title: '余额账户', summary: { kind: 'money', text: '¥0.00 · $15.00', low: false } });
    await mountWithClient(client, { initialKind: 'dsh' });
    expect(document.querySelector('.cz-am-pct.is-money')?.textContent).toBe('¥0.00 · $15.00');
    expect(document.querySelector('.cz-am-bar')).toBeNull();
  });

  it('未选位置只显示一个选择入口和一条提示，仍可打开位置菜单', async () => {
    await mountWithClient(createMockManageClient('default'));
    const row = document.querySelector('[data-row="acc-claude-vm"]')!.closest('.cz-mg-row-wrap')!;
    expect(row.querySelector('.cz-mg-net')).toBeNull();
    expect(row.querySelectorAll('.cz-mg-row-bar button')).toHaveLength(1);
    expect(row.textContent?.match(/请先选择运行位置和出口/g)).toHaveLength(1);
    await openMenu('选择位置和出口');
    expect(queryAll('[role="menuitem"]').map(item => item.textContent)).toContain('本机直连');
  });

  it('5. 节点不通优先于重新登录：同时节点超时且未登录时只给「重试」和「换节点」，纯失效才给「重新登录」', async () => {
    await mountDialog('default');
    const nodeDownRow = document.querySelector<HTMLElement>('[data-row="acc-claude-err"]')!.closest('.cz-mg-row-wrap')!;
    expect(nodeDownRow.textContent?.match(/指定线路不可用/g)).toHaveLength(1);
    expect(nodeDownRow.textContent).toContain('选择位置和出口');
    expect(nodeDownRow.textContent).not.toContain('重新登录');

    const expiredRow = document.querySelector<HTMLElement>('[data-row="acc-claude-relogin"]')!.closest('.cz-mg-row-wrap')!;
    expect(expiredRow.textContent).toContain('需要重新登录');
    expect(expiredRow.textContent).toContain('重新登录');
    expect(expiredRow.textContent).not.toContain('换节点');
  });

  it('6. 额度颜色严格按 shared 规则：已用 75% 黄、90% 红、上游拒绝红，并标明「剩余」', async () => {
    await mountDialog('quota-75');
    await expandAccount();
    const row75 = document.querySelector<HTMLElement>('[data-row="default"]')!;
    expect(row75.textContent).toContain('剩余25%');
    expect(row75.querySelector('.cz-acctq__line.is-warning')).toBeTruthy();

    await mountDialog('quota-90');
    await expandAccount();
    const row90 = document.querySelector<HTMLElement>('[data-row="default"]')!;
    expect(row90.textContent).toContain('剩余10%');
    expect(row90.querySelector('.cz-acctq__line.is-critical')).toBeTruthy();

    await mountDialog('quota-rejected');
    await expandAccount();
    const rowRej = document.querySelector<HTMLElement>('[data-row="default"]')!;
    expect(rowRej.textContent).toContain('剩余80%');
    expect(rowRej.textContent).toContain('上游已拒绝请求');
    expect(rowRej.querySelector('.cz-acctq__line.is-critical')).toBeTruthy();
    await act(async () => rowRej.querySelector<HTMLElement>('.cz-am-row__head')!.click());
    expect(rowRej.querySelector('.cz-am-pct')?.getAttribute('data-tone')).toBe('danger');
    expect(rowRej.querySelector('.cz-am-bar')?.getAttribute('data-tone')).toBe('danger');
  });
});

const mountWithClient = async (
  client: ManageClient,
  opts?: { initialTab?: ManageTab; initialKind?: AccountKind; initialAccount?: string; initialFlowId?: string | null },
) => {
  const key = ++mountSeq;
  await renderNode(
    <ManageDialog
      key={key}
      client={client}
      onClose={() => {}}
      initialTab={opts?.initialTab}
      initialKind={opts?.initialKind}
      initialAccount={opts?.initialAccount}
      initialFlowId={opts?.initialFlowId}
    />,
  );
};

describe('统一管理的旧行为', () => {
  const menu = async (item: string, id = 'default') => {
    const trigger = document.querySelector<HTMLButtonElement>(`[data-row="${id}"] button[title="更多操作"]`)!;
    await openMenu(trigger.getAttribute('aria-label')!);
    await pickMenuItem(item);
    return trigger;
  };
  const input = (name: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!;
  const key = async (el: Element, key: string, isComposing = false) => {
    await act(async () => { el.dispatchEvent(new KeyboardEvent('keydown', { key, isComposing, bubbles: true })); });
  };

  it.each([true, false])('快照预览改名同步标题、备注和再次编辑的行值，有邮箱：%s', async hasEmail => {
    const row = { family: 'codex', unifiedQuota: { family: 'codex', windows: [] }, id: 'one', label: '旧备注', email: hasEmail ? '登录身份' : null, login: { status: 'loggedIn' } };
    const client = createMockManageClient('default', { snapshot: { rows: [row] } as never });
    await client.setLabel('codex', row.id, '新备注');
    expect(client.getAccountDisplayMeta!('codex', row.id)).toMatchObject({
      row: { label: '新备注' }, title: row.email ?? '新备注', note: hasEmail ? '新备注' : undefined,
    });
    expect(row.label).toBe('旧备注');
  });

  it('预览改名后保留账号标题并立即更新备注', async () => {
    await mountDialog();
    const row = () => document.querySelector('[data-row="acc-claude-vm"]')!;
    const title = row().querySelector('.cz-am-name')!.textContent;
    await menu('改名', 'acc-claude-vm');
    await setInputValue(input('修改备注名'), '更新后的备注');
    await key(input('修改备注名'), 'Enter');
    expect(row().querySelector('.cz-am-name')!.textContent === title).toBe(true);
    expect(row().querySelector('.cz-am-sub')?.textContent?.includes('更新后的备注')).toBe(true);
  });

  it('菜单改名全选，组合输入不提交，Esc 只退出编辑并还焦', async () => {
    const client = await mountDialog();
    const save = vi.spyOn(client, 'setLabel');
    const trigger = await menu('改名');
    const field = input('修改备注名');
    await vi.waitFor(() => expect(document.activeElement === field).toBe(true));
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, field.value.length]);
    await key(field, 'Enter', true);
    expect(save).not.toHaveBeenCalled();
    await key(field, 'Escape');
    expect(input('修改备注名')).toBeNull();
    expect(document.activeElement === trigger).toBe(true);
    expect(bodyText()).toContain('新增账号');
  });

  it('保存中再改保留新输入，失败可修正并重试，旧保存不关闭重开的编辑器', async () => {
    const client = await mountDialog();
    const first = deferred<void>();
    const last = deferred<void>();
    const save = vi.spyOn(client, 'setLabel').mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error()).mockReturnValueOnce(last.promise);
    await menu('改名');
    const field = input('修改备注名');
    await setInputValue(field, ' 第一版 ');
    await key(field, 'Enter');
    expect(save).toHaveBeenCalledWith('claude', 'default', '第一版');
    await setInputValue(field, '第二版');
    await act(async () => first.resolve());
    expect(input('修改备注名').value).toBe('第二版');
    await clickButton('保存备注名');
    expect(bodyText()).toContain('备注名保存失败');
    expect(input('修改备注名').value).toBe('第二版');
    await setInputValue(field, '第三版');
    await key(field, 'Enter');
    await clickButton('取消修改');
    await menu('改名');
    await setInputValue(input('修改备注名'), '重开');
    await act(async () => last.resolve());
    expect(input('修改备注名').value).toBe('重开');
    expect(save).toHaveBeenCalledTimes(3);
  });

  it.each([['1', 1], ['13', 13], ['64', 64], ['', null]])('并发只写一次：%s；拒绝负数、零、小数、指数及越界值', async (text, value) => {
    const client = createMockManageClient();
    const list = client.listAccounts;
    client.listAccounts = async kind => (await list(kind)).map(a => ({ ...a, maxRuns: 4 }));
    await mountWithClient(client);
    const save = vi.spyOn(client, 'setMaxRuns');
    await menu('账号设置');
    for (const invalid of ['0', '-1', '1.5', '1e1', '65']) {
      await setInputValue(input('并发上限'), invalid);
      expect(findButton('保存修改').disabled).toBe(true);
    }
    await setInputValue(input('并发上限'), text);
    await clickButton('保存修改');
    expect(save.mock.calls).toEqual([['claude', 'default', value]]);
  });

  const removable = () => {
    const client = createMockManageClient();
    const source = client.getSnapshot().accounts.find(a => a.id === 'acc-claude-vm')!;
    const id = source.id;
    let row = { family: 'claude', id, isDefault: false, login: { status: 'loggedIn' }, running: 0 } as AccountRow;
    const meta = client.getAccountDisplayMeta!;
    client.getAccountDisplayMeta = (kind, target) => target === id ? { ...meta(kind, target), row } : meta(kind, target);
    let update!: () => void;
    client.subscribeState = listener => { update = () => listener(); return () => {}; };
    const patch = async (change: Partial<AccountRow>) => {
      row = { ...row, ...change } as AccountRow;
      await act(async () => update());
    };
    return { client, id, patch, update: () => update() };
  };

  it('没有账号时留白，只显示操作区，不显示空态或异常点', async () => {
    await mountWithClient(createMockManageClient('empty'), { initialKind: 'agy' });
    const panel = document.querySelector('#cz-mg-accounts')!;
    expect(panel.textContent).toContain('新增账号');
    expect(panel.children).toHaveLength(1);
    expect(tab('Antigravity').querySelector('.cz-am-nav__count')?.textContent).toBe('0');
    expect(tab('Antigravity').querySelector('.cz-am-nav__dot')).toBeNull();
  });

  it('确认移除最后账号立即撤行，旧列表回包不会复活账号或异常点', async () => {
    const { client, id, update } = removable();
    const account = { ...client.getSnapshot().accounts.find(a => a.id === id)!, isDefault: true };
    const slot = { ...account, id: 'default', label: 'default', loggedIn: false, reloginProblem: '本机默认账号请在命令行重新登录' };
    const older = deferred<ManagedAccountView[]>();
    vi.spyOn(client, 'listAccounts').mockResolvedValueOnce([account, slot]).mockReturnValueOnce(older.promise).mockResolvedValue([slot]);
    await mountWithClient(client);
    const nav = () => document.querySelector('.cz-am-nav__item.is-on')!;
    expect(nav().querySelector('.cz-am-nav__count')?.textContent).toBe('1');
    // 没有 vmId 的工作副号需要选择位置。
    expect(nav().querySelector('.cz-am-nav__dot')).toBeTruthy();
    await menu('移除', id);
    await act(async () => update());
    await clickButton('移除账号');
    expect(document.querySelector('[data-row]')).toBeNull();
    await act(async () => older.resolve([account, slot]));
    expect(document.querySelector('[data-row]')).toBeNull();
    await act(async () => update());
    expect(document.querySelector('[data-row], .cz-mg-notice, .cz-am-nav__dot')).toBeNull();
    expect(nav().querySelector('.cz-am-nav__count')?.textContent).toBe('0');
    expect(bodyText()).not.toMatch(/已移除账号|还没有|本机默认账号/);
  });

  it('移除失败保留行和原因，重试成功清掉旧提示，失效手动账号和已登录本机账号仍显示', async () => {
    const { client, id } = removable();
    vi.spyOn(client, 'removeAccount').mockRejectedValueOnce(new Error('有任务正在执行'));
    await mountWithClient(client);
    await menu('移除', id);
    await clickButton('移除账号');
    expect(bodyText()).toContain('有任务正在执行');
    await menu('移除', id);
    await clickButton('移除账号');
    expect(document.querySelector(`[data-row="${id}"], .cz-mg-notice`)).toBeNull();
    expect(document.querySelector('[data-row="default"]')).not.toBeNull();
    expect(document.querySelector('[data-row="acc-claude-relogin"]')?.textContent).toContain('需要重新登录');
  });

  it('最后账号有任务和旧委派引用时仍可在明确确认后强删', async () => {
    const { client, id } = removable();
    const account = client.getSnapshot().accounts.find(a => a.id === id)!;
    vi.spyOn(client, 'listAccounts').mockResolvedValueOnce([account]).mockResolvedValue([]);
    vi.spyOn(client, 'previewRemove').mockResolvedValue({ canRemove: false, reasons: ['正在使用'], usage: {
      running: 2, boundSessions: 1, isDefault: true, nextDefault: null, delegateDefault: ['kirocli'],
    } });
    const remove = vi.spyOn(client, 'removeAccount').mockResolvedValue();
    await mountWithClient(client);
    await menu('强制删除', id);
    expect(remove).not.toHaveBeenCalled();
    expect(bodyText()).toContain('2 个会话');
    expect(bodyText()).toContain('Kiro CLI');
    await clickButton('确认强制删除');
    expect(remove.mock.calls).toEqual([['claude', id, true]]);
    expect(document.querySelector('[data-row]')).toBeNull();
  });

  it.each([0, 1])('移除展示绑定和委派组，不承诺自动回落，执行数 %i 决定是否允许确认', async running => {
    const { client, id } = removable();
    await mountWithClient(client);
    vi.spyOn(client, 'previewRemove').mockResolvedValue({ canRemove: !running, reasons: [], usage: {
      running, boundSessions: 7, isDefault: true, nextDefault: 'default', delegateDefault: ['kirocli'],
    } });
    const remove = vi.spyOn(client, 'removeAccount').mockResolvedValue();
    await menu('移除', id);
    const dialog = document.querySelector('[role="alertdialog"]')!;
    expect(dialog.textContent).toContain('7');
    expect(dialog.textContent).toContain('Kiro CLI');
    expect(dialog.textContent).toContain('需要重新选择账号');
    expect(findButton('移除账号').disabled).toBe(!!running);
    expect(remove).not.toHaveBeenCalled();
    await clickButton('移除账号');
    expect(remove.mock.calls).toEqual(running ? [] : [['claude', id]]);
  });

  const tab = (name: string) => queryAll('[aria-label="账号类型"] [role="tab"]').find(el => el.textContent?.startsWith(name)) as HTMLButtonElement;
  const rowMenu = async (id: string) => openMenu(document.querySelector(`[data-row="${id}"] button[title="更多操作"]`)!.getAttribute('aria-label')!);
  const item = (label: string) => queryAll('[role="menuitem"]').find(el => el.textContent?.startsWith(label));

  it('停止登录可关窗，账号仍占用且不能接回、重登或续期', async () => {
    const client = await mountDialog('login-stopping');
    const dialog = document.querySelector('.cz-mg-login')!;
    expect(dialog.textContent).toContain('正在停止登录…');
    expect(dialog.querySelector('[role="progressbar"]')?.hasAttribute('aria-valuenow')).toBe(false);
    await act(async () => (Array.from(dialog.querySelectorAll('button')).find(b => b.textContent === '关闭')!).click());
    await flush(4);
    expect(document.querySelector('.cz-mg-login')).toBeNull();
    expect(tab('Claude').textContent).toContain('登录中');
    expect(document.querySelector('.cz-mg-pending')?.textContent).toContain('正在停止登录');
    expect(document.querySelector('.cz-mg-pending button')).toBeNull();
    await rowMenu('acc-claude-vm');
    expect(item('重新登录')?.getAttribute('aria-disabled')).toBe('true');
    expect(item('续期')).toBeUndefined();
    expect((await client.listLogins())[0]?.stopping).toBe(true);
  });

  it.each(['waiting-code', 'duplicate', 'installing'] as const)('停止登录事件立即遮掉 %s 的旧内容，不等待回读', async scene => {
    const client = await mountDialog(scene);
    vi.spyOn(client, 'getLogin').mockImplementation(() => new Promise(() => {}));
    vi.spyOn(client, 'listLogins').mockImplementation(() => new Promise(() => {}));
    await act(async () => { client.pushFlowUpdate(client.initialFlowId!, { stopping: true }); });
    const dialog = document.querySelector('.cz-mg-login')!;
    expect(dialog.textContent).toContain('正在停止登录…');
    expect(dialog.textContent).not.toMatch(/请按下方|随时|取消登录|放弃|改用|设备码|安装虚拟机/);
    expect(dialog.querySelector('input, textarea, a, code')).toBeNull();
  });

  it.each(['列表', '详情'])('waiting 暂无提示不是停止登录，重连从%s回读停止标记，结束后显示失败', async source => {
    const client = createMockManageClient('waiting');
    const id = client.initialFlowId!;
    client.pushFlowUpdate(id, { waiting: undefined });
    let reconnect!: () => void;
    const connected = { ...client, subscribeLoginEvents: () => () => {}, onReconnect(fn: () => void) { reconnect = fn; return () => {}; } };
    await renderNode(<ManageDialog client={connected} initialFlowId={id} onClose={() => {}} />);
    expect(bodyText()).toContain('请按下方提示完成登录');
    expect(findButton('取消登录').disabled).toBe(false);
    client.pushFlowUpdate(id, { stopping: true });
    if (source === '列表') vi.spyOn(connected, 'getLogin').mockImplementationOnce(() => new Promise(() => {}));
    else vi.spyOn(connected, 'listLogins').mockImplementationOnce(() => new Promise(() => {}));
    await act(async () => reconnect());
    expect(bodyText()).toContain('正在停止登录…');
    client.pushFlowUpdate(id, { stopping: false, status: 'failed', error: '登录已超时' });
    await act(async () => reconnect());
    expect(bodyText()).toContain('登录已超时');
    expect(bodyText()).not.toContain('正在停止登录');
  });

  it('账号类型单一 Tab 停靠点，方向键循环、首尾跳转并同步焦点与面板', async () => {
    await mountDialog();
    const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('.cz-am-nav [role="tab"]'));
    const stop = () => tabs.filter(t => t.tabIndex === 0).map(t => tabs.indexOf(t));
    expect(stop()).toEqual([0]);
    tabs[0]!.focus();
    for (const [arrow, index] of [['ArrowUp', 7], ['ArrowRight', 0], ['ArrowDown', 1], ['End', 7], ['Home', 0], ['ArrowLeft', 7]] as const) {
      await key(document.activeElement!, arrow);
      expect(stop()).toEqual([index]);
      expect(document.activeElement === tabs[index]).toBe(true);
      expect(tabs[index]!.getAttribute('aria-selected')).toBe('true');
      expect(document.querySelector('#cz-mg-accounts')?.getAttribute('aria-label')).toBe(tabs[index]!.querySelector('.cz-am-nav__name')?.textContent);
    }
  });

  it('行菜单打开时方向键不能切换账号类型', async () => {
    await mountDialog();
    await rowMenu('default');
    await key(tab('Claude'), 'End');
    expect(tab('Claude').getAttribute('aria-selected')).toBe('true');
  });

  it('管理弹窗 Tab 和 Shift+Tab 仅在可停靠的控件之间循环', async () => {
    await mountDialog();
    const panel = document.querySelector('.cz-mg')!;
    const stops = Array.from(panel.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, [tabindex]'))
      .filter(el => el.tabIndex >= 0 && !el.matches(':disabled'));
    const rects = vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
    try {
      const first = stops[0]!;
      const last = stops.at(-1)!;
      last.focus();
      await key(last, 'Tab');
      // 顶部 Radix 分段控件会把入口焦点交给当前选项。
      expect(first.contains(document.activeElement)).toBe(true);
      await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true })); });
      expect(document.activeElement === last).toBe(true);
    } finally { rects.mockRestore(); }
  });

  it.each([{}, { running: 0, boundSessions: 0, isDefault: true, nextDefault: ' ', delegateDefault: [] },
    { running: 0, boundSessions: 0, isDefault: false, delegateDefault: ['unknown'] }])('占用字段不完整时结束检查，说明原因且禁止确认 %j', async usage => {
    const { client, id } = removable();
    vi.spyOn(client, 'previewRemove').mockResolvedValue({ canRemove: true, reasons: [], usage: usage as never });
    const remove = vi.spyOn(client, 'removeAccount');
    await mountWithClient(client);
    await menu('移除', id);
    expect(bodyText()).toContain('无法确认账号占用');
    expect(bodyText()).not.toContain('正在检查占用');
    expect(findButton('移除账号').disabled).toBe(true);
    await clickButton('移除账号');
    expect(remove).not.toHaveBeenCalled();
  });

  it('旧默认标记不限制移除，登录状态未知和读取登录列表期间不能普通移除', async () => {
    const { client, id, patch } = removable();
    const ready = deferred<Awaited<ReturnType<ManageClient['listLogins']>>>();
    client.listLogins = () => ready.promise;
    await mountWithClient(client);
    await rowMenu(id);
    expect(item('移除')?.getAttribute('aria-disabled')).toBe('true');
    await key(item('移除')!, 'Escape');
    await act(async () => ready.resolve([]));
    await patch({ isDefault: true });
    await rowMenu(id);
    expect(item('改名')).toBeUndefined();
    expect(item('移除')?.getAttribute('aria-disabled')).not.toBe('true');
    await key(item('移除')!, 'Escape');
    await patch({ isDefault: false, login: { status: 'unknown' } as AccountRow['login'] });
    await rowMenu(id);
    expect(item('移除')?.getAttribute('aria-disabled')).toBe('true');
  });

  it.each([{ running: 1 }, { active: true }, { isDefault: true }, { delegateDefault: true }])('无关行更新与整份重拉保留确认，本行变化 %j 阻止移除', async change => {
    const { client, id, patch } = removable();
    const check = vi.spyOn(client, 'previewRemove');
    const remove = vi.spyOn(client, 'removeAccount');
    await mountWithClient(client);
    await menu('移除', id);
    const accounts = await client.listAccounts();
    client.listAccounts = async () => accounts.map(a => a.id === id ? { ...a } : { ...a, label: '其他行更新' });
    await patch({ label: '备注变化' });
    expect(bodyText()).not.toContain('账号状态已变化');
    expect(findButton('移除账号').disabled).toBe(false);
    expect(check).toHaveBeenCalledTimes(1);
    await patch(change);
    expect(findButton('移除账号').disabled).toBe(true);
    await clickButton('移除账号');
    expect(remove).not.toHaveBeenCalled();
  });

  it('缓存运行可复核，当前空闲仍需确认；新运行状态使旧确认失效', async () => {
    const { client, id, patch } = removable();
    const check = vi.spyOn(client, 'previewRemove');
    const remove = vi.spyOn(client, 'removeAccount');
    await mountWithClient(client);
    await patch({ running: 1 });
    await menu('重新检查占用', id);
    expect(check).toHaveBeenCalledWith('claude', id);
    expect(findButton('移除账号').disabled).toBe(false);
    await patch({ running: 2 });
    expect(findButton('移除账号').disabled).toBe(true);
    expect(bodyText()).toContain('账号状态已变化');
    expect(remove).not.toHaveBeenCalled();
  });

  it('复核失败、取消重开后的迟到空闲和新增登录都不能放行', async () => {
    const { client, id } = removable();
    const valid = await client.previewRemove('claude', id);
    const late = deferred<typeof valid>();
    const last = deferred<typeof valid>();
    vi.spyOn(client, 'previewRemove').mockRejectedValueOnce(new Error('无法确认占用'))
      .mockReturnValueOnce(late.promise).mockReturnValueOnce(last.promise);
    let reconnect!: () => void;
    client.onReconnect = listener => { reconnect = listener; return () => {}; };
    const remove = vi.spyOn(client, 'removeAccount');
    await mountWithClient(client);
    await menu('移除', id);
    expect(findButton('移除账号').disabled).toBe(true);
    await clickButton('取消');
    await menu('移除', id);
    await clickButton('取消');
    await menu('移除', id);
    await act(async () => late.resolve(valid));
    expect(findButton('移除账号').disabled).toBe(true);
    client.listLogins = async () => [{ flowId: 'other', family: 'claude', kind: 'claude', targetAccountId: id,
      status: 'waiting', stopping: false, mine: false, route: { place: 'host' }, accountId: null, mode: 'relogin', hasWaitingPrompt: false } as never];
    await act(async () => reconnect());
    await act(async () => last.resolve(valid));
    expect(bodyText()).toContain('正在登录或换位置');
    expect(findButton('移除账号').disabled).toBe(true);
    expect(remove).not.toHaveBeenCalled();
  });

  it('预检时锁住分类，目标移走解除锁定，迟到占用不能重开确认', async () => {
    const { client, id, update } = removable();
    const late = deferred<Awaited<ReturnType<ManageClient['previewRemove']>>>();
    const old = await client.previewRemove('claude', id);
    client.previewRemove = () => late.promise;
    await mountWithClient(client);
    await menu('移除', id);
    expect(tab('Codex').disabled).toBe(true);
    await key(tab('Claude'), 'End');
    expect(tab('Claude').getAttribute('aria-selected')).toBe('true');
    const accounts = await client.listAccounts();
    client.listAccounts = async () => accounts.filter(a => a.id !== id);
    await act(async () => update());
    expect(tab('Codex').disabled).toBe(false);
    await act(async () => tab('Codex').click());
    await act(async () => late.resolve(old));
    expect(tab('Codex').getAttribute('aria-selected')).toBe('true');
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it.each([true, false])('改名中分组变化保留输入，主动转焦后保存 %s 不抢焦点', async ok => {
    const { client, id, update } = removable();
    const save = deferred<void>();
    client.setLabel = () => save.promise;
    await mountWithClient(client);
    await menu('改名', id);
    const field = input('修改备注名');
    await setInputValue(field, '分组中');
    await key(field, 'Enter');
    const target = findButton('分组与清理');
    target.focus();
    const accounts = await client.listAccounts();
    client.listAccounts = async () => accounts.map(a => a.id === id ? { ...a, displayGroup: '新组' } : a);
    await act(async () => update());
    expect(input('修改备注名').value).toBe('分组中');
    await act(async () => ok ? save.resolve() : save.reject());
    expect(document.activeElement === target).toBe(true);
    if (!ok) expect(input('修改备注名').value).toBe('分组中');
  });

  it.each(['保存备注名', '取消修改'])('改名时 Tab 可转到%s，组合 Esc 不退出，普通 Esc 只退出编辑', async label => {
    const { client, id } = removable();
    await mountWithClient(client);
    const trigger = await menu('改名', id);
    const field = input('修改备注名');
    await key(field, 'Escape', true);
    expect(input('修改备注名') === field).toBe(true);
    const dest = findButton(label);
    dest.focus();
    await key(dest, 'Escape');
    expect(input('修改备注名')).toBeNull();
    expect(document.activeElement === trigger).toBe(true);
  });

  it.each([true, false])('改名外点后重开同一行 %s，旧提交不能关闭新草稿或拿回焦点', async same => {
    const { client, id } = removable();
    const late = deferred<void>();
    client.setLabel = () => late.promise;
    await mountWithClient(client);
    await menu('改名', id);
    const field = input('修改备注名');
    await act(async () => { field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true })); });
    expect(findButton('保存备注名').getAttribute('aria-disabled')).toBe('false');
    await key(field, 'Enter');
    const outside = findButton('分组与清理');
    await act(async () => {
      outside.focus();
      outside.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      outside.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(input('修改备注名')).toBeNull();
    expect(document.activeElement === outside).toBe(true);
    await menu('改名', same ? id : 'default');
    const next = input('修改备注名');
    await setInputValue(next, '新草稿');
    await act(async () => late.resolve());
    expect(document.activeElement === next).toBe(true);
    expect(next.value).toBe('新草稿');
    await clickButton('取消修改');
    expect(document.activeElement?.closest('[data-row]')?.getAttribute('data-row')).toBe(same ? id : 'default');
  });

  it('切类后旧改名成功不能收起或夺取新分类的草稿', async () => {
    const client = await mountDialog();
    const late = deferred<void>();
    client.setLabel = () => late.promise;
    await menu('改名');
    await key(input('修改备注名'), 'Enter');
    await act(async () => tab('Codex').click());
    await menu('改名', 'acc-codex-1');
    const next = input('修改备注名');
    await setInputValue(next, '新分类');
    await act(async () => late.resolve());
    expect(input('修改备注名').value).toBe('新分类');
    expect(document.activeElement === next).toBe(true);
  });

  it('停用的已登录订阅仍可测试，未登录和已过期不发起探测', async () => {
    const { client, id, patch } = removable();
    const list = await client.listAccounts();
    client.listAccounts = async () => list.map(a => ({ ...a, disabled: true }));
    const probe = vi.spyOn(client, 'runAction');
    await mountWithClient(client);
    await menu('测试连接');
    expect(probe).toHaveBeenCalledWith('claude', 'default', 'reset-probe', undefined);
    await rowMenu('acc-claude-relogin');
    expect(item('测试连接')).toBeUndefined();
    await key(item('改名')!, 'Escape');
    await patch({ login: { status: 'loggedIn', expiresAt: 1 } as AccountRow['login'] });
    await rowMenu(id);
    expect(item('测试连接')).toBeUndefined();
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('订阅显示临期、推算说明、采样和探测；续期只对当前行发起', async () => {
    const client = createMockManageClient();
    const now = Date.now();
    client.getAccountDisplayMeta = () => ({ row: { family: 'claude', plan: 'pro', subscribedAt: now - 86400000,
      login: { status: 'loggedIn', expiresAt: now + 3600000 }, quota: { status: 'failed', fetchedAt: now },
      resetProbe: { enabled: true, state: 'checking', checks: 2, window: 'weekly' },
    } as AccountRow });
    const start = vi.spyOn(client, 'startLogin');
    await mountWithClient(client, { initialAccount: 'default' });
    expect(bodyText()).toContain('登录 1 天后失效');
    expect(bodyText()).toContain('订阅约');
    expect(bodyText()).toContain('上次有效值');
    const sample = document.querySelector('[data-row="default"] .cz-am-detail__meta time')!;
    expect(sample.previousElementSibling?.textContent).toBe('上次有效值');
    expect(sample.textContent).toBeTruthy();
    expect(bodyText()).toContain('检测周窗口 2/3');
    await menu('续期');
    if (!start.mock.calls.length) await clickButton('开始登录');
    expect(start.mock.calls[0]?.[0]).toMatchObject({ kind: 'claude', accountId: 'default' });
  });

  it.each([['claude', true], ['codex', true], ['agy', false]] as const)('虚拟机 %s 按原族限制分流重置探测 %s', async (kind, shouldProbe) => {
    const client = createMockManageClient();
    const source = client.getSnapshot().accounts.find(a => a.id === 'acc-claude-vm')!;
    client.listAccounts = async () => [{ ...source, family: kind, kind, capabilities: DEFAULT_CAPABILITIES[kind] }];
    client.getAccountDisplayMeta = () => ({ row: { family: kind, authMode: 'chatgpt' } as AccountRow });
    const probe = vi.spyOn(client, 'runAction');
    const test = vi.spyOn(client, 'testAccount');
    await mountWithClient(client, { initialKind: kind });
    await menu('测试连接', source.id);
    expect(probe.mock.calls).toEqual(shouldProbe ? [[kind, source.id, 'reset-probe', undefined]] : []);
    expect(test.mock.calls).toEqual(shouldProbe ? [] : [[kind, source.id]]);
  });

  it('订阅测试走重置探测，能力限定本机时虚拟机仅测试连通性', async () => {
    const client = await mountDialog('default', { capabilitiesOverride: { claude: {
      actions: [{ name: 'reset-probe', label: '仅本机探测', places: ['host'] }],
    } } });
    const probe = vi.spyOn(client, 'runAction');
    const test = vi.spyOn(client, 'testAccount');
    await menu('测试连接');
    expect(probe).toHaveBeenCalledWith('claude', 'default', 'reset-probe', undefined);
    await menu('测试连接', 'acc-claude-vm');
    expect(test).toHaveBeenCalledWith('claude', 'acc-claude-vm');
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('虚拟机 Kiro 不显示额度、模型映射或通用委派默认', async () => {
    const client = createMockManageClient('default', { capabilitiesOverride: { kiro: { actions: [{ name: 'model-map', label: '模型映射' }] } } });
    const list = await client.listAccounts();
    client.listAccounts = async () => list.map(a => a.kind === 'kiro' ? { ...a, delegateDefaults: [], place: 'vm', route: { place: 'vm', via: 'direct' } } : a);
    await mountWithClient(client, { initialKind: 'kiro' });
    const row = document.querySelector('[data-row="acc-kiro-1"]')!;
    expect(row.querySelector('button[aria-label="在额度面板显示"]')?.hasAttribute('disabled') ?? true).toBe(true);
    await openMenu(row.querySelector('button[title="更多操作"]')!.getAttribute('aria-label')!);
    expect(bodyText()).not.toContain('设为委派默认');
    await pickMenuItem('账号设置');
    expect(bodyText()).not.toContain('账号模型映射');
  });

  it('类型非法时保留草稿，修正后只写标签；清除个人映射跟随分组', async () => {
    const client = createMockManageClient('default', { capabilitiesOverride: { api: { actions: [
      { name: 'api-tag', label: '类型' }, { name: 'model-map', label: '映射' },
    ] } } });
    client.getAccountDisplayMeta = () => ({ row: { family: 'claude', apiTag: 'team', api: { followsGroup: true } } as AccountRow });
    const action = vi.spyOn(client, 'runAction').mockResolvedValue(undefined);
    await mountWithClient(client, { initialKind: 'api' });
    await menu('类型', 'acc-api-1');
    await setInputValue(input('修改类型'), 'bad type');
    await clickButton('保存类型');
    expect(input('修改类型').value).toBe('bad type');
    expect(bodyText()).toContain('类型限');
    expect(action).not.toHaveBeenCalled();
    await setInputValue(input('修改类型'), 'team');
    await clickButton('保存类型');
    expect(action).toHaveBeenCalledWith('api', 'acc-api-1', 'api-tag', { tag: 'team' });
    await menu('账号设置', 'acc-api-1');
    expect(bodyText()).toContain('跟随分组 · team');
    await clickButton('账号模型映射');
    await clickButton('跟随分组');
    expect(action).toHaveBeenLastCalledWith('api', 'acc-api-1', 'model-map', { models: null });
  });

  it('CodeBuddy 创建主账号先确认，取消不写入，确认使用当前备注', async () => {
    const client = createMockManageClient();
    const source = (await client.listAccounts())[0]!;
    client.listAccounts = async () => [{ ...source, id: 'buddy', kind: 'codebuddy', family: 'codebuddy', capabilities: DEFAULT_CAPABILITIES.codebuddy }];
    const action = vi.spyOn(client, 'runAction').mockResolvedValue(undefined);
    await mountWithClient(client, { initialKind: 'codebuddy' });
    await menu('账号设置', 'buddy');
    await setInputValue(input('备注'), '主代理');
    await clickButton('按此备注创建主账号');
    await clickButton('取消');
    expect(action).not.toHaveBeenCalled();
    await clickButton('按此备注创建主账号');
    await clickButton('确认');
    expect(action.mock.calls).toEqual([['codebuddy', 'buddy', 'create-main', { label: '主代理' }]]);
    expect(bodyText()).toContain('已创建主账号');
  });

  it.each([[false, 101, '探测失败：测试请求未成功'], [true, 99, '周窗口未固定'], [false, 100, '探测告警']] as const)('告警仅按同轮观测判读：%s / %i', async (ok, at, expected) => {
    const client = createMockManageClient();
    client.getAccountDisplayMeta = () => ({ row: { family: 'claude', login: {}, quota: {}, resetProbe: {
      state: 'warn', enabled: true, window: 'weekly', checks: 3, lastRun: { ok: false, window: 'weekly', at: 100 },
      lastTest: { ok, at, ms: 100, model: 'demo' },
    } } as AccountRow });
    await mountWithClient(client, { initialAccount: 'default' });
    const alert = document.querySelector('[data-row="default"] [role="alert"]')!;
    expect(alert.textContent).toContain(expected);
    expect(alert.textContent).not.toContain('连通 ·');
  });

  const piClient = (row?: Partial<AccountRow>) => {
    const client = createMockManageClient('default');
    const source = client.getSnapshot().accounts[0]!;
    client.listAccounts = async () => [{ ...source, id: 'pi-row', kind: 'pi', family: 'pi', capabilities: {
      ...DEFAULT_CAPABILITIES.pi, actions: [{ name: 'models-view', label: '查看模型' }, { name: 'manage-models', label: '管理模型' }],
    } }];
    client.getAccountDisplayMeta = () => row ? { row: { family: 'pi', ...row } as AccountRow } : undefined;
    return client;
  };

  it.each([undefined, { authType: 'apiKey' }, { provider: 'custom' }] as const)('Pi 重登缺少原认证信息 %j 不提供任选方式或提交', async row => {
    const client = piClient(row);
    const start = vi.spyOn(client, 'startLogin');
    await mountWithClient(client, { initialKind: 'pi' });
    await menu('重新登录', 'pi-row');
    expect(bodyText()).toContain('无法确认原登录方式，请刷新后重试');
    expect(document.querySelector('[aria-label="登录方式"]')).toBeNull();
    expect(findButton('开始登录').disabled).toBe(true);
    expect(start).not.toHaveBeenCalled();
  });

  it('普通接口在行菜单和账号设置均可改名，本机默认均不可改名', async () => {
    const client = createMockManageClient();
    const id = 'acc-api-1';
    client.getAccountDisplayMeta = (_, target) => ({ row: {
      id: target, family: 'claude', isDefault: target === 'default', api: target === id ? {} : undefined,
    } as AccountRow });
    const save = vi.spyOn(client, 'setLabel').mockResolvedValue();
    await mountWithClient(client, { initialKind: 'api' });
    await menu('改名', id);
    await setInputValue(input('修改备注名'), '新名');
    await clickButton('保存备注名');
    expect(save.mock.calls).toEqual([['api', id, '新名']]);
    await menu('账号设置', id);
    await setInputValue(input('备注'), '另一个名字');
    await clickButton('保存修改');
    expect(save.mock.calls[1]).toEqual(['api', id, '另一个名字']);
    await act(async () => tab('Claude').click());
    await rowMenu('default');
    expect(item('改名')).toBeUndefined();
    await pickMenuItem('账号设置');
    expect(input('备注')).toBeNull();
    expect(bodyText()).not.toContain('保存备注');
  });

  it('Pi 重登只可使用原服务商和认证方式，不提交备注', async () => {
    const client = piClient({ provider: 'openai-codex', authType: 'oauth' });
    const start = vi.spyOn(client, 'startLogin');
    await mountWithClient(client, { initialKind: 'pi' });
    await menu('重新登录', 'pi-row');
    expect(bodyText()).toContain('重新登录时不可更改');
    expect(document.querySelector('[aria-label="登录方式"]')).toBeNull();
    expect(document.querySelector('.cz-mg-form')!.textContent).not.toContain('备注名');
    await clickButton('开始登录');
    const sent = start.mock.calls[0]?.[0];
    expect(sent).toMatchObject({ method: 'oauth', provider: 'openai-codex', accountId: 'pi-row' });
    expect(sent?.label).toBeUndefined();
  });

  it.each(['codex', 'kiro', 'pi'] as const)('%s 密钥输入用密码框，提交期间立即清空且禁止重复提交', async kind => {
    const client = await mountDialog('default', {}, { initialKind: kind });
    const pending = deferred<Awaited<ReturnType<ManageClient['startLogin']>>>();
    const start = vi.spyOn(client, 'startLogin').mockReturnValue(pending.promise);
    await openMenu('新增账号');
    await pickMenuItem('本机');
    await clickButton(kind === 'pi' ? '接口密钥' : 'API Key');
    const field = document.querySelector<HTMLInputElement>('.cz-mg-form input[type="password"]')!;
    await setInputValue(field, 'demo');
    await clickButton('验证并添加');
    expect(start.mock.calls[0]?.[0].method).toBe('apiKey');
    expect(field.value).toBe('');
    expect(field.disabled).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
    await act(async () => pending.reject());
    expect(field.value).toBe('');
  });

  it('远程 DSH 默认使用密钥，切到浏览器登录提示回调限制', async () => {
    vi.spyOn(browserApi, 'isRemoteHost').mockReturnValue(true);
    await mountDialog('default', {}, { initialKind: 'dsh' });
    await openMenu('新增账号');
    await pickMenuItem('本机');
    expect(document.querySelector('[aria-label="登录方式"] [aria-checked="true"]')?.textContent).toContain('API Key');
    await clickButton('浏览器登录');
    expect(bodyText()).toContain('建议使用 API Key');
  });

  it('Pi 自定义模型从账号设置读取、重试、预览和手填后仅保存指定项', async () => {
    const client = piClient({ authType: 'custom', provider: 'custom' });
    const run = vi.spyOn(client, 'runAction').mockRejectedValueOnce(new Error('暂不可用'))
      .mockResolvedValueOnce({ range: 'specified', models: [] }).mockResolvedValueOnce({ range: 'auto', models: ['trial'] });
    await mountWithClient(client, { initialKind: 'pi' });
    await menu('账号设置', 'pi-row');
    await clickButton('管理模型');
    expect(bodyText()).toContain('读取失败');
    await clickButton('重试');
    expect(findButton('保存').disabled).toBe(true);
    await clickButton('重新拉取');
    expect(run).toHaveBeenLastCalledWith('pi', 'pi-row', 'models-view', { preview: true });
    expect(bodyText()).toContain('trial');
    await setInputValue(input('搜索模型'), 'manual');
    await clickButton('添加');
    await clickButton('保存');
    expect(run).toHaveBeenLastCalledWith('pi', 'pi-row', 'manage-models', { mode: 'list', models: ['manual'] });
  });

  it('Kiro 引擎查询与安装失败可显式重试，不泄露原错', async () => {
    const component = { id: 'kiro', installed: false } as const;
    const check = vi.spyOn(browserApi.api, 'kiroComponents').mockRejectedValueOnce(new Error('private-detail'))
      .mockResolvedValue({ list: [component, { id: 'kirocli', installed: true }] } as never);
    const install = vi.spyOn(browserApi.api, 'updateComponent').mockRejectedValueOnce(new Error('private-detail'))
      .mockResolvedValue({ ...component, installed: true, service: { state: 'stopped', enabled: false } } as never);
    await mountDialog('default', {}, { initialKind: 'kiro' });
    await clickButton('查看 kiro.rs / Kiro CLI 状态');
    expect(check).toHaveBeenCalledTimes(1);
    await clickButton('读取失败，重试');
    expect(check).toHaveBeenCalledTimes(2);
    await clickButton('安装');
    expect(bodyText()).toContain('安装失败');
    expect(bodyText()).not.toContain('private-detail');
    await clickButton('安装');
    expect(install.mock.calls).toEqual([['kiro'], ['kiro']]);
    expect(bodyText()).toContain('已手动停止');
  });

  it.each(['kiro', 'codebuddy'] as const)('%s 本机导入失败阻止提交，显式重试确认可用后恢复', async kind => {
    const client = await mountDialog('default', {}, { initialKind: kind });
    const method = kind === 'kiro' ? 'kiroIde' : 'importLocal';
    const check = vi.spyOn(client, 'localImports').mockRejectedValueOnce(new Error('private-detail'))
      .mockResolvedValue([{ method, available: true, added: false }]);
    await openMenu('新增账号');
    await pickMenuItem('本机');
    await clickButton(kind === 'kiro' ? '导入 Kiro IDE 本机登录' : '导入本机登录');
    expect(findButton('开始登录').disabled).toBe(true);
    expect(bodyText()).not.toContain('private-detail');
    await clickButton('重新检查本机导入');
    expect(check.mock.calls).toEqual([[kind], [kind]]);
    expect(findButton('开始登录').disabled).toBe(false);
    expect(bodyText()).toContain('不会自动同步');
  });

  it.each([true, false])('Codex 远程 %s 对应默认方式、回调提醒和设备码进度', async remote => {
    vi.spyOn(browserApi, 'isRemoteHost').mockReturnValue(remote);
    const client = await mountDialog('default', {}, { initialKind: 'codex' });
    const start = vi.spyOn(client, 'startLogin');
    await openMenu('新增账号');
    await pickMenuItem('本机');
    expect(document.querySelector('[aria-label="登录方式"] [aria-checked="true"]')?.textContent).toContain(remote ? '设备码登录' : '浏览器登录');
    await clickButton('ChatGPT 浏览器登录');
    expect(bodyText().includes('远程访问时浏览器回调')).toBe(remote);
    await clickButton('设备码登录');
    const hints = queryAll('.cz-mg-login p').filter(p => p.textContent?.includes('设备码登录'));
    expect(hints).toHaveLength(1);
    expect(hints[0]?.textContent).toBe('若未开启设备码登录，请在 ChatGPT 设置 → 安全 中开启。');
    await clickButton('开始登录');
    expect(start.mock.calls[0]?.[0].method).toBe('deviceAuth');
    expect(bodyText().includes('DEMO-')).toBe(true);
  });

  it('节点页打开时焦点在管理弹窗，关闭后归还入口', async () => {
    const client = createMockManageClient();
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    try {
      trigger.focus();
      await mountWithClient(client, { initialTab: 'nodes' });
      const panel = document.querySelector('[role="dialog"][aria-label="管理账号、代理节点和虚拟机"]')!;
      expect(panel.contains(document.activeElement)).toBe(true);
      expect(panel.querySelector('[role="tabpanel"][aria-label="代理节点"]')).not.toBeNull();
      await clickButton('关闭');
      await vi.waitFor(() => expect(document.activeElement === trigger).toBe(true));
    } finally { trigger.remove(); }
  });

  it('节点页内层 Esc 只关添加弹窗，管理面板保留并还焦', async () => {
    await mountDialog('default', {}, { initialTab: 'nodes' });
    const add = findButton('添加节点');
    add.focus();
    await clickButton('添加节点');
    expect(queryAll('[role="dialog"]')).toHaveLength(2);
    await key(document.activeElement!, 'Escape');
    await vi.waitFor(() => expect(queryAll('[role="dialog"]')).toHaveLength(1));
    expect(document.activeElement === add).toBe(true);
  });

  it('Pi 新增按认证筛选服务商，方向键循环且切换清空密钥', async () => {
    await mountDialog('default', {}, { initialKind: 'pi' });
    await openMenu('新增账号');
    await pickMenuItem('本机');
    const selected = () => document.querySelector('[aria-label="登录方式"] [role="radio"][aria-checked="true"]')!;
    expect(bodyText()).toContain('Claude Pro');
    await key(selected(), 'ArrowRight');
    expect(bodyText()).not.toContain('Claude Pro');
    await setInputValue(document.querySelector<HTMLInputElement>('input[type="password"]')!, 'demo');
    await key(selected(), 'ArrowRight');
    expect(document.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe('');
    await key(selected(), 'ArrowRight');
    expect(bodyText()).toContain('Claude Pro');
  });
});

describe('管理操作接线', () => {
  it('登录完成后不设置默认账号', async () => {
    const client = await mountDialog('done');
    const set = vi.spyOn(client, 'setActive');
    expect(bodyText()).not.toContain('设为默认账号');
    await clickButton('完成');
    expect(set).not.toHaveBeenCalled();
  });

  it('额度眼睛正常写入，不提供默认账号或委派默认入口', async () => {
    const client = await mountDialog();
    const shown = vi.spyOn(client, 'setShown');
    const delegate = vi.spyOn(client, 'setDelegateDefault');
    const row = () => document.querySelector<HTMLElement>('[data-row="acc-claude-vm"]')!;
    await act(async () => row().querySelector<HTMLElement>('.cz-am-eye')!.click());
    expect(shown).toHaveBeenCalledWith('claude', 'acc-claude-vm', false);
    await openMenu('「demo-work@example.test」更多操作');
    expect(bodyText()).not.toMatch(/设为默认|设为委派默认/);
    expect(delegate).not.toHaveBeenCalled();
    expect(row().textContent).not.toContain('委派默认');
  });

  it('分组改名、重复清理和跨页签彻底清理使用正确的族和种类', async () => {
    const client = createMockManageClient();
    client.groups = async () => [{ groupId: 'g', family: 'claude', name: '原组' }];
    client.removed = () => [{ id: 'gone', family: 'claude', kind: 'kiro', label: '旧号', removedAt: 1 }];
    const change = vi.spyOn(client, 'changeGroup');
    const dedupe = vi.spyOn(client, 'dedupe');
    const purge = vi.spyOn(client, 'purge');
    await mountWithClient(client, { initialKind: 'api' });
    await clickButton('分组与清理');
    await setInputValue(document.querySelector<HTMLInputElement>('[aria-label="组名"]')!, '新组');
    await clickButton('改为新组名');
    expect(change).toHaveBeenCalledWith({ op: 'rename', family: 'claude', groupId: 'g', name: '新组' });
    await clickButton('分组与清理');
    await clickButton('清理重复账号');
    expect(dedupe).not.toHaveBeenCalled();
    await clickButton('确认');
    expect(dedupe).toHaveBeenCalledWith('claude');
    await clickButton('彻底清理 · 旧号');
    expect(purge).not.toHaveBeenCalled();
    await clickButton('确认');
    expect(purge).toHaveBeenCalledWith('kiro', 'gone');
  });

  it('运行中的虚拟机在真实客户端能力下没有打开内部按钮', async () => {
    const real = createManageClient();
    expect(real.openVm).toBeUndefined();
    await mountWithClient({ ...createMockManageClient(), openVm: real.openVm }, { initialTab: 'vm' });
    expect(bodyText()).toContain('运行中');
    expect(bodyText()).not.toContain('打开虚拟机内部');
  });

  it('代理节点进入高级网络设置复用已连接模型，返回后不重复连接', async () => {
    const topology = new TopologyModel();
    const connect = vi.spyOn(topology, 'connect').mockReturnValue(() => {});
    await mountWithClient({ ...createMockManageClient(), topology }, { initialTab: 'nodes' });
    await act(async () => {
      findButton('高级网络设置').click();
      await import('../evolve/topology/NetworkTopology');
    });
    expect(document.querySelector('.cz-mg-advanced .ntc')).not.toBeNull();
    await clickButton('返回代理节点');
    expect(document.querySelector('.cz-mg-advanced')).toBeNull();
    expect(connect).not.toHaveBeenCalled();
  });
});

describe('接口账号编辑', () => {
  const unchanged = { kind: 'api', accountId: 'acc-api-1', method: 'apiKey', route: { place: 'host' } };
  async function editApi(knownAuth = false) {
    const base = createMockManageClient('default');
    if (knownAuth) base.getAccountDisplayMeta = () => ({ row: { api: { authType: 'authToken' } } as AccountRow });
    const startLogin = vi.fn(base.startLogin);
    const previewApiModels = vi.fn(base.previewApiModels);
    await mountWithClient({ ...base, startLogin, previewApiModels }, { initialKind: 'api' });
    const more = document.querySelector<HTMLButtonElement>('[data-row="acc-api-1"] [aria-haspopup="menu"]')!;
    await act(async () => { more.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    await flush(5);
    await pickMenuItem('重新登录');
    const field = (type: string) => document.querySelector<HTMLInputElement>(`.cz-mg-login input[type="${type}"]`)!;
    return { startLogin, previewApiModels, address: field('url'), secret: field('password') };
  }
  it('沿用原设置时预览带编号，提交省略密钥、地址和认证方式', async () => {
    const { startLogin, previewApiModels, secret } = await editApi();
    expect(secret.placeholder).toBe('留空则沿用原密钥');
    expect(bodyText()).toContain('沿用原设置');
    await clickButton('Bearer（多数兼容服务）');
    await clickButton('沿用原设置');
    await clickButton('改用官方地址');
    await clickButton('沿用原地址');
    await clickButton('预览模型');
    expect(previewApiModels.mock.calls).toStrictEqual([[{ id: unchanged.accountId, place: 'host' }]]);
    await clickButton('验证并保存');
    expect(startLogin.mock.calls).toStrictEqual([[unchanged]]);
  });
  it('已有认证方式按快照选中，只改密钥时不提交认证方式', async () => {
    const { startLogin, secret } = await editApi(true);
    expect(findButton('Bearer（多数兼容服务）').getAttribute('aria-checked')).toBe('true');
    await setInputValue(secret, 'demo');
    await clickButton('验证并保存');
    expect(startLogin.mock.calls).toStrictEqual([[{ ...unchanged, apiKey: 'demo' }]]);
  });
  it('新建仍要求密钥并提交声明的默认认证方式', async () => {
    const base = createMockManageClient('default');
    const startLogin = vi.fn(base.startLogin);
    await mountWithClient({ ...base, startLogin }, { initialKind: 'api' });
    await openMenu('新增账号');
    await pickMenuItem('本机');
    expect(findButton('验证并添加').disabled).toBe(true);
    await setInputValue(document.querySelector<HTMLInputElement>('.cz-mg-login input[type="password"]')!, 'demo');
    await clickButton('验证并添加');
    expect(startLogin.mock.calls).toStrictEqual([[{ kind: 'api', route: { place: 'host' }, method: 'apiKey', apiKey: 'demo', extra: { authType: 'apiKey' } }]]);
  });
  it('换地址未填密钥时提示并阻止预览和提交，清空后传空字符串', async () => {
    const { startLogin, previewApiModels, address, secret } = await editApi();
    await setInputValue(address, 'https://new.example.test');
    expect(bodyText()).toContain('更改接口地址后，请重新填写密钥');
    expect(findButton('预览模型').disabled).toBe(true);
    expect(findButton('验证并保存').disabled).toBe(true);
    await setInputValue(address, '');
    await setInputValue(secret, 'demo');
    await clickButton('预览模型');
    expect(previewApiModels.mock.calls).toStrictEqual([[{ id: unchanged.accountId, place: 'host', baseUrl: '', apiKey: 'demo' }]]);
    await clickButton('验证并保存');
    expect(startLogin.mock.calls).toStrictEqual([[{ ...unchanged, baseUrl: '', apiKey: 'demo' }]]);
  });
  it('改了表单后不再显示旧的预览结果，迟到的结果也不显示', async () => {
    const { previewApiModels, address, secret } = await editApi();
    previewApiModels.mockResolvedValueOnce({ models: ['old-model'] } as never);
    await clickButton('预览模型');
    expect(bodyText()).toContain('old-model');
    await setInputValue(secret, 'demo');
    expect(bodyText()).not.toContain('old-model');
    let done!: (value: never) => void;
    previewApiModels.mockReturnValueOnce(new Promise<never>(resolve => { done = resolve; }));
    await clickButton('预览模型');
    await setInputValue(address, 'https://new.example.test');
    await act(async () => { done({ models: ['late-model'] } as never); });
    await flush(5);
    expect(bodyText()).not.toContain('late-model');
    expect(findButton('预览模型').disabled).toBe(false);
  });
  it('新增不预选位置，选第二台后只提供该机线路并把 vmId 传给登录', async () => {
    const [a] = await vmApi.listVms();
    vi.mocked(vmApi.listVms).mockResolvedValue([a!, { ...a!, id: 'b', name: '测试机 B' }]);
    const view = await vmApi.vmTopology('a');
    vi.mocked(vmApi.vmTopology).mockImplementation(async id => id === 'a' ? view : {
      ...view, nodes: [{ ...view.nodes[0]!, id: 'b-only', name: '线路 B', state: 'ok' }],
    });
    const client = await mountDialog();
    const start = vi.spyOn(client, 'startLogin');
    await openMenu('新增账号');
    expect(document.querySelector('.cz-mg-login')).toBeNull();
    expect(bodyText()).toContain('本机直连');
    await pickMenuItem('测试机 B');
    expect(start).not.toHaveBeenCalled();
    expect(queryAll('[role="menuitem"]').some(m => m.textContent?.includes('日本东京'))).toBe(false);
    await pickMenuItem('线路 B');
    expect(bodyText()).toContain('测试机 B · 线路 B');
    await clickButton('开始登录');
    expect(start.mock.calls[0]?.[0].route).toEqual({ place: 'vm', vmId: 'b', via: 'node', nodeId: 'b-only' });
  });

  it('虚拟机账号不提供模型预览', async () => {
    await mountWithClient(createMockManageClient('default'), { initialKind: 'api' });
    await openMenu('新增账号');
    expect(bodyText()).not.toContain('虚拟机账号不支持预览模型');
    await pickMenuItem('测试机 A');
    await pickMenuItem('直连');
    expect(bodyText()).toContain('虚拟机账号不支持预览模型');
    expect([...document.querySelectorAll('button')].some(b => b.textContent?.includes('预览模型'))).toBe(false);
  });
  it('提交新地址、密钥和选定的认证方式', async () => {
    const { startLogin, address, secret } = await editApi();
    await setInputValue(address, 'https://new.example.test');
    await setInputValue(secret, 'demo');
    await clickButton('Bearer（多数兼容服务）');
    await clickButton('验证并保存');
    expect(startLogin.mock.calls).toStrictEqual([[{ ...unchanged, baseUrl: 'https://new.example.test', apiKey: 'demo', extra: { authType: 'authToken' } }]]);
  });
});

describe('登录归属与输入契约', () => {
  it('其他界面只能查看摘要或放弃，不能拉取详情', async () => {
    const base = createMockManageClient('resume');
    const getLogin = vi.fn(base.getLogin);
    const cancelLogin = vi.fn(async (id: string) => ({ status: (await base.cancelLogin(id)).status }));
    await mountWithClient({ ...base, getLogin, cancelLogin, listLogins: async () => (await base.listLogins()).map(f => ({ ...f, mine: false })) });
    expect(bodyText()).toContain('在其他界面登录');
    expect(bodyText()).not.toContain('继续登录');
    expect(getLogin).not.toHaveBeenCalled();
    await clickButton('放弃');
    expect(cancelLogin).toHaveBeenCalledOnce();
    expect(await base.listLogins()).toEqual([]);
    expect(bodyText()).not.toContain('在其他界面登录');
  });
  it('刷新后按 input 显示回调地址，不看 authCode；指定身份不能跳外部链接', async () => {
    const base = createMockManageClient('resume');
    const flow = (await base.getLogin((await base.listLogins())[0]!.flowId))!;
    await mountWithClient({ ...base, getLogin: async () => ({ ...flow, waiting: { ...flow.waiting, authCode: 'none', input: 'callback', openIn: { profile: 'demo' } } }) });
    await clickButton('继续登录');
    expect(bodyText()).toContain('回调地址');
    expect(document.querySelector('a.cz-mg-link__open')).toBeNull();
  });
  it('虚拟机登录给的是本服务相对地址，仍能用登录身份在内置浏览器里打开', async () => {
    const base = createMockManageClient('resume');
    const flow = (await base.getLogin((await base.listLogins())[0]!.flowId))!;
    const url = `/api/manage/logins/${flow.flowId}/open`;
    await mountWithClient({ ...base, getLogin: async () => ({ ...flow, waiting: { ...flow.waiting, authCode: 'none', input: 'none', url, openIn: { profile: 'login-agy-g1' } } }) });
    await clickButton('继续登录');
    const opened = vi.fn((e: Event) => e.preventDefault());
    window.addEventListener(BROWSER_OPEN_EVENT, opened);
    try { await clickButton('在虚拟机浏览器里打开'); } finally { window.removeEventListener(BROWSER_OPEN_EVENT, opened); }
    expect((opened.mock.calls[0]![0] as CustomEvent).detail).toEqual({ url: window.location.origin + url, profile: 'login-agy-g1' });
  });
  it('网络配置读不到时本机账号照常显示，只锁住代理节点页', async () => {
    const base = createMockManageClient('default');
    await mountWithClient({ ...base, getEnvironment: async () => { throw new Error('虚拟机与网络不可用'); } });
    expect(document.querySelector('[data-row="default"]')).not.toBeNull();
    expect(bodyText()).not.toContain('读取账号列表失败');
    await clickButton('代理节点');
    expect(bodyText()).toContain('虚拟机与网络不可用');
  });
  it('网络配置先读失败、账号还没读完时收到恢复推送，不被旧的失败结果盖掉', async () => {
    const base = createMockManageClient('default');
    const view = await base.getEnvironment();
    let push!: Parameters<ManageClient['subscribeState']>[0];
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    await mountWithClient({ ...base, subscribeState: l => { push = l; return () => {}; },
      getEnvironment: async () => { throw new Error('虚拟机与网络不可用'); },
      listAccounts: async () => { await gate; return base.listAccounts(); } });
    await act(async () => { push(view as never); });
    await act(async () => { release(); await gate; });
    await clickButton('代理节点');
    expect(document.querySelector('[data-row="default"]')).toBeNull();
    expect(bodyText()).not.toContain('虚拟机与网络不可用');
    expect(bodyText()).toContain(view.nodes[0]!.name);
  });
  it.each([true, false])('存在过期窗口时不回显缓存百分比，无窗口仍显示摘要：%s', async expired => {
    const base = createMockManageClient('default');
    await mountWithClient({ ...base, getAccountDisplayMeta: () => ({
      summary: { kind: 'pct', left: 58, tone: 'ok' },
      quotaWindows: expired ? [{ key: '5h', label: '5h', usedPercent: 42, resetsAt: Date.now() - 1000 }] : [],
    }) });
    const row = document.querySelector('[data-row="default"]')!;
    const head = row.querySelector<HTMLElement>('.cz-am-row__head')!;
    if (head.getAttribute('aria-expanded') === 'true') await act(async () => head.click());
    expect(row.querySelector('.cz-am-pct')?.textContent).toBe(expired ? '—' : '58%');
  });
  it.each([['critical', 'danger'], ['warning', 'warn']] as const)('42%% %s 折叠数字与条颜色一致', async (reported, tone) => {
    const base = createMockManageClient('default');
    await mountWithClient({ ...base, getAccountDisplayMeta: () => ({ quotaWindows: [{ key: '5h', label: '5h', usedPercent: 42, reported, rejected: reported === 'critical', resetsAt: null }] }) });
    expect(document.querySelector('[data-row="default"] .cz-am-detail')).toBeNull();
    for (const el of ['.cz-am-pct', '.cz-am-bar']) expect(document.querySelector(`[data-row="default"] ${el}`)?.getAttribute('data-tone')).toBe(tone);
  });
});

describe('返工 2：失败恢复、并发保护与字段边界', () => {
  it('1. 取消失败后撤销取消中标记、账号页提示原因、取消期间禁止继续登录，失败后可重新打开且旧请求不覆写', async () => {
    const base = createMockManageClient('resume');
    const pendingCancel = deferred<LoginFlowView>();
    const staleGet = deferred<LoginFlowView | null>();
    let getCount = 0;

    const client: ManageClient = {
      ...base,
      cancelLogin: () => pendingCancel.promise,
      getLogin: (id) => {
        getCount += 1;
        if (getCount === 1) return staleGet.promise;
        return base.getLogin(id);
      },
    };

    await mountWithClient(client);
    // 先点继续登录发出一个挂起的 getLogin，再关窗（模拟取消前有旧请求在途）
    await act(async () => {
      findButton('继续登录')!.click();
    });
    await flush(4);
    await act(async () => {
      findButton('关闭')!.click();
    });
    await flush(4);

    // 在账号页点「放弃」触发取消，但先挂起
    await act(async () => {
      findButton('放弃')!.click();
    });
    await flush(4);

    // 取消期间：继续登录按钮禁用且显示「正在取消…」
    const resumeBtn = findButton('继续登录')!;
    expect(resumeBtn.disabled).toBe(true);
    expect(bodyText()).toContain('正在取消…');

    // 取消请求失败
    await act(async () => {
      pendingCancel.reject(new Error('网络断开，取消失败'));
    });
    await flush(8);

    // 账号页显示失败原因，且继续登录恢复可点
    expect(bodyText()).toContain('网络断开，取消失败');
    expect(findButton('继续登录')!.disabled).toBe(false);

    // 取消前发出的旧 getLogin 晚到，不得自动弹窗或覆盖状态
    await act(async () => {
      staleGet.resolve({
        flowId: 'flow-resume', stopping: false, authClass: 'oauth',
        kind: 'claude',
        family: 'claude',
        mode: 'relogin',
        route: { place: 'vm', via: 'node', nodeId: 'node-sg' },
        targetAccountId: 'acc-claude-err',
        accountId: null,
        status: 'failed',
        error: '旧请求晚到错误',
        createdAt: 1,
        updatedAt: 1,
      });
    });
    await flush(6);
    expect(bodyText()).not.toContain('旧请求晚到错误');

    // 取消失败后点「继续登录」可以正常重新打开流程，不会卡在正在读取
    await act(async () => {
      findButton('继续登录')!.click();
    });
    await flush(8);
    expect(bodyText()).not.toContain('正在读取登录进度');
    expect(bodyText()).toContain('等待浏览器完成授权');
  });

  it('2. 读取流程失败显示错误与重试/关闭（不卡加载），返回 null 时关窗并提示已结束', async () => {
    const base = createMockManageClient('resume');
    let attempt = 0;
    const client: ManageClient = {
      ...base,
      getLogin: async (id) => {
        attempt += 1;
        if (attempt === 1) throw new Error('读取流程超时');
        if (attempt === 2) return base.getLogin(id);
        return null;
      },
    };

    await mountWithClient(client);
    await act(async () => {
      findButton('继续登录')!.click();
    });
    await flush(8);

    // 失败后不卡加载，显示错误原因和「重试」「关闭」
    expect(bodyText()).toContain('读取流程超时');
    expect(findButton('重试')).toBeTruthy();
    expect(findButton('关闭')).toBeTruthy();
    expect(bodyText()).not.toContain('正在读取登录进度…');

    // 点重试成功加载
    await act(async () => {
      findButton('重试')!.click();
    });
    await flush(8);
    expect(bodyText()).toContain('等待浏览器完成授权');

    // 关窗后再次打开，服务端返回 null -> 自动关窗并提示「这次登录已经结束」
    await clickButton('在后台继续');
    await clickButton('继续登录');
    expect(bodyText()).toContain('这次登录已经结束');
  });

  it('3. 直接重新登录失败时在账号页显示错误提示', async () => {
    const base = createMockManageClient('default');
    const client: ManageClient = {
      ...base,
      startLogin: async () => {
        throw new Error('后端拒绝重登：账号已被锁定');
      },
    };

    await mountWithClient(client);
    const expiredRow = document.querySelector<HTMLElement>('[data-row="acc-claude-relogin"]')!;
    const reloginBtn = Array.from(expiredRow.querySelectorAll('button')).find((b) => b.textContent?.includes('重新登录'))!;
    await act(async () => {
      reloginBtn.click();
    });
    await flush(8);

    expect(bodyText()).toContain('后端拒绝重登：账号已被锁定');
  });

  it('4. 同位置换线路失败显示在账号页；换线路成功后刷新列表失败不误报成换位置失败', async () => {
    const base = createMockManageClient('default');
    let setRouteShouldFail = true;
    let listShouldFail = false;

    const client: ManageClient = {
      ...base,
      setRoute: async (kind, id, route, opts) => {
        if (setRouteShouldFail) throw new Error('节点配置写入失败');
        listShouldFail = true;
        return base.setRoute(kind, id, route, opts);
      },
      listAccounts: async () => {
        if (listShouldFail) throw new Error('刷新快照超时');
        return (await base.listAccounts()).map(withMachine);
      },
    };

    await mountWithClient(client);
    // 展开 acc-claude-vm（当前在虚拟机 · 日本东京），同位置换到「直连（虚拟机）」
    const workWrap = document.querySelector<HTMLElement>('[data-row="acc-claude-vm"]')!.closest('.cz-mg-row-wrap')!;
    await expandAccount('acc-claude-vm');
    const netBtn = workWrap.querySelector<HTMLButtonElement>('.cz-mg-net')!;
    await act(async () => {
      netBtn.click();
    });
    await flush(6);
    await openMenu('改连接方式');
    await pickMenuItem('测试机 A');
    await pickMenuItem('直连');

    // 无确认框时失败显示到账号页提示条
    expect(bodyText()).toContain('节点配置写入失败');

    // 第二次：setRoute 成功，但随后 listAccounts 失败 -> 不得报成「换位置失败」
    setRouteShouldFail = false;
    await openMenu('改连接方式');
    await pickMenuItem('测试机 A');
    await pickMenuItem('直连');

    expect(bodyText()).not.toContain('换位置失败');
    expect(bodyText()).toContain('刷新列表失败：刷新快照超时');
  });

  it('5. 首次读取中不显示空列表、首次失败显示原因与重试；节点与虚拟机操作失败统一提示', async () => {
    const base = createMockManageClient('default');
    const firstList = deferred<ManagedAccountView[]>();
    let listCalls = 0;

    const client: ManageClient = {
      ...base,
      listAccounts: () => {
        listCalls += 1;
        if (listCalls === 1) return firstList.promise;
        return base.listAccounts();
      },
      refreshSubscription: async () => {
        throw new Error('订阅地址连接失败');
      },
    };
    const stop = vi.spyOn(vmApi, 'vmAction').mockRejectedValue(new Error('虚拟机停止被拒绝'));

    await mountWithClient(client);
    // 首次读取中：显示读取中，绝不显示「还没有 Claude 订阅 账号」
    expect(bodyText()).toContain('正在读取账号列表');
    expect(bodyText()).not.toContain('还没有 Claude 订阅 账号');

    // 首次读取失败：显示原因和重试，不显示空列表
    await act(async () => {
      firstList.reject(new Error('服务暂时不可用'));
    });
    await flush(8);
    expect(bodyText()).toContain('服务暂时不可用');
    expect(bodyText()).not.toContain('还没有 Claude 订阅 账号');

    // 点重试恢复正常
    await act(async () => {
      findButton('重试')!.click();
    });
    await flush(8);
    expect(bodyText()).toContain('demo-main@example.test');

    // 切到代理节点页点更新订阅 -> 失败有提示且无未处理异常
    const nodesTab = Array.from(document.querySelectorAll<HTMLElement>('[role="radio"], button'))
      .find((el) => el.textContent?.trim() === '代理节点')!;
    await act(async () => {
      nodesTab.click();
    });
    await flush(6);
    await act(async () => {
      findButton('更新订阅')!.click();
    });
    await flush(8);
    expect(bodyText()).toContain('订阅地址连接失败');

    // 切到虚拟机页点停止 -> 确认 -> 失败有提示且无未处理异常
    const vmTab = Array.from(document.querySelectorAll<HTMLElement>('[role="radio"], button'))
      .find((el) => el.textContent?.trim() === '虚拟机')!;
    await act(async () => {
      vmTab.click();
    });
    await flush(6);
    await act(async () => {
      findButton('停止')!.click();
    });
    await flush(4);
    const confirmStop = Array.from(document.querySelectorAll<HTMLButtonElement>('.ui-dialog button'))
      .find((b) => b.textContent?.trim() === '停止')!;
    await act(async () => {
      confirmStop.click();
    });
    await flush(8);
    expect(stop).toHaveBeenCalledWith('a', 'stop', { force: false, expected: { accounts: [], uses: [] } });
    expect(bodyText()).toContain('虚拟机停止被拒绝');
  });

  it('6a. 旧添加草稿的 start 晚到不得清掉用户新打开的添加草稿与已填内容', async () => {
    const base = createMockManageClient('default');
    const firstStart = deferred<LoginFlowView>();
    const client: ManageClient = {
      ...base,
      startLogin: () => firstStart.promise,
    };

    await mountWithClient(client);
    // 切到 API 打开第一个添加草稿 A
    const apiTab = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((el) => el.textContent?.includes('API'))!;
    await act(async () => {
      apiTab.click();
    });
    await flush(4);
    await openMenu('新增账号');
    await pickMenuItem('本机');

    // 填完草稿 A 并提交（挂起），点「先关窗口」
    const inputsA = Array.from(document.querySelectorAll<HTMLInputElement>('.cz-mg-login input'));
    await setInputValue(inputsA[0]!, '草稿A');
    await setInputValue(inputsA[1]!, 'https://a.example.test');
    await setInputValue(inputsA[2]!, 'sk-a-000');
    await clickButton('验证并添加');
    await clickButton('先关窗口');

    // 重新打开添加草稿 B 并填写新内容
    await openMenu('新增账号');
    await pickMenuItem('本机');
    const inputsB = Array.from(document.querySelectorAll<HTMLInputElement>('.cz-mg-login input'));
    await setInputValue(inputsB[0]!, '草稿B保留');

    // 此时草稿 A 的 startLogin 晚到返回
    await act(async () => {
      firstStart.resolve({
        flowId: 'flow-draft-a', stopping: false, authClass: 'api',
        kind: 'api',
        family: 'claude',
        mode: 'add',
        route: { place: 'host' },
        targetAccountId: null,
        accountId: 'acc-api-new',
        status: 'done',
        createdAt: 1,
        updatedAt: 1,
      });
    });
    await flush(8);

    // 草稿 B 窗口与已填内容必须完整保留
    const currentInput = document.querySelector<HTMLInputElement>('.cz-mg-login input');
    expect(currentInput?.value).toBe('草稿B保留');
  });

  it('6b. 直接重登 start 未返回时用户点开另一条流程，旧 start 返回不得抢走窗口', async () => {
    const base = createMockManageClient('resume');
    const reloginStart = deferred<LoginFlowView>();
    const client: ManageClient = {
      ...base,
      startLogin: () => reloginStart.promise,
    };

    await mountWithClient(client);
    // 发起直接重登（挂起）
    const expiredRow = document.querySelector<HTMLElement>('[data-row="acc-claude-relogin"]')!;
    const reloginBtn = Array.from(expiredRow.querySelectorAll('button')).find((b) => b.textContent?.includes('重新登录'))!;
    await act(async () => {
      reloginBtn.click();
    });
    await flush(4);

    // 在重登返回前，用户点开后台流程 flow-resume（waiting）
    await clickButton('继续登录');
    expect(bodyText()).toContain('等待浏览器完成授权');

    // 旧重登 start 晚到返回
    await act(async () => {
      reloginStart.resolve({
        flowId: 'flow-relogin-late', stopping: false, authClass: 'oauth',
        kind: 'claude',
        family: 'claude',
        mode: 'relogin',
        route: { place: 'host' },
        targetAccountId: 'acc-claude-relogin',
        accountId: null,
        status: 'waiting',
        waiting: { authCode: 'none', input: 'none', openIn: null, progress: '不应抢占窗口的旧重登' },
        createdAt: 1,
        updatedAt: 1,
      });
    });
    await flush(8);

    expect(bodyText()).toContain('等待浏览器完成授权');
    expect(bodyText()).not.toContain('不应抢占窗口的旧重登');
  });

  it('6c. loadSnapshot 并发乱序返回时旧快照不得覆盖新快照', async () => {
    const base = createMockManageClient('default');
    const first = deferred<ManagedAccountView[]>();
    const second = deferred<ManagedAccountView[]>();
    let calls = 0;
    let triggerState: (() => void) | null = null;

    const client: ManageClient = {
      ...base,
      subscribeState: (fn) => {
        triggerState = fn;
        return () => { triggerState = null; };
      },
      listAccounts: () => {
        calls += 1;
        if (calls === 1) return first.promise;
        if (calls === 2) return second.promise;
        return base.listAccounts();
      },
    };

    await mountWithClient(client);
    // 触发第二次快照读取
    await act(async () => {
      triggerState?.();
    });
    await flush(4);

    const realAccounts = await base.listAccounts();
    const newerAccounts: ManagedAccountView[] = realAccounts.map((a) => (
      a.id === 'default' ? { ...a, label: '新快照账号' } : a
    ));
    const olderAccounts: ManagedAccountView[] = realAccounts.map((a) => (
      a.id === 'default' ? { ...a, label: '旧快照账号' } : a
    ));
    // 让 getAccountDisplayMeta 返回空，直接以 label 为标题
    client.getAccountDisplayMeta = () => undefined;

    // 新的先返回，旧的后返回
    await act(async () => {
      second.resolve(newerAccounts);
    });
    await flush(6);
    expect(bodyText()).toContain('新快照账号');

    await act(async () => {
      first.resolve(olderAccounts);
    });
    await flush(6);
    expect(bodyText()).toContain('新快照账号');
    expect(bodyText()).not.toContain('旧快照账号');
  });

  it('7a. 重登隐藏 label 后不参与校验和提交；切换登录方式时清掉上一种方式的密钥', async () => {
    const base = createMockManageClient('default');
    const startedInputs: StartLoginInput[] = [];
    const customCaps = (await base.getCapabilities()).map((c) => {
      if (c.kind !== 'api') return c;
      return {
        ...c,
        loginMethods: [
          {
            id: 'method-a',
            authCode: 'none' as const,
            description: '测试登录说明',
            label: '方式 A',
            places: ['host' as const],
            needsApiKey: true,
            fields: [
              { name: 'label', label: '名称', type: 'text' as const, required: true },
              { name: 'apiKey', label: 'API 密钥', type: 'secret' as const, required: true },
            ],
          },
          {
            id: 'method-b',
            authCode: 'none' as const,
            label: '方式 B',
            places: ['host' as const],
            needsApiKey: true,
            fields: [
              { name: 'region', label: '区域', type: 'text' as const, required: false, advanced: true, hint: '测试区域提示' },
              { name: 'apiKey', label: '备用密钥', type: 'secret' as const, required: true },
            ],
          },
        ],
      };
    });
    const customAccounts = (await base.listAccounts()).map((a) => (
      a.kind === 'api' ? { ...a, capabilities: customCaps.find((c) => c.kind === 'api')! } : a
    ));

    const client: ManageClient = {
      ...base,
      getCapabilities: async () => customCaps,
      listAccounts: async () => customAccounts,
      startLogin: async (input) => {
        startedInputs.push(input);
        return {
          flowId: 'flow-api-relogin', stopping: false, authClass: 'api',
          kind: input.kind,
          family: 'claude',
          mode: 'relogin',
          route: input.route,
          targetAccountId: input.accountId ?? null,
          accountId: input.accountId ?? null,
          status: 'done',
          createdAt: 1,
          updatedAt: 1,
        };
      },
    };

    await mountWithClient(client);
    const apiTab = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((el) => el.textContent?.includes('API'))!;
    await act(async () => {
      apiTab.click();
    });
    await flush(6);

    // 打开 API 账号更多菜单点「重新登录」
    const moreBtn = document.querySelector<HTMLButtonElement>('[data-row="acc-api-1"] [aria-haspopup="menu"], .cz-am-row [aria-haspopup="menu"]')!;
    await act(async () => {
      moreBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flush(5);
    await pickMenuItem('重新登录');

    expect(bodyText()).toContain('测试登录说明');
    // 方式 A：label 已隐藏，只剩密钥输入；填密钥后切到方式 B 再切回方式 A -> 密钥必须已清空
    const secretA = document.querySelector<HTMLInputElement>('.cz-mg-login input[type="password"]')!;
    await act(async () => {
      setInputValue(secretA, 'sk-secret-a');
    });
    expect(secretA.value).toBe('sk-secret-a');

    const methodBBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
      .find((b) => b.textContent?.includes('方式 B'))!;
    await act(async () => {
      methodBBtn.click();
    });
    await flush(4);
    const advanced = document.querySelector<HTMLDetailsElement>('.cz-mg-login details')!;
    expect(advanced.open).toBe(false);
    expect(advanced.querySelector('summary')?.textContent).toBe('更多选项');
    advanced.querySelector('summary')!.click();
    expect(advanced.open).toBe(true);
    expect(advanced.textContent).toContain('测试区域提示');
    const methodABtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
      .find((b) => b.textContent?.includes('方式 A'))!;
    await act(async () => {
      methodABtn.click();
    });
    await flush(4);
    const secretAAfter = document.querySelector<HTMLInputElement>('.cz-mg-login input[type="password"]')!;
    expect(secretAAfter.value).toBe('');

    // 重填密钥后直接提交：尽管 label 在 schema 里 required: true，但重登隐藏了它，提交按钮必须可用且 payload 不带 label
    await act(async () => {
      setInputValue(secretAAfter, 'sk-secret-final');
    });
    const submitBtn = findButton('验证并保存')!;
    expect(submitBtn.disabled).toBe(false);
    await act(async () => {
      submitBtn.click();
    });
    await flush(6);

    expect(startedInputs).toHaveLength(1);
    expect(startedInputs[0]!.label).toBeUndefined();
    expect(startedInputs[0]!.apiKey).toBe('sk-secret-final');
  });

  it('7b. 流程明确 authCode=none 或服务端正在问 code 类问题时，不多出额外授权码框', async () => {
    const base = createMockManageClient('waiting');
    let mode: 'false' | 'code-prompt' = 'false';

    const client: ManageClient = {
      ...base,
      getLogin: async () => ({
        flowId: 'flow-code-check', stopping: false, authClass: 'oauth',
        kind: 'claude',
        family: 'claude',
        mode: 'add',
        route: { place: 'host' },
        targetAccountId: null,
        accountId: null,
        status: 'waiting',
        waiting: mode === 'false'
          ? { input: 'none', openIn: null, progress: '仅浏览器完成', url: 'https://auth.example.test/no-code', authCode: 'none' }
          : {
            progress: '请输入回调授权码',
            input: 'code', openIn: null, authCode: 'required',
            prompt: { id: 'p-code', kind: 'code', message: '粘贴回调里的授权码' },
          },
        createdAt: 1,
        updatedAt: 1,
      }),
    };

    await mountWithClient(client, { initialFlowId: 'flow-code-check' });
    // 以本次等待状态为准，不从类型推测。
    expect(bodyText()).toContain('仅浏览器完成');
    expect(bodyText()).not.toContain('授权码或回调网址');

    // 切到 prompt.kind === 'code'：只出现 prompt 自己的输入框，不再多出一个「授权码或回调网址」框
    mode = 'code-prompt';
    await mountWithClient(client, { initialFlowId: 'flow-code-check' });
    expect(bodyText()).toContain('粘贴回调里的授权码');
    expect(bodyText()).not.toContain('授权码或回调网址');
  });
});

describe('慢请求与刷新穿插', () => {
  /** 等授权码的流程，提交由用例放行，可随时推一次流程事件触发读取 */
  const slowSubmitClient = () => {
    const base = createMockManageClient('waiting-code');
    const submit = deferred<LoginFlowView>();
    const listeners = new Set<Parameters<ManageClient['subscribeLoginEvents']>[0]>();
    const state = { view: null as LoginFlowView | null };
    const client: ManageClient = {
      ...base,
      submitLoginCode: () => submit.promise,
      getLogin: async (id) => state.view ?? base.getLogin(id),
      subscribeLoginEvents: (fn) => {
        listeners.add(fn);
        return () => { listeners.delete(fn); };
      },
    };
    const push = async () => {
      const cur = (await client.getLogin(base.initialFlowId!))!;
      await act(async () => {
        for (const fn of listeners) {
          fn({
            flowId: cur.flowId, kind: cur.kind, family: cur.family, route: cur.route, mode: cur.mode,
            accountId: cur.accountId, status: cur.status, stopping: cur.stopping, hasWaitingPrompt: false, hasDuplicate: false,
            error: null, warning: null, updatedAt: cur.updatedAt,
          });
        }
      });
      await flush(6);
    };
    return { base, client, submit, push, state };
  };

  const submitCode = async () => {
    const input = document.querySelector<HTMLInputElement>('input[placeholder*="授权码"]')!;
    await setInputValue(input, 'AUTH-SLOW-2');
    await clickButton('提交');
  };

  it('提交授权码期间读取先返回，提交失败的原因仍要显示', async () => {
    const { base, client, submit, push } = slowSubmitClient();
    await mountWithClient(client, { initialFlowId: base.initialFlowId });
    await submitCode();
    await push();
    await act(async () => { submit.reject(new Error('授权码已过期')); });
    await flush(6);
    expect(bodyText()).toContain('授权码已过期');
  });

  it('提交过的授权码出现在成功提醒、等待期间读回的错误或列表里，都要隐藏', async () => {
    const secret = 'AUTH-SLOW-2';
    const { base, client, submit, push, state } = slowSubmitClient();
    const listLogins = client.listLogins;
    let listError: string | null = null;
    client.listLogins = async () => (await listLogins()).map((f) => ({ ...f, error: listError }));
    await mountWithClient(client, { initialFlowId: base.initialFlowId });
    await submitCode();
    const cur = (await base.getLogin(base.initialFlowId!))!;
    // 提交还没返回，事件先触发读取和列表刷新
    state.view = { ...cur, status: 'failed', waiting: undefined, error: `上游拒绝 ${secret}` };
    listError = `列表里也有 ${secret}`;
    await push();
    expect(bodyText()).toContain('上游拒绝 ［已隐藏］');
    expect(document.body.innerHTML).not.toContain(secret);
    // 成功视图的提醒
    const done: LoginFlowView = {
      ...cur, status: 'done', waiting: undefined, accountId: 'acc-new', error: null, warning: `清理失败 ${secret}`,
    };
    state.view = done;
    await act(async () => { submit.resolve(done); });
    await flush(6);
    expect(bodyText()).toContain('清理失败 ［已隐藏］');
    expect(document.body.innerHTML).not.toContain(secret);
  });

  it('提交过的授权码出现在下一步提问里要隐藏，登录地址、设备码和回答用的编号保持原样', async () => {
    const secret = 'AUTH-SLOW-2';
    const { base, client, submit, state } = slowSubmitClient();
    const answers: string[][] = [];
    client.submitLoginAnswer = async (...a) => { answers.push(a); return state.view!; };
    await mountWithClient(client, { initialFlowId: base.initialFlowId });
    await submitCode();
    const cur = (await base.getLogin(base.initialFlowId!))!;
    const ask = (prompt: NonNullable<NonNullable<LoginFlowView['waiting']>['prompt']>): LoginFlowView => ({
      ...cur, status: 'waiting', error: null, warning: null,
      waiting: { url: `https://example.test/?s=${secret}`, userCode: secret, input: 'none', openIn: null, authCode: 'none', prompt },
    });
    const select = ask({
      id: 'q1', kind: 'select', message: `请选择 ${secret}`,
      options: [{ id: secret, label: `选项 ${secret}`, description: `说明 ${secret}` }],
    });
    const text = ask({ id: 'q2', kind: 'text', message: '请输入', placeholder: `例如 ${secret}` });
    state.view = select;
    await act(async () => { submit.resolve(select); });
    await flush(6);
    const choice = document.querySelector<HTMLButtonElement>('.cz-adlg__choice')!;
    expect(choice.textContent).toBe('选项 ［已隐藏］说明 ［已隐藏］');
    expect(document.querySelector('.cz-adlg__choices')!.getAttribute('aria-label')).toBe('请选择 ［已隐藏］');
    expect(bodyText()).toContain(secret); // 设备码照常展示
    state.view = text;
    await act(async () => { choice.click(); });
    await flush(6);
    expect(answers.at(-1)).toContain(secret);
    expect(document.querySelector('input[placeholder="例如 ［已隐藏］"]')).toBeTruthy();
  });

  it('重复账号的邮箱提示带出提交过的授权码也要隐藏，正常邮箱照常显示', async () => {
    const secret = 'AUTH-SLOW-2';
    const { base, client, submit, state } = slowSubmitClient();
    await mountWithClient(client, { initialFlowId: base.initialFlowId });
    await submitCode();
    const cur = (await base.getLogin(base.initialFlowId!))!;
    const view: LoginFlowView = {
      ...cur, status: 'duplicate', waiting: undefined, error: null, warning: null,
      duplicate: { existingAccountId: 'acc-x', existingPlace: 'host', message: '已有同一账号', emailHint: `u***@example.test ${secret}` },
    };
    state.view = view;
    await act(async () => { submit.resolve(view); });
    await flush(6);
    expect(bodyText()).toContain('u***@example.test ［已隐藏］');
    expect(document.body.innerHTML).not.toContain(secret);
  });

  it('敏感值的各种编码写法都会隐藏', () => {
    const secret = ' a+b/c d"e(f)中 ';
    const value = secret.trim();
    const form = new URLSearchParams([['v', value]]).toString().slice(2);
    for (const text of [
      secret, value, encodeURIComponent(value), encodeURIComponent(value).toLowerCase(),
      encodeURI(value), form, form.replace(/\+/g, '%20'), JSON.stringify(value).slice(1, -1),
    ]) {
      expect(sanitizeErrorText(`失败：${text}。`, [secret])).toBe('失败：［已隐藏］。');
    }
    expect(sanitizeErrorText('验证失败：abc 无效', [' abc '])).toBe('验证失败：abc 无效');
  });

  it('提交成功的结果被更晚发出的旧读取挡下时，再读一次最新状态', async () => {
    const { base, client, submit, push, state } = slowSubmitClient();
    await mountWithClient(client, { initialFlowId: base.initialFlowId });
    await submitCode();
    await push();
    const done: LoginFlowView = {
      ...(await base.getLogin(base.initialFlowId!))!,
      status: 'done',
      waiting: undefined,
      accountId: 'acc-new',
    };
    state.view = done;
    await act(async () => { submit.resolve(done); });
    await flush(6);
    expect(bodyText()).toContain('已添加到账号列表');
  });

  it('列表刷新不得把用户切走的账号类型拉回初始账号', async () => {
    const base = createMockManageClient('default');
    let refresh = () => {};
    const client: ManageClient = {
      ...base,
      subscribeState: (fn) => {
        refresh = fn;
        return () => {};
      },
    };
    await mountWithClient(client, { initialAccount: 'acc-claude-err' });
    expect(document.querySelector('[data-row="acc-claude-err"]')).toBeTruthy();
    const codex = queryAll('.cz-mg [role="tab"], .cz-mg button').find((b) => b.textContent?.startsWith('Codex'))!;
    await act(async () => { codex.click(); });
    await flush(4);
    expect(document.querySelector('[data-row="acc-claude-err"]')).toBeNull();
    await act(async () => { refresh(); });
    await flush(6);
    expect(document.querySelector('[data-row="acc-claude-err"]')).toBeNull();
  });

  it('取消失败的原因不混进当时打开的新增窗口，关窗后在账号页显示', async () => {
    const pendingCancel = deferred<LoginFlowView>();
    const client: ManageClient = { ...createMockManageClient('resume'), cancelLogin: () => pendingCancel.promise };
    await mountWithClient(client);
    await clickButton('放弃');
    await openMenu('新增账号');
    await pickMenuItem('本机');
    expect(document.querySelector('.cz-mg-login')).toBeTruthy();
    await act(async () => { pendingCancel.reject(new Error('取消请求超时')); });
    await flush(6);
    expect(bodyText()).not.toContain('取消请求超时');
    await clickButton('取消');
    await flush(6);
    expect(bodyText()).toContain('取消请求超时');
  });
});

describe('返工 3：窗口与流程归属、脱敏、能力约束、列表失败与跨位置登录', () => {
  it('r3-2. 旧直接重登请求晚到不得抢走新打开的新增草稿，旧流程留列表可继续登录', async () => {
    const base = createMockManageClient('default');
    const pendingRelogin = deferred<LoginFlowView>();
    const lateFlow: LoginFlowView = {
      flowId: 'flow-late-relogin', stopping: false, authClass: 'oauth',
      kind: 'claude',
      family: 'claude',
      mode: 'relogin',
      route: { place: 'host' },
      targetAccountId: 'acc-claude-relogin',
      accountId: null,
      status: 'waiting',
      waiting: { authCode: 'none', input: 'none', openIn: null, progress: 'LATE_RELOGIN_PROGRESS', url: 'https://auth.example.test/late' },
      createdAt: 1,
      updatedAt: 1,
    };
    let listed: LoginFlowView[] = [];
    const client: ManageClient = {
      ...base,
      startLogin: () => pendingRelogin.promise,
      listLogins: async () => listed.map((f) => ({
        flowId: f.flowId,
        kind: f.kind,
        family: f.family,
        route: f.route,
        mode: f.mode,
        targetAccountId: f.targetAccountId,
        accountId: f.accountId,
        status: f.status,
        stopping: f.stopping, hasWaitingPrompt: false,
        hasDuplicate: false, mine: true,
        createdAt: f.createdAt,
        updatedAt: f.updatedAt,
      })),
      getLogin: async (id) => listed.find((f) => f.flowId === id) ?? null,
    };

    await mountWithClient(client);
    // 先点直接重登（不弹草稿，直接发 startLogin）
    const reloginBtn = queryAll('[data-row="acc-claude-relogin"] button').find((b) => b.textContent?.trim() === '重新登录')!;
    await act(async () => { reloginBtn.click(); });
    await flush(4);

    // 未返回前用户点「新增账号 -> 本机」打开草稿弹窗
    await openMenu('新增账号');
    await pickMenuItem('本机');
    expect(bodyText()).toContain('开始登录');

    // 旧重登请求晚到返回：草稿弹窗必须保留，不能被旧重登抢走
    listed = [lateFlow];
    await act(async () => { pendingRelogin.resolve(lateFlow); });
    await flush(6);
    expect(bodyText()).toContain('开始登录');
    expect(bodyText()).not.toContain('LATE_RELOGIN_PROGRESS');

    // 关掉新增草稿后，旧重登流程留在后台列表，点「继续登录」能接回
    await clickButton('取消');
    expect(bodyText()).toContain('继续登录');
    await clickButton('继续登录');
    expect(bodyText()).toContain('LATE_RELOGIN_PROGRESS');
  });

  it('r3-3. 同一流程关窗再接回后，旧操作的失败不写进新窗口，旧操作成功也不直接覆盖新窗口', async () => {
    const codeClient = createMockManageClient('waiting-code');
    const codeFlowId = codeClient.initialFlowId!;
    const pFail = deferred<LoginFlowView>();
    codeClient.submitLoginCode = () => pFail.promise;
    await mountWithClient(codeClient, { initialKind: 'codex', initialFlowId: codeFlowId });

    const codeInput = queryAll('.cz-mg-login input').at(-1) as HTMLInputElement;
    await setInputValue(codeInput, 'CODE-OLD-OP');
    await act(async () => {
      queryAll('.cz-mg-login button[type="submit"]').at(-1)!.click();
    });
    await flush(3);

    // 关窗再重新接回同一流程
    await clickButton('在后台继续');
    await clickButton('继续登录');

    // 旧提交失败晚到：不得写进新打开的窗口
    await act(async () => { pFail.reject(new Error('OLD_WINDOW_ERROR')); });
    await flush(6);
    expect(bodyText()).not.toContain('OLD_WINDOW_ERROR');

    // 验证旧操作成功晚到：只触发新窗口重新读取，不直接把旧结果覆盖到新窗口
    const codeClient2 = createMockManageClient('waiting-code');
    const codeFlowId2 = codeClient2.initialFlowId!;
    const pOk = deferred<LoginFlowView>();
    const latestServerView: LoginFlowView = {
      ...(await codeClient2.getLogin(codeFlowId2))!,
      waiting: { input: 'code', openIn: null, progress: 'SERVER_LATEST_PROGRESS', authCode: 'required' },
    };
    let reads = 0;
    codeClient2.getLogin = async () => {
      reads += 1;
      return { ...latestServerView };
    };
    codeClient2.submitLoginCode = () => pOk.promise;
    await mountWithClient(codeClient2, { initialKind: 'codex', initialFlowId: codeFlowId2 });
    const input2 = queryAll('.cz-mg-login input').at(-1) as HTMLInputElement;
    await setInputValue(input2, 'CODE-OLD-OK');
    await act(async () => {
      queryAll('.cz-mg-login button[type="submit"]').at(-1)!.click();
    });
    await flush(3);
    await clickButton('在后台继续');
    await clickButton('继续登录');
    const readsBeforeResolve = reads;
    await act(async () => {
      pOk.resolve({
        ...latestServerView,
        waiting: { input: 'code', openIn: null, progress: 'STALE_OP_RESULT', authCode: 'required' },
      });
    });
    await flush(6);
    expect(reads).toBeGreaterThan(readsBeforeResolve);
    expect(bodyText()).toContain('SERVER_LATEST_PROGRESS');
    expect(bodyText()).not.toContain('STALE_OP_RESULT');
  });

  it('r3-4. 忙碌提示不论上一个是新增草稿还是直接重登，结束后都消失且不误清其他提示', async () => {
    for (const fromDraft of [false, true]) {
      const client = await mountDialog('default');
      const p = deferred<LoginFlowView>();
      client.startLogin = () => p.promise;

      const triggerRelogin = async () => {
        const btn = queryAll('[data-row="acc-claude-relogin"] button').find((b) => b.textContent?.trim() === '重新登录')!;
        await act(async () => { btn.click(); });
        await flush(5);
      };

      if (fromDraft) {
        await openMenu('新增账号');
        await pickMenuItem('本机');
        await clickButton('开始登录');
        await clickButton('先关窗口');
      } else {
        await triggerRelogin();
      }
      // 再次点直接重登触发忙碌提示
      await triggerRelogin();
      expect(bodyText()).toContain('上一个登录操作还没完成');

      // 上一个操作结束后，忙碌提示必须消失
      await act(async () => {
        p.resolve({
          flowId: `flow-busy-${fromDraft ? 'draft' : 'direct'}`, stopping: false, authClass: 'oauth',
          kind: 'claude',
          family: 'claude',
          mode: fromDraft ? 'add' : 'relogin',
          route: { place: 'host' },
          targetAccountId: fromDraft ? null : 'acc-claude-relogin',
          accountId: null,
          status: 'waiting',
          waiting: { input: 'none', openIn: null, authCode: 'none', progress: '等待中' },
          createdAt: 1,
          updatedAt: 1,
        });
      });
      await flush(6);
      if (!fromDraft) await clickButton('在后台继续');
      expect(bodyText()).not.toContain('上一个登录操作还没完成');
    }
  });

  it('r3-5. 取消流程 A 时，流程 B 的取消按钮不受影响保持可用', async () => {
    const client = await mountDialog('default');
    const pendingCancelA = deferred<Pick<LoginFlowView, 'status'>>();
    let flowA!: LoginFlowView;
    await act(async () => {
      flowA = await client.startLogin({ kind: 'claude', route: { place: 'host' } });
      await client.startLogin({ kind: 'claude', route: { place: 'host' } });
    });
    await flush(6);

    const origCancel = client.cancelLogin.bind(client);
    client.cancelLogin = (id) => (id === flowA.flowId ? pendingCancelA.promise : origCancel(id));

    // 在账号页点第一个「放弃」（取消流程 A）
    const giveUps = queryAll('.cz-mg-pending button').filter((b) => b.textContent?.trim() === '放弃');
    expect(giveUps.length).toBeGreaterThanOrEqual(2);
    await act(async () => { giveUps[0]!.click(); });
    await flush(4);

    // 点另一条未在取消中的「继续登录」（打开流程 B）
    const resumeB = queryAll('.cz-mg-pending button').find((b) => b.textContent?.trim() === '继续登录' && !(b as HTMLButtonElement).disabled)!;
    await act(async () => { resumeB.click(); });
    await flush(6);

    // 流程 B 弹窗内的「取消登录」按钮必须保持可用
    const cancelBtnB = findButton('取消登录');
    expect(cancelBtnB.disabled).toBe(false);

    await act(async () => { pendingCancelA.resolve({ status: 'failed' }); });
    await flush(4);
  });

  it('r3-6. 错误文字脱敏：替换授权码/密钥（含首尾空白与 URL 编码），少于 4 字符不替换', async () => {
    const client = await mountDialog('waiting-code');
    client.submitLoginCode = async (_id, code) => {
      throw new Error(`验证失败 raw=${code} enc=${encodeURIComponent(code)}`);
    };
    const input = queryAll('.cz-mg-login input').at(-1) as HTMLInputElement;
    await setInputValue(input, '  SECRET/TOKEN+99  ');
    await act(async () => {
      queryAll('.cz-mg-login button[type="submit"]').at(-1)!.click();
    });
    await flush(6);
    expect(bodyText()).toContain('［已隐藏］');
    expect(bodyText()).not.toContain('SECRET/TOKEN+99');
    expect(bodyText()).not.toContain(encodeURIComponent('SECRET/TOKEN+99'));

    // 少于 4 个字符的值不替换，避免把正常错误句打碎
    client.submitLoginCode = async () => {
      throw new Error('验证失败：abc 无效');
    };
    await setInputValue(input, 'abc');
    await act(async () => {
      queryAll('.cz-mg-login button[type="submit"]').at(-1)!.click();
    });
    await flush(6);
    expect(bodyText()).toContain('abc');

    // 启动草稿时的 secret 字段（按字段声明 type=secret，不按类型）同样脱敏
    const apiClient = await mountDialog('default', undefined, { initialKind: 'api' });
    apiClient.startLogin = async (inp) => {
      throw new Error(`上游拒绝密钥 ${inp.apiKey}`);
    };
    await openMenu('新增账号');
    await pickMenuItem('本机');
    const pwInput = document.querySelector<HTMLInputElement>('.cz-mg-login input[type="password"]')!;
    await setInputValue(pwInput, 'sk-sensitive-demo-7788');
    await clickButton('验证并添加');
    expect(bodyText()).toContain('［已隐藏］');
    expect(bodyText()).not.toContain('sk-sensitive-demo-7788');
  });

  it('r3-7. 能力约束：动作按位置过滤、supportsQuota=false 不显额度、supportsTest=false 节点出错无重试、带参动作不显示', async () => {
    await mountDialog('default', {
      capabilitiesOverride: {
        claude: {
          supportsTest: false,
          supportsQuota: false,
          supportsRelogin: false,
          actions: [
            { name: 'service-start', label: '仅虚拟机动作', places: ['vm'] },
            { name: 'reset-probe', label: '全位置无参动作' },
            { name: 'model-map', label: '需要参数的动作' },
          ],
        },
      },
    });
    // supportsQuota=false：默认主号不得渲染额度进度条
    expect(queryAll('[data-row="default"] [role="progressbar"]').length).toBe(0);
    // supportsTest=false：节点出错账号不显示「重试」按钮，仍保留「换节点」
    const errRow = document.querySelector('[data-row="acc-claude-err"]')!;
    expect(errRow.textContent).not.toContain('重试');
    expect(errRow.closest('.cz-mg-row-wrap')?.textContent).toContain('选择位置和出口');

    // 本机账号菜单：不显示 places=['vm'] 的动作，也不显示需要参数的 model-map，但显示无参全位置动作
    const hostMore = document.querySelector<HTMLElement>('[data-row="default"] button[title="更多操作"]')!;
    await openMenu(hostMore.getAttribute('aria-label')!);
    const menuTexts = queryAll('[role="menuitem"]').map((m) => m.textContent?.trim() ?? '');
    expect(menuTexts.some((t) => t.includes('仅虚拟机动作'))).toBe(false);
    expect(menuTexts.some((t) => t.includes('需要参数的动作'))).toBe(false);
    expect(menuTexts.some((t) => t.includes('全位置无参动作'))).toBe(true);
  });

  it('r3-8. 登录列表首次读取失败展示原因与重试，成功后消失；后续刷新失败保留旧列表并提示', async () => {
    const client = createMockManageClient('resume');
    const origList = client.listLogins.bind(client);
    let failMode = true;
    client.listLogins = async () => {
      if (failMode) throw new Error('LIST_INIT_FAILED');
      return origList();
    };

    await mountWithClient(client);
    expect(bodyText()).toContain('LIST_INIT_FAILED');

    // 点重试成功后错误消失且看到进行中的登录
    failMode = false;
    const retryBtn = document.querySelector<HTMLButtonElement>('.cz-mg-notice--row button')!;
    expect(retryBtn).toBeTruthy();
    await act(async () => { retryBtn.click(); });
    await flush(6);
    expect(bodyText()).not.toContain('LIST_INIT_FAILED');
    expect(bodyText()).toContain('继续登录');

    // 后续刷新失败：保留旧列表不清空，同时提示失败
    const realFlowId = (await origList())[0]!.flowId;
    failMode = true;
    await act(async () => {
      client.pushFlowUpdate(realFlowId, { status: 'waiting' });
    });
    await flush(6);
    expect(bodyText()).toContain('LIST_INIT_FAILED');
    expect(bodyText()).toContain('继续登录');
  });

  it('r3-9. 假数据跨位置切换走目标处登录：覆盖成功、失败、取消、中途遇重复', async () => {
    // 1) 成功：确认换位置后进入 waiting（原账号仍在本机），授权完成后才变为虚拟机
    const cOk = await mountDialog('default');
    const openDefaultRoute = async () => {
      await expandAccount();
      const btn = queryAll('[data-row="default"] button.cz-mg-net')[0]!;
      await act(async () => { btn.click(); });
      await flush(5);
    };
    await openDefaultRoute();
    await openMenu('改连接方式');
    await pickMenuItem('测试机 A');
    await pickMenuItem('日本东京');
    await clickButton('继续换位置');
    // 刚启动换位置登录时，原账号必须仍在本机
    expect(cOk.getSnapshot().accounts.find((a) => a.id === 'default')?.place).toBe('host');
    expect(bodyText()).toContain('迁移');
    await clickButton('测试模拟授权完成');
    expect(cOk.getSnapshot().accounts.find((a) => a.id === 'default')?.place).toBe('vm');

    // 2) 失败：原账号不变
    const cFail = createMockManageClient('default');
    const resFail = await cFail.setRoute('claude', 'default', { place: 'vm', via: 'node', nodeId: 'node-jp' });
    expect(resFail.status).toBe('login-started');
    if (resFail.status === 'login-started') {
      cFail.simulateAuthorize(resFail.flow.flowId, { fail: '授权被拒' });
    }
    expect(cFail.getSnapshot().accounts.find((a) => a.id === 'default')?.place).toBe('host');

    // 3) 取消：原账号不变
    const cCancel = createMockManageClient('default');
    const resCancel = await cCancel.setRoute('claude', 'default', { place: 'vm', via: 'node', nodeId: 'node-jp' });
    expect(resCancel.status).toBe('login-started');
    if (resCancel.status === 'login-started') {
      await cCancel.cancelLogin(resCancel.flow.flowId);
    }
    expect(cCancel.getSnapshot().accounts.find((a) => a.id === 'default')?.place).toBe('host');

    // 4) 中途目标处新出现同一账号：停在重复确认，选放弃原账号不变
    const cDup = createMockManageClient('default', {
      relocateMidwayDuplicateMap: {
        default: { existingAccountId: 'acc-claude-vm', existingPlace: 'vm', emailHint: 'd***@example.test' },
      },
    });
    const resDup = await cDup.setRoute('claude', 'default', { place: 'vm', via: 'node', nodeId: 'node-jp' });
    expect(resDup.status).toBe('login-started');
    if (resDup.status === 'login-started') {
      const afterAuth = cDup.simulateAuthorize(resDup.flow.flowId);
      expect(afterAuth?.status).toBe('duplicate');
      expect(cDup.getSnapshot().accounts.find((a) => a.id === 'default')?.place).toBe('host');
      await cDup.resolveDuplicate(resDup.flow.flowId, 'discard');
      expect(cDup.getSnapshot().accounts.find((a) => a.id === 'default')?.place).toBe('host');
    }
  });
});
