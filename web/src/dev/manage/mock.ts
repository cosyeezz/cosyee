import { groupOf } from '../accountSnapshotMock';
// 统一配置页假实现：实现 ManageClient 接口，覆盖全部登录流程状态、换位置遇重复、已有流程、节点不通与各种失败。
// 仅用于本地预览与单元测试；不包含任何真实邮箱、密钥或真实账号，也不做按引擎名的分支判断。
import {
  ACCOUNT_KIND_FAMILY,
  ACCOUNT_KINDS,
  type AccountSnapshot,
  type AccountActionName,
  type AccountActionPayloadMap,
  type AccountCapabilities,
  type AccountKind,
  type AccountPlace,
  type AccountRemovalCheck,
  type AccountTestResult,
  type DelegateAccountGroup,
  type EngineVmStatus,
  type LoginFlowEvent,
  type LoginFlowStatus,
  type LoginFlowSummary,
  type LoginFlowView,
  type ManagedAccountView,
  type Route,
  type RouteChangeOptions,
  type RouteChangeResult,
  type StartLoginInput,
  type TopologyChange,
  type TopologyNode,
  type TopologySubscription,
} from '@cosyee/shared';
import { accountDisplayMeta, accountDisplayName, LoginInProgressError, type ManageClient } from '../../ui/manage/client';
import { effectiveRoute, kindTitle } from '../../ui/manage/logic';
import type { AccountDisplayMeta, ManageEnvironment } from '../../ui/manage/types';

export type MockScene =
  | 'default'
  | 'empty'
  | 'resume'
  | 'stress'
  | 'list-error'
  | 'relocate-waiting'
  | 'relocate-duplicate'
  | 'quota-75'
  | 'quota-90'
  | 'quota-rejected'
  | 'need-vm'
  | 'installing'
  | 'install-failed'
  | 'restart'
  | 'preparing'
  | 'node-down'
  | 'waiting'
  | 'login-stopping'
  | 'waiting-code'
  | 'waiting-prompt'
  | 'duplicate'
  | 'done'
  | 'done-warning'
  | 'failed';

export interface MockManageOptions {
  snapshot?: AccountSnapshot;
  /** 覆盖部分类型的能力声明（用于测试只支持一处、不可重登、不可挪默认账号等） */
  capabilitiesOverride?: Partial<Record<AccountKind, Partial<AccountCapabilities>>>;
  /** 是否返回空能力列表 */
  emptyCapabilities?: boolean;
  /** 模拟换位置遇到目标处已有同账号重复：key 为 accountId */
  relocateDuplicateMap?: Record<string, { existingAccountId: string; existingPlace: AccountPlace }>;
  /** 模拟换位置目标处有以前登录可直接恢复：key 为 accountId */
  relocateRestorableMap?: Record<string, { existingAccountId: string }>;
  /** 模拟换位置登录中途目标处新出现同账号重复：key 为 accountId */
  relocateMidwayDuplicateMap?: Record<string, { existingAccountId: string; existingPlace: AccountPlace; emailHint?: string }>;
  /** 模拟正在运行任务的账号（阻止删除和换位置） */
  runningAccountIds?: string[];
  /** 强制 startLogin 进入的流程状态 */
  forceStartStatus?: LoginFlowStatus;
  /** 强制 startLogin 抛出普通错误 */
  forceStartError?: string;
  /** 强制 setRoute 抛出错误 */
  forceSetRouteError?: string;
  /** 强制 removeAccount 抛出错误 */
  forceRemoveError?: string;
  /** 强制 listLogins 抛出错误 */
  forceListLoginsError?: string;
  /** 是否初始虚拟机未安装 */
  vmMissing?: boolean;
  /** 模拟无法连通的节点 ID 列表 */
  nodeDownIds?: string[];
}

export interface MockManageClient extends ManageClient {
  /** 当前场景打开时建议直接展开的流程 ID */
  readonly initialFlowId: string | null;
  /** 模拟浏览器端完成授权或进入重复/失败态 */
  simulateAuthorize(
    flowId: string,
    opts?: { duplicate?: boolean; warning?: string; fail?: string },
  ): LoginFlowView | null;
  /** 模拟虚拟机安装完成或失败 */
  simulateVmInstallResult(flowId: string, result: 'ready' | 'restart' | 'failed'): LoginFlowView | null;
  /** 直接推送一条流程变更事件（用于测试 SSE/事件响应） */
  pushFlowUpdate(flowId: string, patch: Partial<LoginFlowView>): LoginFlowView | null;
  /** 读取内部状态快照供断言 */
  getSnapshot(): {
    accounts: ManagedAccountView[];
    flows: LoginFlowView[];
    nodes: TopologyNode[];
    vm: EngineVmStatus;
  };
}

/** 8 种账号的默认能力声明（严格对齐 tasks/8a1-结果.md 与 server/src/accounts/adapters/*.ts） */
export const DEFAULT_CAPABILITIES: Record<AccountKind, AccountCapabilities> = {
  claude: {
    kind: 'claude',
    family: 'claude',
    places: ['host', 'vm'],
    canMoveLocalDefault: true,
    loginMethods: [
      {
        id: 'oauth',
        label: '浏览器登录',
        authCode: 'optional',
        places: ['host', 'vm'],
        fields: [
          { name: 'label', label: '备注名', type: 'text', required: false },
        ],
      },
    ],
    supportsQuota: true,
    supportsRelogin: true,
    supportsTest: true,
    supportsModels: true,
    actions: [
      { name: 'reset-probe', label: '重置探测缓存' },
    ],
  },
  api: {
    kind: 'api',
    family: 'claude',
    places: ['host', 'vm'],
    canMoveLocalDefault: false,
    loginMethods: [
      {
        id: 'apiKey',
        label: '接口密钥',
        authCode: 'none',
        places: ['host', 'vm'],
        needsApiKey: true,
        fields: [
          { name: 'apiKey', label: 'API Key', type: 'secret', required: true, placeholder: 'sk-demo-...' },
          { name: 'baseUrl', label: '接口地址', type: 'url', required: false, placeholder: 'https://api.example.test' },
          { name: 'authType', label: '认证头类型', type: 'select', required: false, defaultValue: 'apiKey', options: [
            { value: 'apiKey', label: 'x-api-key（官方接口）' },
            { value: 'authToken', label: 'Bearer（多数兼容服务）' },
          ] },
          { name: 'label', label: '备注名', type: 'text', required: false },
          { name: 'tag', label: '分组标签', type: 'text', required: false },
          { name: 'models', label: '模型映射', type: 'json', required: false },
        ],
      },
    ],
    supportsQuota: false,
    supportsRelogin: true,
    supportsTest: true,
    supportsModels: true,
    actions: [{ name: 'model-map', label: '模型映射配置' }],
  },
  kiro: {
    kind: 'kiro',
    family: 'claude',
    places: ['host', 'vm'],
    canMoveLocalDefault: false,
    loginMethods: [
      {
        id: 'google',
        authCode: 'none',
        description: '不同登录方式的身份与套餐不共享。',
        label: 'Google 登录',
        places: ['host', 'vm'],
        fields: [{ name: 'label', label: '备注名', type: 'text', required: false }],
      },
      {
        id: 'github',
        authCode: 'none',
        description: '不同登录方式的身份与套餐不共享。',
        label: 'GitHub 登录',
        places: ['host', 'vm'],
        fields: [{ name: 'label', label: '备注名', type: 'text', required: false }],
      },
      {
        id: 'builderId',
        authCode: 'none',
        label: 'AWS Builder ID',
        places: ['host', 'vm'],
        fields: [
          { name: 'region', label: '区域', type: 'text', required: false, places: ['host'], defaultValue: 'us-east-1' },
          { name: 'label', label: '备注名', type: 'text', required: false },
        ],
      },
      {
        id: 'idc',
        authCode: 'none',
        label: 'AWS IAM Identity Center',
        places: ['host', 'vm'],
        fields: [
          { name: 'startUrl', label: 'Start URL', type: 'url', required: true },
          { name: 'region', label: '区域', type: 'text', required: false, defaultValue: 'us-east-1' },
          { name: 'label', label: '备注名', type: 'text', required: false },
        ],
      },
      {
        id: 'kiroIde',
        authCode: 'none',
        label: '导入 Kiro IDE 本机登录',
        places: ['host'],
        fields: [{ name: 'label', label: '备注名', type: 'text', required: false }],
      },
      {
        id: 'kiroCli',
        authCode: 'none',
        label: '导入 Kiro CLI 本机登录',
        places: ['host'],
        fields: [{ name: 'label', label: '备注名', type: 'text', required: false }],
      },
      {
        id: 'apiKey',
        authCode: 'none',
        label: 'API Key',
        places: ['host'],
        needsApiKey: true,
        fields: [
          { name: 'apiKey', label: 'API Key', type: 'secret', required: true },
          { name: 'label', label: '备注名', type: 'text', required: false },
        ],
      },
    ],
    supportsQuota: true,
    supportsRelogin: true,
    supportsTest: true,
    supportsModels: true,
    actions: [
      { name: 'service-status', label: '查看代理服务状态' },
      { name: 'service-start', label: '启动代理服务' },
      { name: 'service-stop', label: '停止代理服务' },
    ],
  },
  agy: {
    kind: 'agy',
    family: 'agy',
    places: ['host', 'vm'],
    canMoveLocalDefault: false,
    loginMethods: [
      {
        id: 'oauth',
        label: '浏览器登录',
        places: ['host', 'vm'],
        authCode: 'required',
        fields: [{ name: 'label', label: '备注名', type: 'text', required: false }],
      },
    ],
    supportsQuota: true,
    supportsRelogin: true,
    supportsTest: true,
    supportsModels: true,
    actions: [{ name: 'reset-probe', label: '重置探测缓存' }],
  },
  codex: {
    kind: 'codex',
    family: 'codex',
    places: ['host'],
    vmUnavailableReason: '此类型当前仅支持在本机运行',
    canMoveLocalDefault: true,
    loginMethods: [
      {
        id: 'chatgpt',
        authCode: 'none',
        description: '请在运行服务的电脑上打开浏览器，远程访问建议用设备码。',
        label: 'ChatGPT 浏览器登录',
        places: ['host'],
        fields: [{ name: 'label', label: '备注名', type: 'text', required: false }],
      },
      {
        id: 'deviceAuth',
        authCode: 'none',
        description: '若未开启设备码登录，请在 ChatGPT 设置 → 安全 中开启。',
        label: '设备码登录',
        places: ['host'],
        fields: [{ name: 'label', label: '备注名', type: 'text', required: false }],
      },
      {
        id: 'apiKey',
        authCode: 'none',
        label: 'API Key',
        places: ['host'],
        needsApiKey: true,
        fields: [
          { name: 'apiKey', label: 'API Key', type: 'secret', required: true },
          { name: 'label', label: '备注名', type: 'text', required: false },
        ],
      },
    ],
    supportsQuota: true,
    supportsRelogin: true,
    supportsTest: true,
    supportsModels: true,
    actions: [{ name: 'reset-probe', label: '重置探测缓存' }],
  },
  pi: {
    kind: 'pi',
    family: 'pi',
    places: ['host'],
    vmUnavailableReason: '此类型当前仅支持在本机运行',
    canMoveLocalDefault: false,
    loginMethods: [
      {
        id: 'oauth',
        label: 'OAuth 登录',
        authCode: 'none',
        places: ['host'],
        fields: [
          { name: 'provider', label: '服务商', type: 'text', required: true },
          { name: 'label', label: '备注名', type: 'text', required: false },
        ],
      },
      {
        id: 'apiKey',
        label: '接口密钥',
        authCode: 'none',
        places: ['host'],
        needsApiKey: true,
        fields: [
          { name: 'provider', label: '服务商', type: 'text', required: true },
          { name: 'apiKey', label: 'API Key', type: 'secret', required: true },
          { name: 'label', label: '备注名', type: 'text', required: false },
        ],
      },
      {
        id: 'custom',
        authCode: 'none',
        description: '模型留空时，新增会自动读取模型列表，重登会沿用原范围。',
        label: '自定义兼容接口',
        places: ['host'],
        needsApiKey: true,
        fields: [
          { name: 'baseUrl', label: '接口地址', type: 'url', required: true },
          { name: 'apiKey', label: 'API Key', type: 'secret', required: true },
          { name: 'models', label: '模型列表', type: 'json', required: false },
          { name: 'label', label: '备注名', type: 'text', required: false },
        ],
      },
    ],
    supportsQuota: false,
    supportsRelogin: true,
    supportsTest: true,
    supportsModels: true,
    actions: [{ name: 'manage-models', label: '管理模型列表' }],
  },
  codebuddy: {
    kind: 'codebuddy',
    family: 'codebuddy',
    places: ['host', 'vm'],
    canMoveLocalDefault: false,
    loginMethods: [
      {
        id: 'browser',
        authCode: 'none',
        label: '浏览器登录',
        places: ['host', 'vm'],
        fields: [{ name: 'label', label: '备注名', type: 'text', required: false }],
      },
      {
        id: 'importLocal',
        authCode: 'none',
        description: '复制本机登录状态，重新登录成功后会覆盖原凭据。',
        label: '导入本机登录',
        places: ['host'],
        fields: [{ name: 'label', label: '备注名', type: 'text', required: false }],
      },
    ],
    supportsQuota: true,
    supportsRelogin: true,
    supportsTest: true,
    supportsModels: true,
    actions: [{ name: 'create-main', label: '绑定到主账号', places: ['host'] }],
  },
  dsh: {
    kind: 'dsh',
    family: 'dsh',
    places: ['host'],
    vmUnavailableReason: '此类型当前仅支持在本机运行',
    canMoveLocalDefault: false,
    loginMethods: [
      {
        id: 'account',
        authCode: 'none',
        label: '浏览器登录',
        places: ['host'],
        fields: [{ name: 'label', label: '备注名', type: 'text', required: false }],
      },
      {
        id: 'apiKey',
        authCode: 'none',
        label: 'API Key',
        places: ['host'],
        needsApiKey: true,
        fields: [
          { name: 'apiKey', label: 'API Key', type: 'secret', required: true },
          { name: 'baseUrl', label: '接口地址', type: 'url', required: false, advanced: true, hint: '自定义地址不校验密钥，也不查询余额。' },
          { name: 'label', label: '备注名', type: 'text', required: false },
        ],
      },
    ],
    supportsQuota: true,
    supportsRelogin: true,
    supportsTest: true,
    supportsModels: true,
    actions: [],
  },
};

function makeInitialNodes(): TopologyNode[] {
  return [
    { id: 'node-jp', name: '日本东京', protocol: 'vless', address: 'jp.node.example.test:443', source: 'subscription', subscriptionId: 'sub-demo', region: 'JP', state: 'ok', latencyMs: 68 },
    { id: 'node-us', name: '美国西岸', protocol: 'trojan', address: 'us.node.example.test:443', source: 'subscription', subscriptionId: 'sub-demo', region: 'US', state: 'ok', latencyMs: 142 },
    { id: 'node-sg', name: '新加坡节点', protocol: 'vless', address: 'sg.node.example.test:443', source: 'manual', region: 'SG', state: 'failed', error: '连接超时' },
  ];
}

function makeInitialSubs(): TopologySubscription[] {
  return [
    { id: 'sub-demo', name: '示例线路订阅', nodeCount: 2, updatedAt: Date.now() - 3600_000 },
  ];
}

function makeInitialAccounts(
  getCapFor: (kind: AccountKind) => AccountCapabilities,
): { accounts: ManagedAccountView[]; meta: Record<string, AccountDisplayMeta> } {
  const accounts: Omit<ManagedAccountView, 'reloginProblem' | 'authClass'>[] = [
    {
      id: 'default',
      family: 'claude',
      kind: 'claude',
      label: '默认主号',
      place: 'host',
      route: { place: 'host' },
      disabled: false,
      loggedIn: true,
      isDefault: true,
      delegateDefaults: ['claude'],
      displayGroup: null,
      maxRuns: null,
      shown: true,
      movedTo: null,
      capabilities: getCapFor('claude'),
    },
    {
      id: 'acc-claude-vm',
      family: 'claude',
      kind: 'claude',
      label: '工作副号',
      place: 'vm',
      route: { place: 'vm', vmId: 'vm-dev', via: 'node', nodeId: 'node-jp' },
      disabled: false,
      loggedIn: true,
      isDefault: false,
      delegateDefaults: [],
      displayGroup: '工作组',
      maxRuns: null,
      shown: true,
      movedTo: null,
      capabilities: getCapFor('claude'),
    },
    {
      id: 'acc-claude-err',
      family: 'claude',
      kind: 'claude',
      label: '节点超时号',
      place: 'vm',
      route: { place: 'vm', vmId: 'vm-dev', via: 'node', nodeId: 'node-sg' },
      routeProblem: '节点「新加坡节点」连接超时',
      disabled: false,
      loggedIn: false,
      isDefault: false,
      delegateDefaults: [],
      displayGroup: null,
      maxRuns: null,
      shown: true,
      movedTo: null,
      capabilities: getCapFor('claude'),
    },
    {
      id: 'acc-claude-relogin',
      family: 'claude',
      kind: 'claude',
      label: '过期需重登',
      place: 'host',
      route: { place: 'host' },
      disabled: false,
      loggedIn: false,
      isDefault: false,
      delegateDefaults: [],
      displayGroup: null,
      maxRuns: null,
      shown: true,
      movedTo: null,
      capabilities: getCapFor('claude'),
    },
    {
      id: 'acc-api-1',
      family: 'claude',
      kind: 'api',
      label: '网关备用',
      place: 'host',
      route: { place: 'host' },
      disabled: false,
      loggedIn: true,
      isDefault: false,
      delegateDefaults: [],
      displayGroup: null,
      maxRuns: null,
      shown: true,
      movedTo: null,
      capabilities: getCapFor('api'),
    },
    {
      id: 'acc-kiro-1',
      family: 'claude',
      kind: 'kiro',
      label: 'Kiro 演示号',
      place: 'vm',
      route: { place: 'vm', via: 'node', nodeId: 'node-us' },
      disabled: false,
      loggedIn: true,
      isDefault: true,
      delegateDefaults: ['kiro'],
      displayGroup: null,
      maxRuns: null,
      shown: true,
      movedTo: null,
      capabilities: getCapFor('kiro'),
    },
    {
      id: 'acc-codex-1',
      family: 'codex',
      kind: 'codex',
      label: 'Codex 演示号',
      place: 'host',
      route: { place: 'host' },
      disabled: false,
      loggedIn: true,
      isDefault: true,
      delegateDefaults: ['codex'],
      displayGroup: null,
      maxRuns: null,
      shown: true,
      movedTo: null,
      capabilities: getCapFor('codex'),
    },
    {
      id: 'acc-dsh-1',
      family: 'dsh',
      kind: 'dsh',
      label: 'DeepSeek 演示号',
      place: 'host',
      route: { place: 'host' },
      disabled: false,
      loggedIn: true,
      isDefault: true,
      delegateDefaults: ['dsh'],
      displayGroup: null,
      maxRuns: null,
      shown: true,
      movedTo: null,
      capabilities: getCapFor('dsh'),
    },
  ];
  const now = Date.now();
  const meta: Record<string, AccountDisplayMeta> = {
    default: {
      title: 'demo-main@example.test',
      plan: 'Max',
      summary: { kind: 'pct', tone: 'ok', left: 74, reset: '3h 后重置' },
      quotaWindows: [
        { key: '5h', label: '5h', usedPercent: 26, resetsAt: now + 3 * 3600_000 },
        { key: '7d', label: '本周', usedPercent: 18, resetsAt: now + 4 * 86400_000 },
      ],
    },
    'acc-claude-vm': {
      title: 'demo-work@example.test',
      plan: 'Pro',
      summary: { kind: 'pct', tone: 'ok', left: 91, reset: '4h 后重置' },
      quotaWindows: [
        { key: '5h', label: '5h', usedPercent: 9, resetsAt: now + 4 * 3600_000 },
        { key: '7d', label: '本周', usedPercent: 35, resetsAt: now + 5 * 86400_000 },
      ],
    },
    'acc-claude-err': { title: 'demo-node-down@example.test', plan: 'Pro', summary: { kind: 'fail' } },
    'acc-claude-relogin': { title: 'demo-expired@example.test', plan: 'Pro', summary: { kind: 'fail' } },
    'acc-api-1': { title: '网关备用', plan: 'API', summary: { kind: 'none' } },
    'acc-kiro-1': {
      title: 'demo-kiro@example.test',
      plan: 'Free',
      summary: { kind: 'pct', tone: 'ok', left: 84 },
      quotaWindows: [{ key: 'month', label: '本月', usedPercent: 16, resetsAt: now + 12 * 86400_000 }],
    },
    'acc-codex-1': {
      title: 'demo-codex@example.test',
      plan: 'Plus',
      summary: { kind: 'pct', tone: 'ok', left: 66 },
      quotaWindows: [{ key: '5h', label: '5h', usedPercent: 34, resetsAt: now + 2 * 3600_000 }],
    },
    'acc-dsh-1': { title: 'demo-dsh@example.test', plan: 'Standard', summary: { kind: 'money', text: '¥42.50' } },
  };
  return { accounts: accounts.map(a => ({ ...a, authClass: a.kind === 'api' ? 'api' : 'oauth', reloginProblem: null })), meta };
}

function isTerminal(status: LoginFlowStatus): boolean {
  return status === 'done' || status === 'failed';
}

function makeFlowSummary(flow: LoginFlowView): LoginFlowSummary {
  return {
    mine: true,
    flowId: flow.flowId,
    kind: flow.kind,
    family: flow.family,
    route: flow.route,
    mode: flow.mode,
    targetAccountId: flow.targetAccountId,
    stopping: flow.stopping,
    accountId: flow.accountId,
    status: flow.status,
    hasWaitingPrompt: Boolean(flow.waiting?.prompt),
    hasDuplicate: Boolean(flow.duplicate),
    error: flow.error,
    warning: flow.warning,
    createdAt: flow.createdAt,
    updatedAt: flow.updatedAt,
  };
}

function makeFlowEvent(flow: LoginFlowView): LoginFlowEvent {
  return {
    stopping: flow.stopping,
    flowId: flow.flowId,
    kind: flow.kind,
    family: flow.family,
    route: flow.route,
    mode: flow.mode,
    accountId: flow.accountId,
    status: flow.status,
    hasWaitingPrompt: Boolean(flow.waiting?.prompt),
    hasDuplicate: Boolean(flow.duplicate),
    error: flow.error,
    warning: flow.warning,
    updatedAt: flow.updatedAt,
  };
}

function buildPresetFlow(scene: MockScene): LoginFlowView | null {
  const now = Date.now();
  const base = {
    authClass: 'oauth' as const,
    flowId: `flow-preset-${scene}`,
    stopping: false,
    kind: 'claude' as AccountKind,
    family: 'claude' as const,
    route: { place: 'vm', via: 'node', nodeId: 'node-jp' } as Route,
    mode: 'add' as const,
    targetAccountId: null,
    accountId: null,
    createdAt: now - 5000,
    updatedAt: now,
  };

  switch (scene) {
    case 'resume':
      return {
        ...base,
        status: 'waiting',
        waiting: {
          authCode: 'optional',
          input: 'code', openIn: null, url: 'https://auth.example.test/oauth/authorize?session=demo-resume',
          progress: '等待浏览器完成授权',
        },
      };
    case 'need-vm':
      return {
        ...base,
        status: 'need-vm',
        waiting: { authCode: 'none', input: 'none', openIn: null, progress: '需要先安装虚拟机才能在该位置独立运行账号。' },
      };
    case 'installing':
      return {
        ...base,
        status: 'installing',
        install: { percent: 48, text: '正在安装虚拟机环境' },
      };
    case 'install-failed':
      return {
        ...base,
        status: 'install-failed',
        error: '系统未启用虚拟化功能，虚拟机安装未能完成。请检查系统设置后重试，或改用本机位置。',
      };
    case 'restart':
      return {
        ...base,
        status: 'restart',
        waiting: { authCode: 'none', input: 'none', openIn: null, progress: '虚拟机组件已安装完成，需要重启电脑后继续。' },
      };
    case 'preparing':
      return {
        ...base,
        status: 'preparing',
        waiting: { authCode: 'none', input: 'none', openIn: null, progress: '正在启动隔离环境并检查线路连接…' },
      };
    case 'node-down':
      return {
        ...base,
        route: { place: 'vm', via: 'node', nodeId: 'node-sg' },
        status: 'node-down',
        error: '代理节点「新加坡节点」连接超时，暂时无法通过它登录。',
      };
    case 'waiting':
      return {
        ...base,
        status: 'waiting',
        waiting: {
          authCode: 'optional',
          input: 'code', openIn: null, url: 'https://auth.example.test/oauth/authorize?session=demo-waiting',
          progress: '请在浏览器中确认授权',
        },
      };
    case 'login-stopping':
      return { ...base, mode: 'relogin', targetAccountId: 'acc-claude-vm', status: 'waiting', stopping: true };
    case 'waiting-code':
      return {
        ...base,
        kind: 'codex',
        family: 'codex',
        route: { place: 'host' },
        status: 'waiting',
        waiting: {
          url: 'https://auth.example.test/device',
          input: 'code', openIn: null, userCode: 'DEMO-4829',
          authCode: 'required',
          progress: '打开授权页输入上方设备码，或把授权码粘贴到下面',
        },
      };
    case 'waiting-prompt':
      return {
        ...base,
        kind: 'pi',
        family: 'pi',
        route: { place: 'host' },
        status: 'waiting',
        waiting: {
          input: 'none', openIn: null, authCode: 'none',
          prompt: {
            id: 'prompt-region',
            kind: 'select',
            message: '请选择要绑定的工作区',
            options: [
              { id: 'ws-personal', label: '个人工作区' },
              { id: 'ws-team', label: '团队工作区' },
            ],
          },
        },
      };
    case 'duplicate':
      return {
        ...base,
        status: 'duplicate',
        duplicate: {
          existingAccountId: 'default',
          existingPlace: 'host',
          emailHint: 'd***@example.test',
          message: '这个账号已经在本机登录过，请选择保留原位置还是改用虚拟机位置。',
        },
      };
    case 'done':
      return {
        ...base,
        status: 'done',
        accountId: 'acc-claude-vm',
      };
    case 'done-warning':
      return {
        ...base,
        status: 'done',
        accountId: 'acc-claude-vm',
        warning: '账号已登录成功，但该位置暂未读取到历史会话，稍后可手动刷新。',
      };
    case 'relocate-waiting':
      return {
        ...base,
        mode: 'relocate',
        targetAccountId: 'acc-claude-vm',
        route: { place: 'host' },
        status: 'waiting',
        waiting: {
          authCode: 'optional',
          input: 'code', openIn: null, url: 'https://auth.example.test/relocate/demo-session',
          progress: '正在目标位置重新登录以完成换位置，原账号暂不变更',
        },
      };
    case 'relocate-duplicate':
      return {
        ...base,
        mode: 'relocate',
        targetAccountId: 'acc-claude-vm',
        route: { place: 'host' },
        status: 'duplicate',
        duplicate: {
          existingAccountId: 'default',
          existingPlace: 'host',
          emailHint: 'd***@example.test',
          message: '换位置登录中途发现本机已有同一个账号，请选择改用新登录或放弃本次换位置。',
        },
      };
    case 'failed':
      return {
        ...base,
        status: 'failed',
        error: '授权页返回超时，请检查网络或代理节点后重试。',
      };
    default:
      return null;
  }
}

export function createMockManageClient(
  scene: MockScene = 'default',
  options: MockManageOptions = {},
): MockManageClient {
  const cliReady = new Map<string, number>();
  const getCapFor = (kind: AccountKind): AccountCapabilities => {
    const base = DEFAULT_CAPABILITIES[kind];
    const override = options.capabilitiesOverride?.[kind];
    return override ? { ...base, ...override } : base;
  };

  const isEmpty = !!options.snapshot || scene === 'empty';
  const init = isEmpty ? { accounts: [], meta: {} } : makeInitialAccounts(getCapFor);
  let accounts: ManagedAccountView[] = init.accounts.map((a) => ({
    ...a,
    route: a.route ? { ...a.route } : null,
  }));
  const metaMap: Record<string, AccountDisplayMeta> = { ...init.meta };
  if (options.snapshot) {
    for (const row of options.snapshot.rows) {
      const kind = groupOf(row);
      accounts.push({ kind, authClass: kind === 'api' ? 'api' : 'oauth', family: row.family, id: row.id, label: row.label, place: row.place,
        route: row.place === 'vm' ? { place: 'vm', via: 'unset' } : row.place ? { place: 'host' } : null,
        disabled: row.disabled, loggedIn: row.login.status === 'loggedIn', isDefault: row.active,
        delegateDefaults: row.delegateDefault ? [kind] : [], displayGroup: row.displayGroupId,
        maxRuns: row.maxRuns, shown: row.showInQuota, movedTo: null, capabilities: getCapFor(kind), reloginProblem: null });
      metaMap[`${row.family}:${row.id}`] = row.unifiedQuota ? accountDisplayMeta(row) : { row, ...accountDisplayName(row), plan: row.plan };
    }
  }
  const nowTs = Date.now();
  if (scene === 'stress') {
    accounts = Array.from({ length: 26 }, (_, idx) => {
      const id = `acc-stress-${idx + 1}`;
      const isRouteErr = idx % 2 === 0;
      const longErr = isRouteErr
        ? `节点连接超时：ERR_PROXY_HANDSHAKE_TIMEOUT_AT_EDGE_NODE_SINGAPORE_CLUSTER_${String(idx + 1).padStart(2, '0')}_RETRY_ENDPOINT_UNREACHABLE_0123456789ABCDEF`
        : null;
      metaMap[id] = {
        title: `very-long-demo-account-organization-workspace-member-${String(idx + 1).padStart(2, '0')}@subdomain.example.test`,
        plan: idx % 3 === 0 ? 'Max' : 'Pro',
        summary: isRouteErr ? { kind: 'fail' } : { kind: 'pct', tone: 'ok', left: (idx * 17) % 100 },
      };
      return {
        id,
        family: 'claude',
        kind: 'claude',
        label: `超长演示账号名称第${idx + 1}号-用于380窄屏溢出压力测试`,
        place: isRouteErr ? 'vm' : 'host',
        route: isRouteErr ? { place: 'vm', via: 'node', nodeId: 'node-sg' } : { place: 'host' },
        authClass: 'oauth', routeProblem: longErr,
        disabled: idx % 7 === 0,
        loggedIn: !isRouteErr && idx % 5 !== 0,
        isDefault: idx === 0,
        delegateDefaults: idx === 0 ? ['claude'] : [],
        displayGroup: idx % 4 === 0 ? '超长分组名称示例组' : null,
        maxRuns: null,
        shown: true,
        movedTo: null,
        capabilities: getCapFor('claude'),
        reloginProblem: null,
      };
    });
  } else if (scene === 'quota-75') {
    metaMap.default = {
      title: 'demo-warn75@example.test',
      plan: 'Pro',
      summary: { kind: 'pct', tone: 'warn', left: 25, reset: '2h 后重置' },
      quotaWindows: [
        { key: '5h', label: '5h', usedPercent: 75, resetsAt: nowTs + 2 * 3600_000 },
        { key: '7d', label: '本周', usedPercent: 40, resetsAt: nowTs + 4 * 86400_000 },
      ],
    };
  } else if (scene === 'quota-90') {
    metaMap.default = {
      title: 'demo-crit90@example.test',
      plan: 'Pro',
      summary: { kind: 'pct', tone: 'danger', left: 10, reset: '1h 后重置' },
      quotaWindows: [
        { key: '5h', label: '5h', usedPercent: 90, resetsAt: nowTs + 3600_000 },
        { key: '7d', label: '本周', usedPercent: 78, resetsAt: nowTs + 3 * 86400_000 },
      ],
    };
  } else if (scene === 'quota-rejected') {
    metaMap.default = {
      title: 'demo-rejected@example.test',
      plan: 'Max',
      summary: { kind: 'pct', tone: 'danger', left: 80, reset: '3h 后重置' },
      flag: { text: '上游已拒绝请求', tone: 'danger' },
      quotaWindows: [
        { key: '5h', label: '5h', usedPercent: 20, reported: 'critical', rejected: true, resetsAt: nowTs + 3 * 3600_000 },
        { key: '7d', label: '本周', usedPercent: 30, resetsAt: nowTs + 4 * 86400_000 },
      ],
    };
  }
  let nodes: TopologyNode[] = isEmpty ? [] : makeInitialNodes();
  let subscriptions: TopologySubscription[] = isEmpty ? [] : makeInitialSubs();
  let vm: EngineVmStatus = (isEmpty || options.vmMissing || scene === 'need-vm' || scene === 'install-failed')
    ? { kind: 'wsl2', state: 'missing', needs: 'wsl' }
    : scene === 'installing'
      ? { kind: 'wsl2', state: 'installing', progress: 0.48 }
      : scene === 'restart'
        ? { kind: 'wsl2', state: 'missing', needs: 'restart' }
        : { kind: 'wsl2', state: 'running', version: '1.0.0' };

  const nodeDownSet = new Set<string>(options.nodeDownIds ?? ['node-sg']);
  const runningSet = new Set<string>(options.runningAccountIds ?? []);
  const relocateDupMap = options.relocateDuplicateMap ?? {};
  const relocateRestorableMap = options.relocateRestorableMap ?? {};
  const relocateMidwayDupMap = options.relocateMidwayDuplicateMap ?? {};
  const listLoginsError = options.forceListLoginsError ?? (scene === 'list-error' ? '无法读取登录进程列表：本地服务连接超时' : undefined);

  const flows = new Map<string, LoginFlowView>();
  const preset = buildPresetFlow(scene);
  if (preset) flows.set(preset.flowId, preset);
  const initialFlowId = preset && scene !== 'resume' ? preset.flowId : null;

  let seq = 1;
  const flowListeners = new Set<(event: LoginFlowEvent) => void>();
  const stateListeners = new Set<() => void>();

  const emitFlow = (flow: LoginFlowView) => {
    const ev = makeFlowEvent(flow);
    for (const listener of flowListeners) listener(ev);
  };
  const emitState = () => {
    for (const listener of stateListeners) listener();
  };

  const finalizeAccountForFlow = (flow: LoginFlowView, inputLabel?: string, baseUrl?: string): ManagedAccountView => {
    const targetId = flow.targetAccountId ?? flow.accountId;
    const existing = targetId ? accounts.find((a) => a.id === targetId) : null;
    if (existing) {
      const updated: ManagedAccountView = {
        ...existing,
        place: flow.route.place,
        route: { ...flow.route },
        routeProblem: null,
        loggedIn: true,
      };
      accounts = accounts.map((a) => (a.id === updated.id ? updated : a));
      return updated;
    }
    const id = `acc-${flow.kind}-demo-${seq++}`;
    const label = inputLabel?.trim() || `${kindTitle(flow.kind)} 新账号 ${seq - 1}`;
    const hasSameKind = accounts.some((a) => a.kind === flow.kind);
    const created: ManagedAccountView = {
      authClass: flow.authClass,
      id,
      family: ACCOUNT_KIND_FAMILY[flow.kind],
      kind: flow.kind,
      label,
      place: flow.route.place,
      route: { ...flow.route },
      disabled: false,
      loggedIn: true,
      isDefault: !hasSameKind,
      delegateDefaults: [],
      displayGroup: null,
      maxRuns: null,
      shown: true,
      movedTo: null,
      capabilities: getCapFor(flow.kind),
      reloginProblem: null,
    };
    accounts = [...accounts, created];
    metaMap[id] = {
      title: baseUrl?.trim() || `demo-${flow.kind}-${seq - 1}@example.test`,
      plan: 'Demo',
      summary: { kind: 'none' },
    };
    return created;
  };

  const updateFlow = (flowId: string, patch: Partial<LoginFlowView>): LoginFlowView | null => {
    const cur = flows.get(flowId);
    if (!cur) return null;
    const next: LoginFlowView = { ...cur, ...patch, updatedAt: Date.now() };
    if (next.status !== 'installing') delete next.install;
    flows.set(flowId, next);
    emitFlow(next);
    emitState();
    return next;
  };

  const catalogs = new Map<string, Awaited<ReturnType<ManageClient['accountModels']>>>();
  const client: MockManageClient = {
    initialFlowId,

    async listAccounts(kind?: AccountKind): Promise<ManagedAccountView[]> {
      const list = kind ? accounts.filter((a) => a.kind === kind) : accounts;
      return list.map((a) => ({
        ...a,
        route: a.route ? { ...a.route } : null,
        capabilities: getCapFor(a.kind),
        reloginProblem: getCapFor(a.kind).supportsRelogin ? null : '此类账号不支持重新登录，请移除后重新添加',
      }));
    },

    async getCapabilities(kind?: AccountKind): Promise<AccountCapabilities[]> {
      if (options.emptyCapabilities) return [];
      if (kind) return [getCapFor(kind)];
      return ACCOUNT_KINDS.map((k) => getCapFor(k));
    },

    removed: () => options.snapshot?.removed ?? [],
    async refresh() {},
    async localImports() { return []; },
    async setShown(kind, id, shown) {
      accounts = accounts.map(a => a.kind === kind && a.id === id ? { ...a, shown } : a);
      const meta = metaMap[`${ACCOUNT_KIND_FAMILY[kind]}:${id}`];
      if (meta?.row) meta.row = { ...meta.row, showInQuota: shown };
      emitState();
    },
    async setMaxRuns(kind, id, maxRuns) {
      accounts = accounts.map(a => a.kind === kind && a.id === id ? { ...a, maxRuns } : a);
      emitState();
    },
    async confirmInitialPlace() {},
    async purge() {},
    async dedupe() { return { removed: 0, skipped: 0 }; },
    async groups() { return options.snapshot?.displayGroups ?? []; },
    async changeGroup() {},
    async models() { return []; },
    async accountModels(backend, account, edit) {
      const key = `${backend}:${account}`;
      const old = catalogs.get(key);
      const aliases: Record<string, string> = { ...old?.aliases };
      if (edit?.op === 'alias') aliases[edit.modelId] = edit.alias;
      const models = ['demo/fast', 'demo/pro', 'local/pro'].map(value => {
        aliases[value] ??= value.split('/')[1]!;
        return { value, displayName: aliases[value] || value, efforts: ['low', 'high'] };
      });
      const data = { aliases, list: { models, current: null, at: edit?.op === 'alias' ? old!.list!.at : Date.now() } };
      catalogs.set(key, data);
      return data;
    },
    async modelMap() { return { source: { label: '示例', autoUpdates: false }, models: ['demo/fast', 'demo/pro', 'local/pro'] }; },
    async groupModelMap(tag) { return { tag, models: null, members: 0, options: [] }; },
    async saveGroupModelMap() {},
    async previewApiModels() { return { url: '', models: ['demo-model'] }; },
    async vmCli(type, method) {
      if (method === 'POST') cliReady.set(type, Date.now() + 2000);
      if (method === 'DELETE') cliReady.delete(type);
      const ready = cliReady.get(type);
      if (!ready) return { state: 'missing' };
      return ready > Date.now() ? { state: 'installing', reason: '正在下载' } : { state: 'current', version: '1.0.0' };
    },
    async vmPolicy() { return { resident: false, idleMinutes: 10, activeUses: 0 }; },
    async saveVmPolicy(policy) { return { ...policy, activeUses: 0 }; },
    getAccountDisplayMeta(_kind: AccountKind, accountId: string): AccountDisplayMeta | undefined {
      return metaMap[`${ACCOUNT_KIND_FAMILY[_kind]}:${accountId}`] ?? metaMap[accountId];
    },

    async startLogin(input: StartLoginInput): Promise<LoginFlowView> {
      if (options.forceStartError) {
        throw new Error(options.forceStartError);
      }
      if (input.accountId) {
        const existingFlow = [...flows.values()].find(
          (f) => f.targetAccountId === input.accountId && !isTerminal(f.status),
        );
        if (existingFlow) {
          throw new LoginInProgressError({
            code: 'login-in-progress',
            flowId: existingFlow.flowId,
            message: '这个账号已经有登录流程在进行中，已为你接回原进度。',
          });
        }
      }

      const authClass = input.kind === 'api' || input.method === 'apiKey' || input.method === 'custom' ? 'api' : 'oauth';
      const cap = getCapFor(input.kind);
      const methodSpec = cap.loginMethods.find((m) => m.id === input.method);
      const flowId = `flow-${seq++}`;
      const now = Date.now();
      const route: Route = { ...input.route };
      const mode: LoginFlowView['mode'] = input.accountId ? 'relogin' : 'add';

      if (options.forceStartStatus) {
        const forced: LoginFlowView = {
          authClass,
          stopping: false,
          flowId,
          kind: input.kind,
          family: ACCOUNT_KIND_FAMILY[input.kind],
          route,
          mode,
          targetAccountId: input.accountId ?? null,
          accountId: null,
          status: options.forceStartStatus,
          waiting: options.forceStartStatus === 'waiting'
            ? { input: 'none', openIn: null, authCode: methodSpec?.authCode ?? 'none', url: `https://auth.example.test/${input.kind}/${flowId}`, progress: '等待浏览器完成授权' }
            : undefined,
          install: options.forceStartStatus === 'installing' ? { percent: 35 } : undefined,
          error: (options.forceStartStatus === 'node-down' || options.forceStartStatus === 'failed' || options.forceStartStatus === 'install-failed')
            ? '模拟连接失败'
            : undefined,
          duplicate: options.forceStartStatus === 'duplicate'
            ? {
                existingAccountId: accounts[0]?.id ?? 'default',
                existingPlace: 'host',
                message: '这个账号已经存在，请选择保留原位置或改用新位置。',
              }
            : undefined,
          createdAt: now,
          updatedAt: now,
        };
        flows.set(flowId, forced);
        emitFlow(forced);
        emitState();
        return forced;
      }

      if (route.place === 'vm' && vm.state === 'missing') {
        const needVm: LoginFlowView = {
          authClass,
          stopping: false,
          flowId,
          kind: input.kind,
          family: ACCOUNT_KIND_FAMILY[input.kind],
          route,
          mode,
          targetAccountId: input.accountId ?? null,
          accountId: null,
          status: 'need-vm',
          waiting: { authCode: 'none', input: 'none', openIn: null, progress: '该位置需要先安装虚拟机。' },
          createdAt: now,
          updatedAt: now,
        };
        flows.set(flowId, needVm);
        emitFlow(needVm);
        emitState();
        return needVm;
      }

      if (route.place === 'vm' && route.via === 'node' && nodeDownSet.has(route.nodeId)) {
        const node = nodes.find((n) => n.id === route.nodeId);
        const downFlow: LoginFlowView = {
          authClass,
          stopping: false,
          flowId,
          kind: input.kind,
          family: ACCOUNT_KIND_FAMILY[input.kind],
          route,
          mode,
          targetAccountId: input.accountId ?? null,
          accountId: null,
          status: 'node-down',
          error: `代理节点「${node?.name ?? route.nodeId}」暂时连不上，请重试、更换节点或改用直连。`,
          createdAt: now,
          updatedAt: now,
        };
        flows.set(flowId, downFlow);
        emitFlow(downFlow);
        emitState();
        return downFlow;
      }

      const hasSecretField = Boolean(methodSpec?.fields.some((f) => f.type === 'secret'));
      const isDirectImport = input.method === 'importLocal';
      if (hasSecretField || isDirectImport) {
        const doneFlow: LoginFlowView = {
          authClass,
          stopping: false,
          flowId,
          kind: input.kind,
          family: ACCOUNT_KIND_FAMILY[input.kind],
          route,
          mode,
          targetAccountId: input.accountId ?? null,
          accountId: null,
          status: 'done',
          createdAt: now,
          updatedAt: now,
        };
        const saved = finalizeAccountForFlow(doneFlow, input.label, input.baseUrl);
        doneFlow.accountId = saved.id;
        flows.set(flowId, doneFlow);
        emitFlow(doneFlow);
        emitState();
        return doneFlow;
      }

      const isDevice = input.method === 'deviceAuth';
      const waitingFlow: LoginFlowView = {
        authClass,
        stopping: false,
        flowId,
        kind: input.kind,
        family: ACCOUNT_KIND_FAMILY[input.kind],
        route,
        mode,
        targetAccountId: input.accountId ?? null,
        accountId: null,
        status: 'waiting',
        waiting: {
          url: `https://auth.example.test/login/${flowId}`,
          input: 'none', openIn: null, userCode: isDevice ? `DEMO-${1000 + seq}` : null,
          authCode: methodSpec?.authCode ?? 'none',
          method: input.method ?? null,
          progress: isDevice ? '打开授权页输入设备码，或粘贴授权码完成登录' : '请在打开的网页中完成授权',
        },
        createdAt: now,
        updatedAt: now,
      };
      flows.set(flowId, waitingFlow);
      emitFlow(waitingFlow);
      emitState();
      return waitingFlow;
    },

    async listLogins(): Promise<LoginFlowSummary[]> {
      if (listLoginsError) throw new Error(listLoginsError);
      return [...flows.values()].map(makeFlowSummary);
    },

    async getLogin(flowId: string): Promise<LoginFlowView | null> {
      const f = flows.get(flowId);
      return f ? { ...f, route: { ...f.route }, waiting: f.waiting && { ...f.waiting } } : null;
    },

    async submitLoginCode(flowId: string, code: string): Promise<LoginFlowView> {
      const cur = flows.get(flowId);
      if (!cur) throw new Error('登录流程已结束');
      if (code.trim().toLowerCase() === 'invalid') {
        throw new Error('授权码无效，请检查后重新输入');
      }
      const saved = finalizeAccountForFlow(cur);
      return updateFlow(flowId, {
        status: 'done',
        accountId: saved.id,
        waiting: undefined,
        error: null,
      })!;
    },

    async submitLoginAnswer(flowId: string, _promptId: string, value: string): Promise<LoginFlowView> {
      const cur = flows.get(flowId);
      if (!cur) throw new Error('登录流程已结束');
      if (!value.trim()) throw new Error('请先填写或选择一项');
      const saved = finalizeAccountForFlow(cur);
      return updateFlow(flowId, {
        status: 'done',
        accountId: saved.id,
        waiting: undefined,
        error: null,
      })!;
    },

    async confirmInstallVm(flowId: string): Promise<LoginFlowView> {
      const cur = flows.get(flowId);
      if (!cur) throw new Error('登录流程已结束');
      vm = { kind: 'wsl2', state: 'installing', progress: 0.25 };
      return updateFlow(flowId, {
        status: 'installing',
        error: null,
        install: { percent: 25, text: '正在安装虚拟机环境' },
      })!;
    },

    async retryLogin(flowId: string): Promise<LoginFlowView> {
      const cur = flows.get(flowId);
      if (!cur) throw new Error('登录流程已结束');
      if (cur.status === 'install-failed') {
        vm = { kind: 'wsl2', state: 'installing', progress: 20 };
        return updateFlow(flowId, {
          status: 'installing',
          error: null,
          install: { percent: 20, text: '正在重新安装虚拟机' },
        })!;
      }
      if (cur.route.place === 'vm' && cur.route.via === 'node' && nodeDownSet.has(cur.route.nodeId)) {
        return updateFlow(flowId, {
          status: 'node-down',
          error: '该代理节点依然无法连通，请更换节点或改用直连。',
        })!;
      }
      return updateFlow(flowId, {
        status: 'waiting',
        error: null,
        waiting: {
          authCode: 'none',
          input: 'none', openIn: null, url: `https://auth.example.test/retry/${flowId}`,
          progress: '已重新发起登录，请在浏览器中确认',
        },
      })!;
    },

    async updateLoginRoute(flowId: string, route: Route): Promise<LoginFlowView> {
      const cur = flows.get(flowId);
      if (!cur) throw new Error('登录流程已结束');
      if (route.place === 'vm' && route.via === 'node' && nodeDownSet.has(route.nodeId)) {
        return updateFlow(flowId, {
          route: { ...route },
          status: 'node-down',
          error: '新选的代理节点暂时连不上，请换一个节点或改用直连。',
        })!;
      }
      return updateFlow(flowId, {
        route: { ...route },
        status: 'waiting',
        error: null,
        waiting: {
          authCode: 'none',
          input: 'none', openIn: null, url: `https://auth.example.test/route/${flowId}`,
          progress: '已切换到新线路，请在浏览器中完成授权',
        },
      })!;
    },

    async resolveDuplicate(flowId: string, decision: 'use-new' | 'discard'): Promise<LoginFlowView> {
      const cur = flows.get(flowId);
      if (!cur) throw new Error('登录流程已结束');
      if (decision === 'use-new') {
        const existingId = cur.duplicate?.existingAccountId;
        const sourceAcc = cur.mode === 'relocate' && cur.targetAccountId
          ? accounts.find((a) => a.id === cur.targetAccountId)
          : undefined;
        if (existingId) {
          accounts = accounts.map((a) => {
            if (sourceAcc && a.id === sourceAcc.id && sourceAcc.id !== existingId) {
              return { ...a, movedTo: existingId, isDefault: false, delegateDefaults: [] };
            }
            if (a.id === existingId) {
              return {
                ...a,
                place: cur.route.place,
                route: { ...cur.route },
                routeProblem: null,
                loggedIn: true,
                ...(sourceAcc
                  ? {
                    label: sourceAcc.label,
                    isDefault: sourceAcc.isDefault || a.isDefault,
                    displayGroup: sourceAcc.displayGroup ?? a.displayGroup,
                    delegateDefaults: sourceAcc.delegateDefaults.length > 0 ? sourceAcc.delegateDefaults : a.delegateDefaults,
                    disabled: sourceAcc.disabled,
                    shown: sourceAcc.shown,
                  }
                  : {}),
              };
            }
            if (sourceAcc?.isDefault && a.kind === sourceAcc.kind) {
              return { ...a, isDefault: false };
            }
            return a;
          });
        }
        return updateFlow(flowId, {
          status: 'done',
          accountId: existingId ?? cur.accountId,
          duplicate: undefined,
        })!;
      }
      return updateFlow(flowId, {
        status: 'failed',
        duplicate: undefined,
        error: '已保留原账号，本次登录已放弃。',
      })!;
    },

    async cancelLogin(flowId: string): Promise<LoginFlowView> {
      const cur = flows.get(flowId);
      if (!cur) throw new Error('登录流程已结束');
      const cancelled: LoginFlowView = {
        ...cur,
        status: 'failed',
        error: '已取消登录',
        updatedAt: Date.now(),
      };
      flows.delete(flowId);
      emitFlow(cancelled);
      emitState();
      return cancelled;
    },

    onReconnect: () => () => {},
    subscribeLoginEvents(listener: (event: LoginFlowEvent) => void): () => void {
      flowListeners.add(listener);
      return () => {
        flowListeners.delete(listener);
      };
    },

    async setRoute(
      _kind: AccountKind, accountId: string,
      route: Route,
      routeOptions?: RouteChangeOptions,
    ): Promise<RouteChangeResult> {
      if (options.forceSetRouteError) {
        throw new Error(options.forceSetRouteError);
      }
      const existingFlow = [...flows.values()].find(
        (f) => f.targetAccountId === accountId && !isTerminal(f.status),
      );
      if (existingFlow) {
        throw new LoginInProgressError({
          code: 'login-in-progress',
          flowId: existingFlow.flowId,
          message: '这个账号正在登录中，不能同时切换位置。',
        });
      }
      if (runningSet.has(accountId)) {
        throw new Error('这个账号正在执行任务，请等任务结束后再换位置。');
      }
      const target = accounts.find((a) => a.id === accountId);
      if (!target) throw new Error('找不到这个账号');

      const curRoute = effectiveRoute(target);

      const transferAccountToExisting = (existingAccountId: string) => {
        accounts = accounts.map((a) => {
          if (a.id === accountId && accountId !== existingAccountId) {
            return { ...a, movedTo: existingAccountId, isDefault: false, delegateDefaults: [] };
          }
          if (a.id === existingAccountId) {
            return {
              ...a,
              place: route.place,
              route: { ...route },
              routeProblem: null,
              loggedIn: true,
              label: target.label,
              isDefault: target.isDefault || a.isDefault,
              displayGroup: target.displayGroup,
              delegateDefaults: target.delegateDefaults.length > 0 ? [...target.delegateDefaults] : a.delegateDefaults,
              disabled: target.disabled,
              shown: target.shown,
            };
          }
          if (target.isDefault && a.kind === target.kind) {
            return { ...a, isDefault: false };
          }
          return a;
        });
        emitState();
      };

      // 同位置换线路（如虚拟机内切换节点或改直连）：直接更新
      if (curRoute.place === route.place) {
        const updated: ManagedAccountView = {
          ...target,
          place: route.place,
          route: { ...route },
          routeProblem: null,
        };
        accounts = accounts.map((a) => (a.id === accountId ? updated : a));
        emitState();
        return { status: 'updated', accountId, route: { ...route } };
      }

      // 跨位置 1：目标处已有同一账号 → duplicate，或带 onDuplicate 改用那一个并返回 restored
      const dup = relocateDupMap[accountId];
      if (dup) {
        if (routeOptions?.onDuplicate === 'use-existing') {
          transferAccountToExisting(dup.existingAccountId);
          return {
            status: 'restored',
            accountId: dup.existingAccountId,
            previousAccountId: accountId,
            route: { ...route },
          };
        }
        return {
          status: 'duplicate',
          existingAccountId: dup.existingAccountId,
          existingPlace: dup.existingPlace,
        };
      }

      // 跨位置 2：目标处有以前的登录可直接恢复 → restored
      const restorable = relocateRestorableMap[accountId];
      if (restorable) {
        transferAccountToExisting(restorable.existingAccountId);
        return {
          status: 'restored',
          accountId: restorable.existingAccountId,
          previousAccountId: accountId,
          route: { ...route },
        };
      }

      // 跨位置 3：一般情况必须走目标处登录（login-started），登录成功后才换账号；失败或取消原账号不变
      const flowId = `flow-relocate-${seq++}`;
      const now = Date.now();
      let status: LoginFlowStatus = 'waiting';
      let error: string | null = null;
      let waiting: LoginFlowView['waiting'] = {
        input: 'code', openIn: null,
        authCode: 'optional',
        url: `https://auth.example.test/relocate/${flowId}`,
        progress: '请在目标位置完成登录，完成后原账号将切换到新位置',
      };
      if (route.place === 'vm' && vm.state === 'missing') {
        status = 'need-vm';
        waiting = undefined;
      } else if (route.place === 'vm' && route.via === 'node' && nodeDownSet.has(route.nodeId)) {
        status = 'node-down';
        waiting = undefined;
        error = '所选代理节点暂时连不上，请重试、换节点或改用直连。';
      }
      const relocateFlow: LoginFlowView = {
        authClass: 'oauth',
        stopping: false,
        flowId,
        kind: target.kind,
        family: ACCOUNT_KIND_FAMILY[target.kind],
        route: { ...route },
        mode: 'relocate',
        targetAccountId: accountId,
        accountId: null,
        status,
        waiting,
        error,
        createdAt: now,
        updatedAt: now,
      };
      flows.set(flowId, relocateFlow);
      emitFlow(relocateFlow);
      emitState();
      return { status: 'login-started', flow: { ...relocateFlow, route: { ...relocateFlow.route } } };
    },

    async previewRemove(_kind: AccountKind, accountId: string): Promise<AccountRemovalCheck> {
      const target = accounts.find((a) => a.id === accountId);
      const emptyUsage = {
        running: runningSet.has(accountId) ? 1 : 0,
        boundSessions: 0,
        isDefault: Boolean(target?.isDefault),
        nextDefault: null,
        delegateDefault: target?.delegateDefaults ?? [],
      };
      if (!target) return { canRemove: false, reasons: ['找不到这个账号'], usage: emptyUsage };
      if (runningSet.has(accountId)) {
        return { canRemove: false, reasons: ['这个账号正在执行任务，请先停止任务再删除'], usage: emptyUsage };
      }
      return { canRemove: true, reasons: [], usage: emptyUsage };
    },

    async removeAccount(_kind: AccountKind, accountId: string): Promise<void> {
      if (options.forceRemoveError) throw new Error(options.forceRemoveError);
      if (runningSet.has(accountId)) throw new Error('这个账号正在执行任务，暂时不能删除');
      accounts = accounts.filter((a) => a.id !== accountId);
      emitState();
    },

    async setDisabled(_kind: AccountKind, accountId: string, disabled: boolean): Promise<void> {
      accounts = accounts.map((a) => (a.id === accountId ? { ...a, disabled } : a));
      emitState();
    },

    async setLabel(kind: AccountKind, accountId: string, label: string): Promise<void> {
      accounts = accounts.map(a => a.kind === kind && a.id === accountId ? { ...a, label } : a);
      const key = `${ACCOUNT_KIND_FAMILY[kind]}:${accountId}`;
      const meta = metaMap[key] ?? metaMap[accountId];
      if (meta?.row) {
        const row = { ...meta.row, label };
        metaMap[key] = { ...meta, row, ...accountDisplayName(row) };
      } else if (meta?.title) {
        // 无快照的演示场景用固定标题模拟登录身份。
        metaMap[accountId] = { ...meta, ...accountDisplayName({ id: accountId, name: meta.title, label }) };
      }
      emitState();
    },

    async setDisplayGroup(kind: AccountKind, accountId: string, group: string | null): Promise<void> {
      accounts = accounts.map(a => a.kind === kind && a.id === accountId ? { ...a, displayGroup: group } : a);
      const meta = metaMap[`${ACCOUNT_KIND_FAMILY[kind]}:${accountId}`];
      if (meta?.row) meta.row = { ...meta.row, displayGroupId: group };
      emitState();
    },

    async setActive(kind: AccountKind, accountId: string | null): Promise<void> {
      accounts = accounts.map((a) => (a.kind === kind ? { ...a, isDefault: a.id === accountId } : a));
      emitState();
    },

    async setDelegateDefault(group: DelegateAccountGroup, accountId: string | null): Promise<void> {
      accounts = accounts.map((a) => {
        const nextGroups = a.delegateDefaults.filter((g) => g !== group);
        if (a.id === accountId) nextGroups.push(group);
        return { ...a, delegateDefaults: nextGroups };
      });
      emitState();
    },

    async testAccount(_kind: AccountKind, accountId: string): Promise<AccountTestResult> {
      const target = accounts.find((a) => a.id === accountId);
      if (!target) return { ok: false, model: '', ms: 0, error: '找不到账号' };
      const r = effectiveRoute(target);
      if (r.place === 'vm' && r.via === 'node' && nodeDownSet.has(r.nodeId)) {
        return { ok: false, model: '', ms: 120, error: '绑定的代理节点暂时连不上' };
      }
      return { ok: true, model: 'demo-model', ms: 84, reply: 'ok' };
    },

    async runAction<A extends AccountActionName>(
      _kind: AccountKind, _accountId: string,
      _action: A,
      _payload: AccountActionPayloadMap[A],
    ): Promise<unknown> {
      return { ok: true };
    },

    async getEnvironment(): Promise<ManageEnvironment> {
      return {
        nodes: nodes.map((n) => ({ ...n })),
        subscriptions: subscriptions.map((s) => ({ ...s })),
        vm: { ...vm },
        hostName: 'DEMO-PC',
      };
    },

    async addNodes(changes: TopologyChange[]): Promise<string | null> {
      let firstId: string | null = null;
      for (const ch of changes) {
        if (ch.op === 'node.add') {
          const id = ch.id || `node-added-${seq++}`;
          if (!firstId) firstId = id;
          nodes = [...nodes, {
            id,
            name: ch.name || `新节点 ${seq - 1}`,
            protocol: 'vless',
            address: 'new.node.example.test:443',
            source: 'manual',
            state: 'ok',
            latencyMs: 75,
          }];
        } else if (ch.op === 'subscription.add') {
          const subId = ch.id || `sub-${seq++}`;
          const nodeId = `node-sub-${seq++}`;
          if (!firstId) firstId = nodeId;
          subscriptions = [...subscriptions, {
            id: subId,
            name: ch.name || '新订阅',
            nodeCount: 1,
            updatedAt: Date.now(),
          }];
          nodes = [...nodes, {
            id: nodeId,
            name: `${ch.name || '新订阅'} · 节点 1`,
            protocol: 'vless',
            address: 'sub-node.example.test:443',
            source: 'subscription',
            subscriptionId: subId,
            state: 'ok',
            latencyMs: 92,
          }];
        }
      }
      emitState();
      return firstId;
    },

    async testNodes(ids: string[]): Promise<void> {
      nodes = nodes.map((n) => {
        if (!ids.includes(n.id)) return n;
        if (nodeDownSet.has(n.id)) {
          return { ...n, state: 'failed', error: '连接超时', latencyMs: null };
        }
        return { ...n, state: 'ok', latencyMs: 60 + (seq++ % 40), error: undefined };
      });
      emitState();
    },

    async removeNode(id: string): Promise<void> {
      nodes = nodes.filter((n) => n.id !== id);
      accounts = accounts.map((a) => {
        const r = effectiveRoute(a);
        if (r.place === 'vm' && r.via === 'node' && r.nodeId === id) {
          return { ...a, route: { place: 'vm', via: 'unset' } };
        }
        return a;
      });
      emitState();
    },

    async refreshSubscription(id: string): Promise<void> {
      subscriptions = subscriptions.map((s) => (s.id === id ? { ...s, updatedAt: Date.now() } : s));
      emitState();
    },

    async removeSubscription(id: string): Promise<void> {
      subscriptions = subscriptions.filter((s) => s.id !== id);
      const removedNodeIds = new Set(nodes.filter((n) => n.subscriptionId === id).map((n) => n.id));
      nodes = nodes.filter((n) => n.subscriptionId !== id);
      accounts = accounts.map((a) => {
        const r = effectiveRoute(a);
        if (r.place === 'vm' && r.via === 'node' && removedNodeIds.has(r.nodeId)) {
          return { ...a, route: { place: 'vm', via: 'unset' } };
        }
        return a;
      });
      emitState();
    },

    async vmAction(action: 'install' | 'start' | 'stop'): Promise<void> {
      if (action === 'install' || action === 'start') {
        vm = { kind: 'wsl2', state: 'running', version: '1.0.0' };
      } else {
        vm = { kind: 'wsl2', state: 'stopped', version: '1.0.0' };
      }
      emitState();
    },

    openVm(): void {
      // 预览页无真实宿主机终端
    },

    subscribeState(listener: () => void): () => void {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },

    simulateAuthorize(flowId, opts) {
      const cur = flows.get(flowId);
      if (!cur) return null;
      if (opts?.fail) {
        return updateFlow(flowId, { status: 'failed', error: opts.fail, waiting: undefined });
      }
      const midwayDup = cur.mode === 'relocate' && cur.targetAccountId
        ? relocateMidwayDupMap[cur.targetAccountId]
        : undefined;
      if (opts?.duplicate || midwayDup) {
        const existing = midwayDup
          ? accounts.find((a) => a.id === midwayDup.existingAccountId)
          : (accounts.find((a) => a.kind === cur.kind && a.id !== cur.targetAccountId) ?? accounts[0]);
        return updateFlow(flowId, {
          status: 'duplicate',
          waiting: undefined,
          duplicate: {
            existingAccountId: midwayDup?.existingAccountId ?? existing?.id ?? 'default',
            existingPlace: midwayDup?.existingPlace ?? existing?.place ?? cur.route.place,
            emailHint: midwayDup?.emailHint ?? 'd***@example.test',
            message: cur.mode === 'relocate'
              ? '换位置登录中途发现目标处已有同一个账号，请选择改用这次新登录或放弃。'
              : '这个账号已经存在，请选择保留原位置或改用新位置。',
          },
        });
      }
      const saved = finalizeAccountForFlow(cur);
      return updateFlow(flowId, {
        status: 'done',
        accountId: saved.id,
        warning: opts?.warning ?? null,
        waiting: undefined,
        error: null,
      });
    },

    simulateVmInstallResult(flowId, result) {
      const cur = flows.get(flowId);
      if (!cur) return null;
      if (result === 'failed') {
        vm = { kind: 'wsl2', state: 'missing', needs: 'wsl' };
        return updateFlow(flowId, { status: 'install-failed', error: '虚拟机安装失败，请检查系统虚拟化设置。' });
      }
      if (result === 'restart') {
        vm = { kind: 'wsl2', state: 'missing', needs: 'restart' };
        return updateFlow(flowId, { status: 'restart', waiting: { authCode: 'none', input: 'none', openIn: null, progress: '安装完成，需要重启电脑后继续。' } });
      }
      vm = { kind: 'wsl2', state: 'running', version: '1.0.0' };
      return updateFlow(flowId, {
        status: 'waiting',
        waiting: { authCode: 'optional', input: 'code', openIn: null, url: `https://auth.example.test/vm-ready/${flowId}`, progress: '虚拟机已就绪，请在浏览器完成授权' },
      });
    },

    pushFlowUpdate(flowId, patch) {
      return updateFlow(flowId, patch);
    },

    getSnapshot() {
      return {
        accounts: accounts.map((a) => ({ ...a, route: a.route ? { ...a.route } : null })),
        flows: [...flows.values()],
        nodes: nodes.map((n) => ({ ...n })),
        vm: { ...vm },
      };
    },
  };

  return client;
}
