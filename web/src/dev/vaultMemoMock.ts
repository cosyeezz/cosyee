import { VaultLockedError, type VaultMemoClient } from '../core/vault/memoClient';
import type {
  VaultCustomFieldView,
  VaultDraft,
  VaultHistoryItem,
  VaultItemFilter,
  VaultItemPatch,
  VaultItemView,
  VaultSettings,
  VaultTagView,
  VaultTypeView,
} from '../core/vault/memoTypes';

export type VaultMemoMockScene = 'ready' | 'empty' | 'locked';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const hlc = (ms: number) => `${String(ms).padStart(13, '0')}-0000-dev`;

const BUILTIN_TYPE_VIEWS: VaultTypeView[] = [
  {
    key: 'login',
    label: '账号密码',
    builtin: true,
    rev: 1,
    updated: hlc(Date.UTC(2026, 10, 1)),
    params: [
      { key: 'url', label: '网址', kind: 'url', multi: true },
      { key: 'username', label: '用户名', kind: 'text' },
      { key: 'password', label: '密码', kind: 'secret', sensitive: true },
    ],
  },
  {
    key: 'note',
    label: '备忘',
    builtin: true,
    rev: 1,
    updated: hlc(Date.UTC(2026, 10, 1)),
    params: [],
  },
  {
    key: 'otp',
    label: '动态验证码',
    builtin: true,
    aliases: ['2FA', 'TOTP', '两步验证'],
    rev: 1,
    updated: hlc(Date.UTC(2026, 10, 1)),
    params: [
      { key: 'seed', label: '密钥种子', kind: 'otp-seed', sensitive: true },
      { key: 'algorithm', label: '算法', kind: 'text' },
      { key: 'digits', label: '位数', kind: 'number' },
      { key: 'period', label: '周期', kind: 'number' },
    ],
  },
];

function makeInitialItems(): VaultItemView[] {
  const now = Date.now();
  const min = 60_000;
  const hour = 60 * min;
  const day = 24 * hour;

  const base = (
    id: string,
    title: string,
    types: string[],
    tags: string[],
    note: string,
    offsetMs: number,
    extra: Partial<VaultItemView> = {},
  ): VaultItemView => {
    const ts = now - offsetMs;
    return {
      id,
      rev: 1,
      title,
      note,
      types,
      tags,
      params: {},
      custom: {},
      ui: {},
      uses: 0,
      local: {},
      del: null,
      mergedInto: null,
      createdHlc: hlc(ts - 2 * hour),
      updatedHlc: hlc(ts),
      ...extra,
    };
  };

  const importLink = 'vless://00000000-0000-4000-8000-000000000000@203.0.113.10:443?encryption=none&security=reality&sni=example.org&fp=chrome&flow=xtls-rprx-vision&type=tcp#kr-direct';
  const notes: VaultItemView[] = [
    base(
      'note-kr',
      '韩国节点 kr-direct（首尔 116 直出）',
      ['note'],
      ['xray', '代理', '韩国'],
      `首尔直出节点，复制下方链接导入客户端。示例地址仅用于演示。

${importLink}

登录命令为 \`ssh seoul\`。

\`\`\`json
{ "tag": "kr-direct", "port": 443 }
\`\`\`

[节点说明](https://example.org/kr-direct)`,
      min,
      { ui: { 'pins.demo1': { label: '导入链接', text: importLink, at: 1 } } },
    ),
    base(
      'note-1',
      'Q4 发布检查清单',
      ['note'],
      ['工作'],
      `## 发布前确认

- 核对数据库迁移脚本可回滚
- 检查监控告警阈值与通知群
- 灰度发布 10% 观察 30 分钟

\`\`\`bash
npm --prefix server run build
npm --prefix web run test
\`\`\``,
      8 * min,
      { ui: { source: 'session', pinnedAt: Date.now() }, uses: 6 },
    ),
    base(
      'note-2',
      '客厅弱电箱接线记录',
      ['note'],
      ['家里', '装修'],
      `## 光猫与路由拓扑

- 主光猫桥接模式，拨号交给主路由
- 卧室与书房各走一根六类网线
- 电视柜预留双口面板

\`\`\`text
光猫(LAN1) -> 主路由(WAN) -> 8口交换机 -> 各房间
\`\`\``,
      5 * hour,
      { ui: { source: 'photo', photo: { id: 'att-1', mime: 'image/png', size: 2048 } }, uses: 2 },
    ),
    base(
      'note-3',
      '孩子体检与疫苗时间',
      ['note'],
      ['家里', '孩子'],
      `## 近期安排

- 下周三上午 9:00 社区卫生服务中心
- 带上预防接种本和医保卡
- 提前一天晚上 10 点后禁食

\`\`\`text
地址：阳光街道卫生服务中心 2 楼儿保科
电话：010-5555-0192
\`\`\``,
      2 * day,
      { ui: { source: 'manual' }, uses: 4 },
    ),
    base(
      'note-4',
      '厨房橱柜尺寸备忘',
      ['note'],
      ['装修'],
      `## 复尺数据

- 烟机中心距左墙 1150mm
- 洗碗机预留净宽 605mm，深度 580mm
- 水槽下留 2 个五孔插座（小厨宝 + 净水器）

\`\`\`yaml
台面高度: 860mm
吊柜下沿: 1580mm
挡水条: 45mm
\`\`\``,
      7 * day,
      { ui: { source: 'photo' }, uses: 1 },
    ),
    base(
      'note-5',
      '每周代码评审要点',
      ['note'],
      ['工作'],
      `## 关注清单

- 错误路径是否保留原始上下文
- 异步竞态是否用序号或 AbortController 保护
- 公共组件改动是否补了回归截图

\`\`\`ts
if (current !== seq.current) return;
\`\`\``,
      14 * day,
      { ui: { source: 'session' }, uses: 9 },
    ),
    base(
      'note-6',
      '家庭宽带排障命令',
      ['note'],
      ['家里'],
      `## 常用排查

- 先 ping 网关确认内网延迟
- 再查 DNS 是否劫持或超时
- 最后测外网丢包率

\`\`\`bash
ping -n 4 192.168.1.1
nslookup example.com 223.5.5.5
\`\`\``,
      28 * day,
      { ui: { source: 'manual' }, uses: 3 },
    ),
  ];

  const logins: VaultItemView[] = [
    // 两步验证条目（login + otp）：只该出现在「验证码」页，id 与 ?dev=2fa 的 mock 条目对应
    base('e-gh', 'GitHub', ['login', 'otp'], [], '', 3 * min, {
      params: { 'login.username': 'zhangsan@example.com', 'login.password': { has: true }, 'otp.secret': { has: true } },
      ui: { source: 'session' },
    }),
    base('e-cf', 'Cloudflare', ['login', 'otp'], [], '', 2 * hour, {
      params: { 'login.username': 'ops@example.com', 'otp.secret': { has: true } },
      ui: { source: 'manual' },
    }),
    base(
      'login-1',
      'GitHub 公司组织',
      ['login'],
      ['工作'],
      '绑定企业邮箱，已开启两步验证。',
      25 * min,
      {
        params: {
          'login.url': 'https://github.com/login',
          'login.username': 'zhangsan-dev',
          'login.password': { has: true },
        },
        ui: { source: 'manual', pinnedAt: Date.now() },
        uses: 18,
      },
    ),
    base(
      'login-2',
      '阿里云控制台',
      ['login'],
      ['工作'],
      '生产环境主账号，日常尽量用 RAM 子账号。',
      1 * day,
      {
        params: {
          'login.url': 'https://account.aliyun.com/',
          'login.username': 'ops@example.com',
          'login.password': { has: true },
        },
        custom: {
          f1: { name: '密保问题', sensitive: true, has: true },
        },
        ui: { source: 'manual' },
        uses: 11,
      },
    ),
    base(
      'login-3',
      '家庭 NAS 管理后台',
      ['login'],
      ['家里'],
      '内网地址访问，外网通过 Tailscale 回家。',
      4 * day,
      {
        params: {
          'login.url': 'http://192.168.1.20:5000',
          'login.username': 'homeadmin',
        },
        ui: { source: 'session', pendingSecrets: ['login.password'] },
        uses: 5,
      },
    ),
    base(
      'login-4',
      '物业缴费平台',
      ['login'],
      ['家里', '装修'],
      '水电燃气和装修押金都在这个小程序网页端查询。',
      12 * day,
      {
        params: {
          'login.url': 'https://property.example.cn/login',
          'login.username': '13800138000',
          'login.password': { has: true },
        },
        ui: { source: 'photo' },
        uses: 2,
      },
    ),
    base(
      'login-5',
      '幼儿园家长端',
      ['login'],
      ['孩子', '家里'],
      '查看每日通知、食谱和接送记录。',
      35 * day,
      {
        params: {
          'login.url': 'https://school.example.edu/parent',
          'login.username': 'lin_parent',
          'login.password': { has: true },
        },
        ui: { source: 'manual' },
        uses: 7,
      },
    ),
  ];

  return [...notes, ...logins];
}

function buildTags(items: VaultItemView[]): VaultTagView[] {
  const names = new Set<string>();
  for (const item of items) {
    if (item.del) continue;
    for (const tag of item.tags) names.add(tag);
  }
  const updated = hlc(Date.now());
  return Array.from(names).map((name, idx) => ({
    name,
    id: `tag-${idx + 1}`,
    kind: 'tag',
    label: name,
    parent: null,
    color: null,
    sort: idx,
    rev: 1,
    updated,
    del: null,
  }));
}

function cloneItem(item: VaultItemView): VaultItemView {
  return {
    ...item,
    types: [...item.types],
    tags: [...item.tags],
    params: { ...item.params },
    custom: Object.fromEntries(Object.entries(item.custom).map(([k, v]) => [k, { ...v }])),
    ui: { ...item.ui },
    local: { ...item.local },
  };
}

function applyCustomPatch(
  prev: Record<string, VaultCustomFieldView>,
  patch: VaultItemPatch['custom'],
): Record<string, VaultCustomFieldView> {
  if (!patch) return prev;
  const next = { ...prev };
  for (const [key, entry] of Object.entries(patch)) {
    if (entry === null) {
      delete next[key];
      continue;
    }
    const sensitive = entry.sensitive === true;
    next[key] = sensitive
      ? { name: entry.name, sensitive: true, has: Boolean(entry.value) || prev[key]?.has === true }
      : { name: entry.name, sensitive: false, value: entry.value ?? '' };
  }
  return next;
}

export function makeVaultMemoMock(scene: VaultMemoMockScene): VaultMemoClient {
  let items: VaultItemView[] = scene === 'empty' ? [] : makeInitialItems();
  let masterSet = true;
  let unlocked = scene !== 'locked';
  let expiresAt = unlocked ? Date.now() + 30 * 60_000 : undefined;
  let nextSeq = 100;
  let settings: VaultSettings = {
    autoLock: { value: 15, unit: 'minute' },
    ai: {
      organize: { enabled: true, route: null },
      search: { enabled: true, route: null },
    },
  };
  const drafts = new Map<string, VaultDraft>();

  const requireUnlocked = () => {
    if (!unlocked) throw new VaultLockedError();
  };

  const findItem = (id: string) => {
    const item = items.find((entry) => entry.id === id && !entry.del);
    if (!item) throw new Error(`条目不存在：${id}`);
    return item;
  };

  const filterItems = (filter: VaultItemFilter = {}) => {
    const q = filter.q?.trim().toLowerCase();
    return items
      .filter((item) => !item.del)
      .filter((item) => !filter.type || item.types.includes(filter.type))
      .filter((item) => !filter.tag || item.tags.includes(filter.tag))
      .filter((item) => !filter.source || item.ui.source === filter.source)
      .filter((item) => {
        if (filter.pending === undefined) return true;
        const pending = Array.isArray(item.ui.pendingSecrets) && item.ui.pendingSecrets.length > 0;
        return pending === filter.pending;
      })
      .filter((item) => {
        if (!q) return true;
        return (
          item.title.toLowerCase().includes(q)
          || item.note.toLowerCase().includes(q)
          || item.tags.some((t) => t.toLowerCase().includes(q))
        );
      })
      .sort((a, b) => b.updatedHlc.localeCompare(a.updatedHlc))
      .map(cloneItem);
  };

  const applyPatch = (base: VaultItemView, patch: VaultItemPatch): VaultItemView => {
    const now = Date.now();
    const nextParams = { ...base.params, ...(patch.params ?? patch.p ?? {}) };
    if (patch.secrets) {
      for (const [key, value] of Object.entries(patch.secrets)) {
        if (value === null) {
          delete nextParams[key];
        } else {
          nextParams[key] = { has: true };
        }
      }
    }
    const nextUi = { ...base.ui, ...(patch.ui ?? patch.u ?? {}) };
    if (patch.secrets && Array.isArray(nextUi.pendingSecrets)) {
      const filled = new Set(Object.entries(patch.secrets).filter(([, v]) => v !== null).map(([k]) => k));
      const remaining = nextUi.pendingSecrets.filter((k) => typeof k === 'string' && !filled.has(k));
      if (remaining.length > 0) {
        nextUi.pendingSecrets = remaining;
      } else {
        delete nextUi.pendingSecrets;
      }
    }
    return {
      ...base,
      rev: base.rev + 1,
      title: patch.title ?? patch.f?.title ?? base.title,
      note: patch.note ?? patch.f?.note ?? base.note,
      types: patch.types ? [...patch.types] : [...base.types],
      tags: patch.tags ? [...patch.tags] : [...base.tags],
      params: nextParams,
      custom: applyCustomPatch(base.custom, patch.custom ?? patch.x),
      ui: nextUi,
      local: { ...base.local, ...(patch.local ?? {}) },
      updatedHlc: hlc(now),
    };
  };

  return {
    async listItems(filter) {
      return filterItems(filter);
    },

    async getItem(id) {
      return cloneItem(findItem(id));
    },

    async createItem(patch) {
      const hasSecrets = Boolean(patch.secrets && Object.keys(patch.secrets).length > 0);
      if (hasSecrets) requireUnlocked();
      const now = Date.now();
      const id = patch.id ?? `item-${++nextSeq}`;
      const empty: VaultItemView = {
        id,
        rev: 0,
        title: '',
        note: '',
        types: ['note'],
        tags: [],
        params: {},
        custom: {},
        ui: { source: 'manual' },
        uses: 0,
        local: {},
        del: null,
        mergedInto: null,
        createdHlc: hlc(now),
        updatedHlc: hlc(now),
      };
      const created = applyPatch(empty, patch);
      items = [created, ...items];
      return cloneItem(created);
    },

    async updateItem(id, patch) {
      const hasSecrets = Boolean(patch.secrets && Object.keys(patch.secrets).length > 0);
      if (hasSecrets) requireUnlocked();
      const existing = findItem(id);
      const updated = applyPatch(existing, patch);
      items = items.map((entry) => (entry.id === id ? updated : entry));
      return cloneItem(updated);
    },

    async recordUse(id, delta) {
      const item = findItem(id);
      item.uses += delta;
      item.ui = { ...item.ui, lastUsedAt: Date.now() };
    },

    async deleteItem(id) {
      findItem(id);
      items = items.filter((entry) => entry.id !== id);
    },

    async reveal(id, _key) {
      requireUnlocked();
      findItem(id);
      return 'Tr0ub4dor&3';
    },

    async history(id): Promise<VaultHistoryItem[]> {
      findItem(id);
      const now = Date.now();
      return [
        { seq: 3, at: new Date(now - 10 * 60_000).toISOString(), fields: ['note', 'tags'] },
        { seq: 2, at: new Date(now - 2 * 3600_000).toISOString(), fields: ['note', 'tags'] },
        { seq: 1, at: new Date(now - 24 * 3600_000).toISOString(), fields: ['note', 'tags'] },
      ];
    },

    async listTags() {
      return buildTags(items);
    },

    async listTypes() {
      return BUILTIN_TYPE_VIEWS.map((t) => ({ ...t, params: t.params.map((p) => ({ ...p })) }));
    },

    async getSettings() {
      return {
        autoLock: { ...settings.autoLock },
        ai: {
          organize: { ...settings.ai.organize },
          search: { ...settings.ai.search },
        },
      };
    },

    async saveSettings(patch) {
      settings = {
        autoLock: { ...settings.autoLock },
        ai: {
          organize: { ...settings.ai.organize, ...(patch.ai?.organize ?? {}) },
          search: { ...settings.ai.search, ...(patch.ai?.search ?? {}) },
        },
      };
      return {
        autoLock: { ...settings.autoLock },
        ai: {
          organize: { ...settings.ai.organize },
          search: { ...settings.ai.search },
        },
      };
    },

    async unlockStatus() {
      return { masterSet, unlocked, ...(unlocked && expiresAt ? { expiresAt } : {}) };
    },

    async unlock(password) {
      if (password !== '1234') {
        throw new Error('主密码不对');
      }
      unlocked = true;
      expiresAt = Date.now() + 30 * 60_000;
      return { token: 'mock-unlock-token', expiresAt };
    },

    async lock() {
      unlocked = false;
      expiresAt = undefined;
    },

    async setMaster() {
      masterSet = true;
      unlocked = false;
      expiresAt = undefined;
    },

    async resetMaster() {
      masterSet = true;
      unlocked = false;
      expiresAt = undefined;
    },

    async organize(_input) {
      await sleep(600);
      const draft: VaultDraft = {
        draftId: `draft-${++nextSeq}`,
        title: '公司 VPN 账号',
        tags: ['工作'],
        types: ['login'],
        note: '## 连接说明\n\n- 地址：`https://vpn.example.com`\n- 账号：`zhangsan`\n- 密码：⟦秘密1⟧\n',
        params: {
          'login.url': 'https://vpn.example.com',
          'login.username': 'zhangsan',
        },
        secretSlots: [
          { key: 'login.password', placeholder: '⟦秘密1⟧' },
        ],
      };
      drafts.set(draft.draftId, draft);
      return draft;
    },

    async commitDraft(draftId, edits) {
      requireUnlocked();
      const draft = drafts.get(draftId);
      const now = Date.now();
      const id = `item-${++nextSeq}`;
      const params: Record<string, unknown> = { ...edits.params };
      if (draft?.secretSlots.some((slot) => slot.key === 'login.password') && !('login.password' in params)) {
        params['login.password'] = { has: true };
      }
      const custom: Record<string, VaultCustomFieldView> = {};
      if (edits.extraSecrets) {
        edits.extraSecrets.forEach((secret, idx) => {
          custom[`extra_${idx + 1}`] = { name: secret.name, sensitive: true, has: Boolean(secret.value) };
        });
      }
      const created: VaultItemView = {
        id,
        rev: 1,
        title: edits.title,
        note: edits.note,
        types: [...edits.types],
        tags: [...edits.tags],
        params,
        custom,
        ui: { source: 'session' },
        uses: 0,
        local: {},
        del: null,
        mergedInto: null,
        createdHlc: hlc(now),
        updatedHlc: hlc(now),
      };
      items = [created, ...items];
      drafts.delete(draftId);
      return { id };
    },

    async aiSearch(input) {
      const list = filterItems({ q: input.q, type: input.type });
      return { ids: list.map((item) => item.id).reverse(), fallback: false };
    },

    async uploadPhoto(_itemId, file) {
      return { id: 'att-mock', mime: file.type || 'image/jpeg', size: file.size };
    },
    async photoBlob() {
      // 示意图：浅色底上几行「手写」线条，截图时能看出原图区域
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300" viewBox="0 0 480 300"><rect width="480" height="300" fill="#e9e4da"/><g stroke="#6b6357" stroke-width="6" stroke-linecap="round"><path d="M40 60h260"/><path d="M40 110h380"/><path d="M40 160h320"/><path d="M40 210h200"/></g></svg>`;
      return new Blob([svg], { type: 'image/svg+xml' });
    },
    async replySecret(_sessionId, _cardId, values) {
      if (values) requireUnlocked();
    },
  };
}
