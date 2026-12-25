// 运行设置与引擎预览：?dev=features&view=<panel|capabilities|usage|health>&case=<normal|empty|loading|error|off>（&h=<px> 面板高度，&placement=wsl2 已保存为虚拟机，&active=wsl2 当前在虚拟机，&problem=<文字> 这次不能运行的原因，&import=<running|failed> 旧用量导入状态）
// 全部用合成数据拦截请求，不连服务端。off：系统健康没开启。
import { useMemo, useState } from 'react';
import {
  REQUIRED_CAPS,
  type CapabilityItem, type CapabilityOverview, type EngineDescriptor, type EngineMcpInfo, type EngineSessionView,
  type EngineSkillInfo, type EngineToolInfo,
} from '@cosyee/shared';
import type { EngineId } from '../core/api';
import { useFeatures, type FeatureSettings, type FeatureUpdate } from '../core/features';
import { EngineResources, EngineSessionPanel } from '../engine/EngineSessionPanel';
import { useEngineCatalog, useEngineSession } from '../engine/queries';
import { mockContextUsage, mockWorkspaces } from '../mock/shell';
import { CapabilityCenter } from '../ui/capabilities/CapabilityCenter';
import { DraftEnginePicker } from '../ui/composer/DraftEnginePicker';
import { DraftSetupPicker } from '../ui/composer/DraftSetupPicker';
import { ContextPanel } from '../ui/context/ContextPanel';
import { FeatureSection } from '../ui/features/FeatureSection';
import { SegmentedControl } from '../ui/kit';
import HealthPanel from '../ui/observability/HealthPanel';
import { UsageMigration } from '../ui/toolbox/UsageMigration';
import { UsageView } from '../usageService/UsageView';
import { demoAccount, synthetic } from '../usageService/synthetic';

const VIEWS = [
  { value: 'panel', label: '运行设置与引擎' }, { value: 'capabilities', label: '能力管理' },
  { value: 'usage', label: '用量明细' }, { value: 'health', label: '系统健康' },
] as const;
const CASES = [
  { value: 'normal', label: '正常' }, { value: 'empty', label: '空' }, { value: 'loading', label: '加载' },
  { value: 'error', label: '失败' }, { value: 'off', label: '未开启' },
] as const;
type View = typeof VIEWS[number]['value'];
type Case = typeof CASES[number]['value'];

const query = new URLSearchParams(location.search);
const pick = <T extends string>(items: readonly { value: T }[], key: string) =>
  items.find((item) => item.value === query.get(key))?.value ?? items[0]!.value;
const view: View = pick(VIEWS, 'view');
const scene: Case = pick(CASES, 'case');
const now = Date.now();

const place = (key: string) => (query.get(key) === 'wsl2' ? 'wsl2' : 'direct');
let settings: FeatureSettings = {
  features: {
    observability: { saved: scene !== 'off', active: scene !== 'off', locked: scene !== 'off' },
  },
  placement: { saved: place('placement'), active: place('active'), ...(query.get('problem') ? { problem: query.get('problem')! } : {}) },
};

const capabilities = [
  ...REQUIRED_CAPS.map((id) => ({ id, version: 1 })),
  { id: 'steer', version: 1 }, { id: 'fork', version: 1 },
  { id: 'images', version: 1, disabledReason: '命令行版本过低，升级后可用' },
];
const engine = (type: EngineId, label: string, reason?: string): EngineDescriptor => ({
  type, label, icon: type, contractVersion: 1, machine: 'local', available: !reason, reason, cliVersion: reason ? undefined : '1.4.0', capabilities,
});
const engines = [
  engine('claude', 'Claude'), engine('agy', 'Agy'), engine('codex', 'Codex'),
  engine('pi', 'Pi', '未找到命令行程序，请先安装并完成登录'),
  engine('codebuddy', 'CodeBuddy'), engine('dsh', 'DeepSeek Harness'), engine('kirocli', 'Kiro CLI', '虚拟机未启动'),
];
const session: EngineSessionView = {
  info: {
    sessionId: 'demo', account: { machine: 'local', type: 'pi', accountId: 'demo-a' }, cwd: '/demo', kind: 'chat', status: 'idle',
    model: 'atlas', effort: '', createdAt: now, lastActiveAt: now, resumable: true, epoch: 'e', lastSeq: 1,
    egress: { mode: 'proxy', state: 'ok', label: '工作区' }, resources: {},
  },
  capabilities,
};
const tools: EngineToolInfo[] = [
  { id: 'read', name: 'Read', source: 'builtin', category: 'read', description: '读取文件内容', enabled: true, visible: true },
  { id: 'shell', name: 'Shell', source: 'builtin', category: 'shell', description: '在工作目录执行命令', enabled: true, visible: true, locked: '引擎要求保留' },
  { id: 'edit', name: 'Edit', source: 'builtin', category: 'edit', enabled: false, visible: false },
  { id: 'mcp__design-documents__export_presentation_with_speaker_notes', name: 'export_presentation_with_speaker_notes',
    source: 'mcp', server: 'design-documents', category: 'other', enabled: true, visible: null },
];
const skills: EngineSkillInfo[] = [
  { id: 'review', name: 'review', description: '检查改动并指出问题', source: 'project', mode: 'on' },
  { id: 'release-notes', name: 'release-notes', description: '按提交记录整理发布说明', source: 'user', mode: 'user-invocable-only' },
];
const servers: EngineMcpInfo[] = [
  { name: 'design-documents', source: 'user', state: 'connected', toolIds: ['a', 'b', 'c'] },
  { name: 'issue-tracker', source: 'project', state: 'failed', error: '连接超时', toolIds: [] },
];

const capability: CapabilityItem = {
  id: 'contracts', name: 'contracts', kind: 'skill', range: 'project', origin: 'shared', description: '整理合同并提取关键条款',
  category: '办公', mode: 'manual', supportedModes: ['manual', 'resident', 'disabled', 'deferred'], version: '1', permission: 'read',
  keywords: ['合同', '条款'], keywordSource: 'local',
  facts: {
    route: 'document', reason: 'manual', registered: null, callable: false, visible: null, searchable: false, allowed: true,
    driver: { register: false, enumerate: true, visibility: false, activate: false, withdraw: false, nativeLoading: false },
  },
};
const overview: CapabilityOverview = {
  revision: 'r1',
  items: scene === 'empty' ? [] : [
    capability,
    { ...capability, id: 'contacts', name: 'contacts', kind: 'tool', origin: 'mcp', provider: 'address-book', range: 'session',
      locked: true, supportedModes: [], mode: 'resident', keywords: [], description: '查询通讯录', category: '协作',
      facts: { ...capability.facts, route: 'unmanaged', registered: true, callable: null, visible: false, reason: 'uncontrolled' } },
  ],
  limitations: [],
  events: scene === 'empty' ? [] : [
    { correlation: 'c0ffee01', name: 'contracts', stage: 'hit', at: now - 61_000, elapsedMs: 40 },
    { correlation: 'c0ffee01', name: 'contracts', stage: 'success', at: now - 60_000, elapsedMs: 820 },
    { correlation: 'c0ffee02', name: 'contacts', stage: 'denied', reason: 'policy', at: now - 20_000, elapsedMs: 12 },
  ] as CapabilityOverview['events'],
  summary: { text: '办公（合同）', estimatedTokens: 6, measuredTokens: null },
  settings: { summaryBudget: 512, allowDecision: false, allowAuxiliary: false, allowRecent: false },
  destinations: {}, consentVersion: 'c1',
};

const metric = (service: string, name: string, p50: number) =>
  ({ metric: name, service, at: now, status: '估算', n: 128, p50, p95: p50 * 3, p99: p50 * 5, error: 0.4 });
const none = scene === 'empty';
const historyCase = query.get('history');
const storage = query.get('persistence');
const reason = ['open', 'full', 'io', 'corrupt', 'newer', 'worker'].find(value => value === storage);
const legacy = historyCase === 'missing' || historyCase === '404';
const persistence = legacy ? undefined : {
  state: reason ? 'degraded' : storage === 'off' ? 'off' : 'healthy', reason,
  bytes: none || storage === 'off' ? 0 : 18 * 2 ** 20, limitBytes: 64 * 2 ** 20,
  lastWriteAt: none || storage === 'off' || reason ? undefined : now - 3000,
  windowMs: reason || storage === 'off' ? undefined : 11_000, lost: reason ? 4 : 0, recovered: reason === 'corrupt' || query.get('recovered') === '1',
};
const health = {
  persistence,
  health: {
    status: none ? 'unknown' : 'partial',
    rows: none ? [] : [
      { service: 'server', samples: 512, state: 'healthy', availability: { value: 0.998 } },
      { service: 'gateway', samples: 40, state: 'unavailable', availability: { value: 0.61 } },
    ],
  },
  rows: none ? [] : [metric('server', 'switch', 42), metric('server', 'text', 380), metric('gateway', 'queue', 12),
    { metric: 'runtime.accept', service: 'Runtime', name: '回合受理', unit: 'count', at: now, status: '实测', n: 36 }],
  resources: none ? undefined : { cores: { value: 16 }, memoryFree: { value: 9e9 }, memoryTotal: { value: 34e9 }, rss: { value: 4e8 } },
  stats: { dropped: 0, lost: 0, sourceLoss: none ? 0 : 3, deliveryLoss: 0 },
};
const restored = { recoveredAt: undefined, id: 'i3', rule: 'block', level: 'warning', at: now - 1_500_000, acknowledged: true, silentUntil: now + 1_800_000 };
const incidents = none ? [] : [
  ...(legacy ? [] : [restored]),
  { id: 'i1', rule: 'queue', level: 'warning', at: now - 1_200_000, acknowledged: false, silentUntil: 0 },
  { id: 'i2', rule: 'disk', level: 'attention', at: now - 7_200_000, acknowledged: true, silentUntil: 0, recoveredAt: now - 3_600_000 },
];

const ranges = new Map<string, [number, number]>([
  ['hour', [60, 60_000]], ['day', [24, 3_600_000]], ['week', [168, 3_600_000]],
  ['quarter', [90, 86_400_000]], ['year', [365, 86_400_000]],
]);
const metrics = none ? [] : [
  { id: 'experience.gap', metric: 'gap', service: 'experience', name: '输出间隔', unit: 'ms' },
  { id: 'runtime.stop', metric: 'runtime.stop', service: 'Runtime', name: '回合停止', unit: 'count' },
];
function healthHistory(body: Record<string, unknown>) {
  const range = ranges.get(String(body.range));
  const selected = metrics.find(item => item.id === body.metric);
  const status = Number(historyCase);
  if ([400, 403, 404, 503].includes(status) || !range || (body.metric !== undefined && !selected)) {
    return Response.json({ error: { message: '历史查询失败' } }, { status: [403, 404, 503].includes(status) ? status : 400 });
  }
  if (historyCase === 'missing') return {};
  const [length, widthMs] = range;
  const from = now - length * widthMs;
  const time = (index: number) => from + index * widthMs;
  const runs = none ? [] : [
    { startedAt: time(6), seenAt: time(10), endedAt: time(10), clean: true, current: false },
    { startedAt: time(13), seenAt: now - 900_000, endedAt: now - 900_000, clean: false, current: false },
    { startedAt: now - 600_000, seenAt: now, current: true },
  ];
  const slots = selected && Array.from({ length }, (_, i) => {
    const start = time(i);
    if (i < 3) return { start, state: 'unrecorded' };
    if (i < 6) return { start, state: 'removed' };
    if ((i >= 10 && i < 13) || (start >= now - 900_000 && start < now - 600_000)) return { start, state: 'stopped' };
    if (i === 8 || i % 17 === 0) return { start, state: 'empty' };
    const data = { start, state: 'data', n: 80 + i % 40 };
    if (selected.unit === 'count') return data;
    const p50 = 30 + i % 11 * 4;
    return { ...data, p50, p95: p50 * 3, p99: p50 * 5, max: p50 * 7, error: i % 7 ? 0 : 100 / data.n };
  });
  return { from, to: now, widthMs, metrics, slots, runs, persistence,
    stops: { clean: none ? 0 : 1, unclean: none ? 0 : 1, starts: runs.length },
    alerts: incidents.filter(row => row.at >= from && !row.recoveredAt) };
}

function healthAction(action: { op: string; id?: string }) {
  if (action.op === 'list') return { rows: incidents.filter(item => item !== restored) };
  const row = incidents.find(item => item.id === action.id);
  if (!row) return Response.json({}, { status: 400 });
  if (action.op === 'expand') return [];
  if (action.op === 'preview' || action.op === 'export') return { summary: row, evidence: [], truncated: true, collecting: false };
  if (action.op === 'ack') row.acknowledged = true;
  if (action.op === 'mute') row.silentUntil = Date.now() + 3_600_000;
  return { ok: true };
}

const list = <T,>(items: T[]) => (none ? [] : items);
function answer(path: string, body: Record<string, unknown>): unknown {
  if (path === '/api/features') {
    const update = body as unknown as FeatureUpdate;
    if ('placement' in update) settings = { ...settings, placement: { ...settings.placement, saved: update.placement } };
    else if (update.id) {
      const { features } = settings;
      settings = { ...settings, features: { ...features, [update.id]: { ...features[update.id], saved: update.enabled } } };
    }
    return settings;
  }
  if (path === '/api/engines') return engines;
  if (path.startsWith('/api/engine/sessions/')) return session;
  if (/^\/api\/engines\/[^/]+\/tools$/.test(path)) return list(tools);
  if (/^\/api\/engines\/[^/]+\/skills$/.test(path)) return list(skills);
  if (/^\/api\/engines\/[^/]+\/mcp$/.test(path)) return list(servers);
  if (/^\/api\/engines\/[^/]+\/policy$/.test(path)) return {};
  if (path === '/api/capabilities/view') return overview;
  if (path === '/api/decision-engine') return { revision: 'd1', endpoints: [], defaults: {}, status: {} };
  if (path === '/api/usage-v2/status') {
    const state = query.get('import');
    return { enabled: true, failure: null, adoption: { running: state === 'running', ...(state === 'failed' && { error: '未完成' }) } };
  }
  if (path === '/api/usage-v2/migrate') { query.set('import', 'running'); return {}; }
  if (path === '/api/observability/overview') return health;
  if (path === '/api/observability/history') return healthHistory(body);
  if (path === '/api/observability/action') return healthAction(body.action as { op: string; id?: string });
  return undefined;
}

const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const { pathname } = new URL(input instanceof Request ? input.url : String(input), location.origin);
  const result = answer(pathname, typeof init?.body === 'string' ? JSON.parse(init.body) : {});
  if (result === undefined) {
    return pathname.startsWith('/api/') ? Response.json({ error: { message: '预览页没有这项数据' } }, { status: 404 }) : realFetch(input, init);
  }
  if (scene === 'loading') return new Promise<Response>(() => {});
  // &resources=closed|error：会话未启动，或只有工具、Skill、MCP 读取失败
  if (/\/(tools|skills|mcp)$/.test(pathname)) {
    const kind = query.get('resources');
    if (kind === 'closed') return Response.json({ error: { code: 'SESSION_CLOSED', message: '会话未登记', retryable: false } }, { status: 409 });
    if (kind === 'error') return Response.json({ error: { code: 'INTERNAL', message: '服务暂不可用', retryable: true } }, { status: 503 });
  }
  if (scene === 'error') return Response.json({ error: { code: 'INTERNAL', message: '服务暂不可用', retryable: true } }, { status: 503 });
  return result instanceof Response ? result : Response.json(result);
};

const noop = () => {};

function PanelPreview() {
  const control = useFeatures(true);
  const on = scene !== 'off';
  const catalog = useEngineCatalog(on);
  const engineSession = useEngineSession(on ? 'demo' : undefined);
  const [picked, setPicked] = useState<EngineId>('pi');
  const usage = useMemo(() => (on ? { ...mockContextUsage, toolsManaged: false as const, tools: [], disabledTools: [], mcpServers: [] } : mockContextUsage), [on]);
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: 24 }}>
      <div className="features-dev-panel" style={{ flex: '0 1 340px', minWidth: 0, height: Number(query.get('h')) || 820, display: 'flex', flexDirection: 'column' }}>
        <ContextPanel
          usage={usage} tools={on ? [] : undefined} loading={false} onRefresh={noop} onCompact={noop}
          featureSection={<FeatureSection {...control} />}
          enginePanel={on ? <EngineSessionPanel session={engineSession} showMcp /> : undefined}
          resourcePanel={on ? (
            <EngineResources type="pi" capabilities={capabilities} view={engineSession.data} onSaved={engineSession.reload} />
          ) : undefined}
        />
      </div>
      <div style={{ flex: '1 1 300px', minWidth: 0, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 24, justifyItems: 'start' }}>
        <DraftEnginePicker value={picked} onChange={setPicked} engines={catalog.data} />
        <div style={{ paddingTop: 480 }}>
          <DraftSetupPicker
            engine={picked} onEngineChange={setPicked} engines={catalog.data}
            workspace={{
              workspaces: mockWorkspaces.slice(0, 2), currentWorkspace: mockWorkspaces[0]!.path,
              onSelectWorkspace: noop, onOpenFolder: noop, onMoveToTop: noop, onRemove: noop,
            }}
          />
        </div>
      </div>
    </div>
  );
}

function UsagePreview() {
  const port = useMemo(() => {
    const base = synthetic(scene === 'empty' || scene === 'error' ? scene : 'normal');
    return scene === 'loading' ? { ...base, query: () => new Promise<never>(noop) } : base;
  }, []);
  return <><UsageMigration /><UsageView port={port} entry={demoAccount} /></>;
}

function go(key: 'view' | 'case', value: string) {
  query.set(key, value);
  location.search = query.toString();
}

export default function FeaturesDev() {
  return (
    <div style={{ height: '100dvh', overflow: 'auto', padding: 16, boxSizing: 'border-box' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginBottom: 16 }}>
        <SegmentedControl size="sm" aria-label="预览内容" items={VIEWS} value={view} onChange={(value) => go('view', value)} />
        <SegmentedControl size="sm" aria-label="数据状态" items={CASES} value={scene} onChange={(value) => go('case', value)} />
      </div>
      {scene === 'off' && view !== 'panel' ? <p>功能未开启，界面里没有这个入口。</p>
        : view === 'panel' ? <PanelPreview />
          : view === 'capabilities' ? <CapabilityCenter session="demo" workspace="/demo" engine="Pi" onClose={noop} onChange={noop} />
            : view === 'usage' ? <UsagePreview /> : <HealthPanel />}
    </div>
  );
}
