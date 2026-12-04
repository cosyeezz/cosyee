// 上下文面板统一预览页：
// ?dev=panel&block=<skills|tools|mcp|subagents|video|evolve|usage|overview|compact>&state=<normal|empty|loading|error|long>&theme=<dark|light>&w=<px>
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  BUILTIN_PRICES,
  type CachePoint,
  type CompactMark,
  type ContextMcpServer,
  type ContextSkill,
  type ContextUsage,
  type EvolveSummary,
  type EvolveTarget,
  type SkillMode,
  type SubagentCost,
  type SubagentState,
  type SubagentTypeInfo,
  type ToolStats,
  type Turn,
  type VideoSettings,
  type VideoStatus,
} from '@cosyee/shared';
import rawSnapshot from '../mock/panel-snapshot.json';
import { ContextPanel } from '../ui/context/ContextPanel';
import type { Billing } from '../ui/context/UsageSection';

const BLOCKS = ['skills', 'tools', 'mcp', 'subagents', 'video', 'evolve', 'usage', 'overview', 'compact'] as const;
type BlockName = (typeof BLOCKS)[number];
type StateName = 'normal' | 'empty' | 'loading' | 'error' | 'long';

const STATES: readonly StateName[] = ['normal', 'empty', 'loading', 'error', 'long'];
const SUPPORTED: Record<BlockName, readonly StateName[]> = {
  skills: ['normal', 'empty', 'long'],
  tools: ['normal', 'empty', 'long'],
  mcp: ['normal', 'empty', 'loading', 'error', 'long'],
  subagents: ['normal', 'empty', 'error', 'long'],
  video: ['normal', 'empty', 'loading', 'error', 'long'],
  evolve: ['normal', 'empty', 'loading', 'long'],
  usage: ['normal', 'empty', 'long'],
  overview: ['normal', 'empty', 'loading', 'long'],
  compact: ['normal', 'empty', 'long'],
};

const FOLD_TITLE_TO_BLOCK: Record<string, BlockName> = {
  Skills: 'skills',
  工具: 'tools',
  MCP: 'mcp',
  子代理: 'subagents',
  视频: 'video',
  自我优化: 'evolve',
};

interface PanelSnapshot {
  usage: ContextUsage;
  tools: string[];
  toolStats: ToolStats;
  model: string;
  billing: Billing;
  cache: CachePoint[];
  compactions: CompactMark[];
  turns: Turn[];
  subCosts: SubagentCost[];
  subagents: SubagentState;
  evolve: EvolveSummary;
  video: VideoStatus;
}

const SNAPSHOT = rawSnapshot as unknown as PanelSnapshot;

function parseParams() {
  const sp = new URLSearchParams(location.search);
  const rawBlock = sp.get('block') as BlockName | null;
  const block: BlockName | null = rawBlock && BLOCKS.includes(rawBlock) ? rawBlock : null;
  const rawState = sp.get('state') as StateName | null;
  const requestedState: StateName = rawState && STATES.includes(rawState) ? rawState : 'normal';
  const degraded = block !== null && !SUPPORTED[block].includes(requestedState);
  const state: StateName = degraded ? 'normal' : requestedState;
  const theme: 'dark' | 'light' = sp.get('theme') === 'light' ? 'light' : 'dark';
  const rawW = Number(sp.get('w'));
  const width = Number.isFinite(rawW) && rawW >= 200 && rawW <= 1200 ? Math.round(rawW) : 340;
  return { block, requestedState, state, degraded, theme, width };
}

function buildVideoStatus(state: StateName): VideoStatus {
  const base: VideoStatus = structuredClone(SNAPSHOT.video);
  if (state === 'empty') return { ...base, platforms: [], cacheBytes: 0, jobs: [] };
  if (state === 'long') {
    const until = Date.now() + 18 * 60_000;
    return {
      ...base,
      settings: { proxy: 'socks5://proxy.internal-network-gateway.example.local:10808', maxMinutes: 120, dailyLimit: 99 },
      cacheBytes: 1_542_000_000,
      platforms: base.platforms.map((p, i) => ({
        ...p,
        today: Math.min(p.limit, 12 + i * 5),
        cooldownUntil: i < 2 ? until : null,
        cooldownReason: i < 2 ? '触发平台频率限制，正在冷却等待重试' : undefined,
      })),
    };
  }
  return base;
}

let mockInstalled = false;
function installPanelFetchMock(state: StateName, evolveSummary: EvolveSummary | null) {
  if (mockInstalled) return;
  mockInstalled = true;
  let videoStatus = buildVideoStatus(state);
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

    if (url.includes('/api/video/status')) {
      if (state === 'loading') return new Promise<Response>(() => {});
      if (state === 'error') return new Response('mock video error', { status: 500 });
      return json(videoStatus);
    }
    if (url.includes('/api/video/settings')) {
      const patch = init?.body ? (JSON.parse(String(init.body)) as Partial<VideoSettings>) : {};
      videoStatus = { ...videoStatus, settings: { ...videoStatus.settings, ...patch } };
      return json(videoStatus.settings);
    }
    if (url.includes('/api/video/cache/clear')) {
      videoStatus = { ...videoStatus, cacheBytes: 0 };
      return json({ ok: true });
    }
    if (url.includes('/api/video/')) return json({ ok: true });
    if (url.includes('/api/evolve/issues')) return json({ issues: [], summary: evolveSummary });
    if (url.includes('/api/evolve/changes')) return json({ changes: [] });
    if (url.includes('/api/evolve/list')) return json({ files: [] });
    if (url.includes('/api/evolve/')) return json({ ok: true });
    return realFetch(input, init);
  };
}

function buildScenario(block: BlockName | null, state: StateName) {
  const usage: ContextUsage = structuredClone(SNAPSHOT.usage);
  let tools = [...SNAPSHOT.tools];
  let toolStats: ToolStats | null = structuredClone(SNAPSHOT.toolStats);
  let cache: CachePoint[] = structuredClone(SNAPSHOT.cache);
  let turns: Turn[] = structuredClone(SNAPSHOT.turns);
  let compactions: CompactMark[] = structuredClone(SNAPSHOT.compactions);
  let subCosts: SubagentCost[] | null = structuredClone(SNAPSHOT.subCosts);
  const subagents: SubagentState = structuredClone(SNAPSHOT.subagents);
  let evolve: EvolveSummary | null = structuredClone(SNAPSHOT.evolve);
  let panelUsage: ContextUsage | null = usage;
  let loading = false;
  let mcpBusy: string | null = null;
  let compactDisabled = false;
  let toolDraftDirty = false;

  const is = (b: BlockName) => block === null || block === b;

  if (state === 'empty') {
    if (block === 'overview') panelUsage = null;
    if (is('skills')) usage.skills = [];
    if (is('tools')) {
      tools = [];
      usage.toolLoad = {};
      usage.toolTokens = [];
      usage.disabledTools = [];
      toolStats = { sessions: 0, counts: {}, skills: {}, at: Date.now() };
    }
    if (is('mcp')) usage.mcpServers = [];
    if (is('subagents')) {
      subagents.agents = [];
      subagents.accounts = [];
    }
    if (is('evolve')) evolve = { ...SNAPSHOT.evolve, due: [], targets: [] };
    if (is('usage')) {
      cache = [];
      turns = [];
      compactions = [];
      subCosts = [];
    }
    if (is('compact')) {
      usage.untilAutocompact = null;
      usage.compactWindow = null;
      compactDisabled = true;
    }
  } else if (state === 'loading') {
    if (block === null || block === 'overview') {
      panelUsage = null;
      loading = true;
    }
    if (block === 'mcp' && usage.mcpServers && usage.mcpServers.length > 0) {
      mcpBusy = usage.mcpServers[0].name;
    }
    if (block === 'evolve') evolve = null;
  } else if (state === 'error') {
    if (is('mcp')) {
      usage.mcpServers = [
        { name: 'broken-mcp-server', status: 'failed', tokens: 0, tools: [] },
        { name: 'auth-expired-server', status: 'needs-auth', tokens: 0, tools: [] },
        ...(usage.mcpServers ?? []),
      ];
    }
    if (is('subagents')) {
      const quota = '额度已用完，约 3h24m 后重置';
      subagents.routeStatus = {
        default: { ok: false, reason: quota },
        'agent:Explore': { ok: false, reason: quota },
      };
      subagents.fallbackReason = '默认委派账号额度不足';
      subagents.probeStale = [{ backend: 'agy', from: '1.5.20', to: '1.5.21' }];
    }
  } else if (state === 'long') {
    if (is('overview') || is('compact')) {
      usage.usedTokens = 1_845_200;
      usage.totalTokens = 2_000_000;
      usage.percent = 92.26;
      usage.untilAutocompact = 1_098_400;
      usage.compactWindow = 1_000_000;
      usage.resetPending = true;
    }
    if (is('skills')) {
      const extra: ContextSkill[] = Array.from({ length: 14 }, (_, i) => ({
        name: `workspace-plugin-${i + 1}:extremely-long-skill-identifier-for-overflow-stress-test-${i + 1}`,
        mode: (['on', 'user-invocable-only', 'off'] as SkillMode[])[i % 3],
        tokens: i % 3 === 0 ? 450 + i * 120 : null,
        source: 'plugin',
        description: '超长技能描述用于验证窄面板下的截断、换行与悬浮提示表现。',
      }));
      usage.skills = [...(usage.skills ?? []), ...extra];
    }
    if (is('tools')) {
      usage.resetPending = true;
      for (let i = 1; i <= 12; i++) {
        const name = `EnterpriseWorkspaceLongToolNameHandler_${i}`;
        tools.push(name);
        usage.toolLoad = {
          ...(usage.toolLoad ?? {}),
          [name]: { load: i % 2 ? 'resident' : 'deferred', ...(i % 3 === 0 ? { loaded: true as const } : {}), source: 'session' },
        };
        usage.toolTokens = [
          ...(usage.toolTokens ?? []),
          { name, tokens: 1200 + i * 310, ...(i % 2 === 0 ? { deferred: true as const } : {}), ...(i % 3 === 0 ? { loaded: true as const } : {}) },
        ];
        if (toolStats) toolStats.counts[name] = 1200 + i * 950;
      }
    }
    if (is('mcp')) {
      const extra: ContextMcpServer[] = Array.from({ length: 8 }, (_, i) => ({
        name: `enterprise-long-mcp-gateway-service-cluster-node-${i + 1}`,
        status: i === 0 ? 'failed' : i === 1 ? 'needs-auth' : 'connected',
        tokens: 8_400 + i * 1_500,
        tools: Array.from({ length: 4 }, (__, j) => ({
          name: `execute_very_long_remote_operation_endpoint_${i}_${j}`,
          tokens: 1_200 + j * 300,
        })),
      }));
      usage.mcpServers = [...(usage.mcpServers ?? []), ...extra];
    }
    if (is('subagents')) {
      const extra: SubagentTypeInfo[] = Array.from({ length: 10 }, (_, i) => ({
        name: `custom-enterprise-subagent-specialist-role-name-${i + 1}`,
        description: '这是一个非常长的子代理说明文本，用来检查两行截断、标签换行和窄宽下的整体排版稳定性。',
        source: 'userSettings',
        readOnly: i % 2 === 0,
      }));
      subagents.agents = [...(subagents.agents ?? []), ...extra];
    }
    if (is('evolve') && evolve) {
      const longTargets = Array.from({ length: 10 }, (_, i) => `skill:long-plugin-target-name-${i + 1}` as EvolveTarget);
      evolve = {
        ...evolve,
        due: longTargets.slice(0, 6),
        targets: [
          ...evolve.targets,
          ...longTargets.map((target, i) => ({
            target,
            label: `技能: ultra-long-evolve-target-identifier-${i + 1}`,
            count: 5 + i * 2,
            severe: i % 3 === 0,
            due: i < 6,
          })),
        ],
      };
    }
    if (is('usage')) {
      cache = Array.from({ length: 16 }, (_, i) => ({
        id: `lm${i}`,
        turn: Math.floor(i / 2),
        read: i * 12_000,
        create: 6_500 + (i % 3) * 4_000,
        input: 320,
        output: 880,
        rate: i === 0 ? 0 : Math.min(98, 65 + i * 2),
        model: 'claude-sonnet-4-5-20250929',
      }));
      subCosts = [
        ...(subCosts ?? []),
        ...Array.from({ length: 5 }, (_, i) => ({
          agentId: `ag-long-${i}`,
          toolUseId: `sub-long-${i}`,
          agentType: `long-running-specialist-agent-${i + 1}`,
          source: 'agy' as const,
          requests: 6 + i,
          cost: { input: 0.42, write: 0.25, read: 0.18, output: 0.31 },
          uncached: 1.85,
          unpriced: 0,
          models: ['gemini-4-neon'],
          points: [{ id: `lp${i}`, turn: i, input: 42_000, create: 0, read: 18_000, output: 1_200, rate: 30, model: 'gemini-4-neon', estimated: true as const }],
        })),
      ];
    }
    if (is('compact')) toolDraftDirty = true;
  }

  return { panelUsage, loading, tools, toolStats, cache, turns, compactions, subCosts, subagents, evolve, mcpBusy, compactDisabled, toolDraftDirty };
}

const PARAMS = parseParams();
const INITIAL = buildScenario(PARAMS.block, PARAMS.state);
installPanelFetchMock(PARAMS.state, INITIAL.evolve);

export default function PanelDev() {
  const { block, requestedState, state, degraded, theme, width } = PARAMS;
  const hostRef = useRef<HTMLDivElement>(null);
  const autoOpened = useRef(false);
  const [usage, setUsage] = useState<ContextUsage | null>(INITIAL.panelUsage);
  const [subState, setSubState] = useState<SubagentState>(INITIAL.subagents);
  const [evolve, setEvolve] = useState<EvolveSummary | null>(INITIAL.evolve);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  // 给各区块挂 data-block 属性，便于截图工具 --sel '[data-block=...]' 裁剪；指定 block 时自动展开该折叠节
  useEffect(() => {
    const root = hostRef.current;
    if (!root) return;
    const tag = () => {
      const overview = root.querySelector('.cz-ctx__overview-sec');
      if (overview) overview.setAttribute('data-block', 'overview');
      const usageEl = root.querySelector('.cz-ctx__usage');
      if (usageEl) usageEl.setAttribute('data-block', 'usage');
      const foot = root.querySelector('.cz-ctx__foot');
      if (foot) foot.setAttribute('data-block', 'compact');
      const empty = root.querySelector('.cz-ctx__empty');
      if (empty) empty.setAttribute('data-block', block ?? 'overview');
      root.querySelectorAll<HTMLElement>('.cz-ctx__section--fold').forEach((sec) => {
        const title = sec.querySelector('.cz-ctx__fold-title')?.textContent?.trim();
        const mapped = title ? FOLD_TITLE_TO_BLOCK[title] : undefined;
        if (mapped) sec.setAttribute('data-block', mapped);
      });
    };
    tag();
    if (block && !autoOpened.current) {
      const btn = root.querySelector<HTMLButtonElement>(`[data-block="${block}"] > .cz-ctx__fold`);
      if (btn && !btn.disabled && btn.getAttribute('aria-expanded') === 'false') {
        autoOpened.current = true;
        btn.click();
      }
    }
  }, [block, usage]);

  const soloCss = useMemo(() => {
    if (!block) return '';
    return `
      .cz-dev-panel-solo .cz-ctx { height: auto; min-height: 0; }
      .cz-dev-panel-solo .cz-ctx__body { overflow: visible; flex: none; }
      .cz-dev-panel-solo [data-block]:not([data-block="${block}"]) { display: none !important; }
      ${block === 'compact' ? '.cz-dev-panel-solo .cz-ctx__body { display: none !important; }' : ''}
      .cz-dev-panel-solo [data-block="${block}"] { border-top: 0; padding-top: 0; }
    `;
  }, [block]);

  const noop = () => {};

  return (
    <div
      style={{
        minHeight: '100vh',
        background: 'var(--bg)',
        color: 'var(--text)',
        display: 'flex',
        justifyContent: 'center',
        alignItems: 'flex-start',
        padding: block ? 24 : 0,
      }}
    >
      {soloCss && <style>{soloCss}</style>}
      <div
        ref={hostRef}
        className={block ? 'cz-dev-panel-solo' : undefined}
        style={{
          width,
          height: block ? 'auto' : '100vh',
          border: '1px solid var(--border)',
          background: 'var(--bg-sidebar)',
          overflow: block ? 'visible' : 'hidden',
        }}
      >
        <ContextPanel
          usage={usage}
          loading={INITIAL.loading}
          onRefresh={noop}
          onCompact={noop}
          compactDisabled={INITIAL.compactDisabled}
          onCompactWindow={(w) => setUsage((u) => (u ? { ...u, compactWindow: w } : u))}
          onIdleCompact={(c) => setUsage((u) => (u ? { ...u, idleCompact: { ...(u.idleCompact ?? { enabled: true, minTokens: 50_000 }), ...c } } : u))}
          onSkillMode={(name, mode) =>
            setUsage((u) => (u ? { ...u, skills: u.skills?.map((s) => (s.name === name ? { ...s, mode } : s)) } : u))
          }
          onSkillModes={(modes) =>
            setUsage((u) => (u ? { ...u, skills: u.skills?.map((s) => (modes[s.name] ? { ...s, mode: modes[s.name] } : s)) } : u))
          }
          onToolToggle={(name, enabled) =>
            setUsage((u) => {
              if (!u) return u;
              const set = new Set(u.disabledTools ?? []);
              if (enabled) set.delete(name);
              else set.add(name);
              return { ...u, disabledTools: [...set] };
            })
          }
          onMcpToggle={(server, enabled) =>
            setUsage((u) =>
              u ? { ...u, mcpServers: u.mcpServers?.map((m) => (m.name === server ? { ...m, status: enabled ? 'connected' : 'disabled' } : m)) } : u,
            )
          }
          mcpBusy={INITIAL.mcpBusy}
          tools={INITIAL.tools}
          toolStats={INITIAL.toolStats}
          cache={INITIAL.cache}
          turns={INITIAL.turns}
          compactions={INITIAL.compactions}
          pricing={BUILTIN_PRICES}
          subCosts={INITIAL.subCosts}
          model={SNAPSHOT.model}
          billing={SNAPSHOT.billing}
          subagents={{
            state: subState,
            onChange: (cfg) => setSubState((s) => ({ ...s, config: cfg, effective: cfg.mode })),
            modelList: [
              { value: 'claude-sonnet-4-5-20250929', displayName: 'Sonnet 4.5', efforts: ['low', 'medium', 'high'] },
              { value: 'claude-opus-4-1', displayName: 'Opus', efforts: ['low', 'medium', 'high'] },
            ],
            modelMap: {},
            delegateModels: {
              'agy:agy-1': {
                list: { models: [{ value: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high'] }], current: { model: 'gemini-4-neon', effort: 'high' }, at: 0 },
                error: null,
                loading: false,
              },
              'codex:default': {
                list: { models: [{ value: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', efforts: ['low', 'medium', 'high'] }], current: { model: 'gpt-5.3-codex', effort: 'medium' }, at: 0 },
                error: null,
                loading: false,
              },
            },
          }}
          toolDraft={
            INITIAL.toolDraftDirty
              ? { dirty: true, busy: false, hasEnable: true, onCommit: noop, onCancel: noop }
              : undefined
          }
          evolve={{
            summary: evolve,
            onOpen: noop,
            onToggle: (enabled) => setEvolve((s) => (s ? { ...s, enabled } : s)),
          }}
        />
      </div>
      {degraded && (
        <div
          style={{
            position: 'fixed',
            right: 8,
            bottom: 6,
            fontSize: 11,
            color: 'var(--text-3)',
            pointerEvents: 'none',
          }}
        >
          {block}: state={requestedState} 不支持，已退化为 {state}
        </div>
      )}
    </div>
  );
}
