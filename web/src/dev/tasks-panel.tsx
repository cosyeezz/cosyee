// 定时任务面板真实组件验收页（?dev=tasks-panel）
// ?scene=list|empty|error 切换数据，?tab=system 打开系统任务页签，?form=new|edit 直接打开表单，?theme=dark|light 切换主题。
// 假 client 同步返回数据（截图会冻结计时器），操作只改内存里的列表。
import { useLayoutEffect, useMemo, useState } from 'react';
import type { ScheduleJobSnapshot, ScheduleRunRecord, ScheduleTask, ScheduleTaskRun, ScheduleTaskSpec } from '@cosyee/shared';
import type { ModelSources } from '../ui/context/ModelRoutePicker';
import TasksPanel, { type TasksClient } from '../ui/tasks/TasksPanel';
import type { TaskSessionOption } from '../ui/tasks/types';

type Scene = 'list' | 'empty' | 'error';
const SCENES: Scene[] = ['list', 'empty', 'error'];

const NOW = Date.now();
const M = 60_000;

const SESSIONS: TaskSessionOption[] = [
  { id: 's-oracle', title: 'Oracle 抢 ARM 实例', cwd: 'F:/projects/oracle', updatedAt: NOW - 5 * M },
  { id: 's-app', title: '主应用迭代', cwd: 'F:/Cosyee', updatedAt: NOW - 60 * M },
  { id: 's-blog', title: '博客改版', cwd: 'F:/projects/blog', updatedAt: NOW - 600 * M },
];

const base = (over: Partial<ScheduleTaskSpec>): ScheduleTaskSpec => ({
  name: '',
  enabled: true,
  trigger: { type: 'interval', everyMs: 5 * M },
  stop: { maxConsecutiveFailures: 5 },
  missed: 'skip',
  backoff: true,
  judge: { type: 'exit' },
  notify: { on: ['attention', 'stopped', 'failure'], channels: ['app'] },
  payload: { kind: 'script', shell: 'pwsh', command: '' },
  ...over,
});

const TASKS: ScheduleTask[] = [
  {
    id: 't1',
    spec: base({
      name: 'Oracle ARM 抢机（首尔）',
      trigger: { type: 'interval', everyMs: 2 * M },
      stop: { onSuccess: true, maxConsecutiveFailures: 0 },
      judge: { type: 'match', pattern: 'PROVISIONING|RUNNING' },
      notify: { on: ['success', 'stopped'], channels: ['app', 'system', 'session'], sessionId: 's-oracle' },
      payload: {
        kind: 'script',
        shell: 'pwsh',
        command: 'oci compute instance launch --availability-domain "AP-SEOUL-1-AD-1" --shape VM.Standard.A1.Flex --shape-config \'{"ocpus":4,"memoryInGBs":24}\' --from-json file://launch.json',
        cwd: 'F:/projects/oracle',
        vaultRefs: [{ itemId: 'oci-key', key: 'private_key', env: 'OCI_CLI_KEY_CONTENT' }],
      },
      window: { start: '00:00', end: '23:59' },
    }),
    state: { nextAt: NOW + 47_000, lastRunAt: NOW - 73_000, runCount: 318, consecutiveFailures: 0, lastStatus: 'fail' },
    createdAt: NOW - 3 * 86400_000,
    updatedAt: NOW - 86400_000,
  },
  {
    id: 't2',
    spec: base({
      name: '每日 CI 巡检',
      trigger: { type: 'cron', expr: '0 9 * * 1-5' },
      missed: 'once',
      judge: { type: 'report' },
      payload: { kind: 'agent', prompt: '检查 GitHub 上主仓库最近 24 小时的流水线，有失败就总结原因并给出修复建议。', cwd: 'F:/Cosyee', backend: 'codex', account: 'codex-1', model: 'gpt-5.5', session: 'new', readOnly: true },
    }),
    state: { nextAt: NOW + 15 * 3600_000, lastRunAt: NOW - 9 * 3600_000, runCount: 21, consecutiveFailures: 0, lastStatus: 'attention' },
    createdAt: NOW - 30 * 86400_000,
    updatedAt: NOW - 30 * 86400_000,
  },
  {
    id: 't3',
    spec: base({
      name: '提醒：看实例是否创建成功',
      trigger: { type: 'once', at: NOW + 50 * M },
      missed: 'once',
      payload: { kind: 'remind', sessionId: 's-oracle', text: '该检查 Oracle 实例是否创建成功了，顺便把公网 IP 记到笔记里。' },
    }),
    state: { nextAt: NOW + 50 * M, runCount: 0, consecutiveFailures: 0 },
    createdAt: NOW - 10 * M,
    updatedAt: NOW - 10 * M,
  },
  {
    id: 't4',
    spec: base({
      name: 'VPS 保活 ping',
      enabled: false,
      trigger: { type: 'interval', everyMs: 30 * M },
      judge: { type: 'change' },
      payload: { kind: 'script', shell: 'bash', command: 'curl -fsS https://keepalive.example.com/ping' },
    }),
    state: { nextAt: null, lastRunAt: NOW - 2 * 86400_000, runCount: 96, consecutiveFailures: 5, lastStatus: 'fail', stoppedReason: '连续失败 5 次，已自动暂停' },
    createdAt: NOW - 20 * 86400_000,
    updatedAt: NOW - 2 * 86400_000,
  },
];

const RUN_OUT = `Launching instance VM.Standard.A1.Flex in AP-SEOUL-1-AD-1 …
ServiceError:
{
  "code": "InternalError",
  "message": "Out of host capacity.",
  "opc-request-id": "3F1A…/9C2B"
}`;

const RUNS: Record<string, ScheduleTaskRun[]> = {
  t1: Array.from({ length: 8 }, (_, i) => ({
    id: `r1-${i}`,
    taskId: 't1',
    startedAt: NOW - 73_000 - i * 2 * M,
    endedAt: NOW - 73_000 - i * 2 * M + 4200 + i * 130,
    status: 'fail' as const,
    summary: 'Out of host capacity.',
    output: RUN_OUT,
  })),
  t2: [
    { id: 'r2-0', taskId: 't2', startedAt: NOW - 9 * 3600_000, endedAt: NOW - 9 * 3600_000 + 184_000, status: 'attention', summary: '2 条流水线失败：web 单测超时、desktop 签名证书过期，需要你更新证书', sessionId: 's-app' },
    { id: 'r2-1', taskId: 't2', startedAt: NOW - 33 * 3600_000, endedAt: NOW - 33 * 3600_000 + 92_000, status: 'ok', summary: '全部通过', sessionId: 's-app' },
  ],
  t4: [{ id: 'r4-0', taskId: 't4', startedAt: NOW - 2 * 86400_000, endedAt: NOW - 2 * 86400_000 + 10_000, status: 'timeout', summary: '10 秒内无响应' }],
};

const job = (over: Partial<ScheduleJobSnapshot> & Pick<ScheduleJobSnapshot, 'id' | 'title' | 'group'>): ScheduleJobSnapshot => ({
  baseId: over.id,
  owner: over.group,
  lane: 'memory',
  cost: 'low',
  critical: false,
  paused: false,
  enabled: true,
  running: false,
  nextAt: NOW + 30_000,
  lastRunAt: NOW - 30_000,
  lastDurationMs: 12,
  lastError: null,
  runCount: 120,
  skipCount: 0,
  attempt: 0,
  kind: 'internal',
  ...over,
});

const JOBS: ScheduleJobSnapshot[] = [
  job({ id: 'accounts.resetProbe', title: 'Claude 额度重置探测', group: 'account', lane: 'process', cost: 'high', nextAt: NOW + 4 * M, lastDurationMs: 3400 }),
  job({ id: 'claude.retryPoll', title: '限流重试轮询', group: 'account', lane: 'memory', nextAt: NOW + 20_000 }),
  job({ id: 'delegate.quota', title: '委派额度刷新', group: 'account', lane: 'network', cost: 'medium', lastError: 'codex: 401 Unauthorized', attempt: 2 }),
  ...['a1f3', 'b72c', 'c09e'].map((k, i) => job({ id: `runner.idle:${k}`, baseId: 'runner.idle', key: `session:${k}`, title: '会话空闲回收', group: 'session', nextAt: NOW + (i + 3) * M })),
  ...['p1', 'p2'].map((k) => job({ id: `acp.sweep:${k}`, baseId: 'acp.sweep', key: k, title: '进程池清理', group: 'delegate', lane: 'process', cost: 'medium' })),
  job({ id: 'mail.sync', title: '邮件后台同步', group: 'mail', lane: 'network', cost: 'medium', running: true }),
  job({ id: 'collab.mailbox.redeliver', title: '信箱重投', group: 'collab', lane: 'network', critical: true }),
  job({ id: 'collab.peers', title: '对端在线探测', group: 'collab', lane: 'network', paused: true, nextAt: null }),
  ...['Google · a@example.com', 'GitHub · octo', 'Microsoft · b@example.com'].map((account, i) => job({
    id: `browser.keepLogin.refresh:profile-${i}`, baseId: 'browser.keepLogin.refresh', key: `profile-${i}`,
    title: `登录态续期：${account}`, group: 'browser', lane: 'network', paused: i === 1,
    nextAt: i === 1 ? null : NOW + (i + 2) * M,
  })),
  job({ id: 'browser.cast', title: '投屏帧轮询', group: 'browser', kind: 'observe', nextAt: null, intervalMs: 1000, note: '1 秒强实时轮询，留在原处，只登记在这里' }),
  job({ id: 'tailnet.watch', title: 'Tailscale 状态监视', group: 'tailnet', lane: 'process', cost: 'medium' }),
  job({ id: 'ledger.flush', title: '账本落盘', group: 'infra', lane: 'disk', critical: true, nextAt: NOW + 4000 }),
  job({ id: 'server.wsHeartbeat', title: 'WebSocket 心跳', group: 'infra', kind: 'observe', nextAt: null, intervalMs: 30_000, note: '连接级心跳，强实时' }),
];

const HISTORY: ScheduleRunRecord[] = Array.from({ length: 6 }, (_, i) => ({
  startedAt: NOW - (6 - i) * 4 * M,
  endedAt: NOW - (6 - i) * 4 * M + 3000 + i * 200,
  status: i === 3 ? 'error' : 'ok',
  ...(i === 3 ? { error: 'spawn claude ENOENT' } : {}),
}));

function makeClient(scene: Scene): TasksClient {
  let tasks = scene === 'empty' ? [] : TASKS.map((t) => ({ ...t }));
  const fail = () => { throw new Error('连接服务失败：ECONNREFUSED 127.0.0.1:7878'); };
  return {
    list: async () => (scene === 'error' ? fail() : tasks),
    create: async (spec) => {
      const t: ScheduleTask = { id: `t${Date.now()}`, spec, state: { nextAt: NOW + 5 * M, runCount: 0, consecutiveFailures: 0 }, createdAt: Date.now(), updatedAt: Date.now() };
      tasks = [t, ...tasks];
      return t;
    },
    update: async (id, spec) => {
      tasks = tasks.map((t) => (t.id === id ? { ...t, spec } : t));
      return tasks.find((t) => t.id === id)!;
    },
    remove: async (id) => { tasks = tasks.filter((t) => t.id !== id); },
    pause: async (id) => { tasks = tasks.map((t) => (t.id === id ? { ...t, spec: { ...t.spec, enabled: false } } : t)); },
    resume: async (id) => { tasks = tasks.map((t) => (t.id === id ? { ...t, spec: { ...t.spec, enabled: true }, state: { ...t.state, stoppedReason: undefined, nextAt: NOW + 5 * M } } : t)); },
    runNow: async () => {},
    runs: async (id) => RUNS[id] ?? [],
    runDetail: async (runId) => Object.values(RUNS).flat().find((r) => r.id === runId)!,
    cronPreview: async (expr) => {
      if (expr.trim().split(/\s+/).length !== 5) throw new Error('需要 5 段：分 时 日 月 周');
      return [1, 2, 3].map((d) => NOW + d * 86400_000);
    },
    internal: async () => (scene === 'error' ? fail() : JOBS),
    internalHistory: async () => HISTORY,
    internalAction: async () => {},
    machines: async () => ['office-pc', 'home-nas'],
  };
}

const MODEL_SOURCES: ModelSources = {
  accounts: [
    { backend: 'claude', group: 'claude', id: 'demo', label: '预览 Claude' },
    { backend: 'codex', group: 'codex', id: 'codex-1', label: '预览 Codex' },
  ],
  defaultAccounts: { claude: 'demo', codex: 'codex-1' },
  claudeModels: { demo: { list: [{ value: 'sonnet', displayName: 'Sonnet' }], map: null } },
  delegateModels: {
    'codex:codex-1': {
      list: { models: [{ value: 'gpt-5.5', displayName: 'GPT-5.5', efforts: ['low', 'high'] }], current: null, at: NOW },
      error: null, loading: false,
    },
  },
  onLoadClaude: () => {},
  onLoadDelegate: () => {},
};

export default function TasksPanelDevPage() {
  const params = new URLSearchParams(location.search);
  const [scene, setScene] = useState<Scene>(() => (SCENES.includes(params.get('scene') as Scene) ? (params.get('scene') as Scene) : 'list'));
  const [theme, setTheme] = useState<'dark' | 'light'>(() => (params.get('theme') === 'light' ? 'light' : 'dark'));
  const tab = params.get('tab') === 'system' ? 'system' : 'mine';
  const form = params.get('form');
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  const client = useMemo(() => makeClient(scene), [scene]);

  // ?form=new|edit：数据到了之后点开表单，便于直接截表单
  useLayoutEffect(() => {
    if (!form) return;
    const t = window.setTimeout(() => {
      const label = form === 'edit' ? '编辑' : '新建任务';
      const btn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.getAttribute('aria-label') === label || b.textContent?.trim() === label);
      btn?.click();
    }, 300);
    return () => window.clearTimeout(t);
  }, [form, scene]);

  return (
    <div style={{ padding: 16, display: 'flex', gap: 8, fontSize: 12 }}>
      {SCENES.map((s) => (
        <button key={s} type="button" aria-pressed={scene === s} onClick={() => setScene(s)}>{s}</button>
      ))}
      <button type="button" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? '浅色' : '深色'}</button>
      <TasksPanel key={scene} open onClose={() => undefined} sessions={SESSIONS} currentSessionId="s-oracle" client={client} modelSources={MODEL_SOURCES} initialTab={tab} />
    </div>
  );
}
