// 会话流调试页：http://127.0.0.1:5273/?dev=flow
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BUILTIN_PRICES, type HandoffProgress, type PendingPrompt, type QueueItem, type SessionConfig, type SessionMeta, type Step, type SetupNeed, type StopInfo, type Turn, SETUP_NEEDS } from '@cosyee/shared';
import '../styles/tokens.css';
import { BrowserCardView } from '../ui/flow/BrowserCard';
import type { BrowserCard } from '@cosyee/shared';
import { ConversationView } from '../ui/flow/ConversationView';
import { HandoffNotice } from '../ui/flow/HandoffNotice';
import { SessionDock } from '../ui/flow/SessionDock';
import { SubagentOverlay } from '../ui/flow/SubagentOverlay';
import { Composer, type ComposerHandle } from '../ui/composer/Composer';
import { PromptPanel } from '../ui/prompt/PromptPanel';
import { PromptBar } from '../ui/prompt/PromptBar';
import { FilesContext, type FilesApi, type ImageOpenRequest } from '../ui/files/FileContext';
import { FlowMetaContext, type FlowMeta } from '../ui/flow/flowContext';
import { FilePreview } from '../ui/files/FilePreview';
import { ImageViewer } from '../ui/files/ImageViewer';
import { manySubagentsTurn, mockTurns } from '../mock/flow';
import { mockWorkspaces } from '../mock/shell';
import {
  MOCK_SKILLS, MOCK_SLASH_COMMANDS, mockPick, mockPreviewInfo, mockPreviewRawUrl, mockUpload,
} from '../mock/composer';

// 调试页演示图：运行时用 canvas 生成高分辨率仿界面截图（带网格与小字号文字，便于验证缩放与像素化）
let demoWideCache: string | null = null;
let demoPortraitCache: string | null = null;

function makeDemoWideUrl(): string {
  if (demoWideCache != null) return demoWideCache;
  const W = 1600;
  const H = 900;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return (demoWideCache = '');

  // 背景
  ctx.fillStyle = '#181614';
  ctx.fillRect(0, 0, W, H);

  // 20px 细网格 + 100px 主网格
  ctx.strokeStyle = 'rgba(255,255,255,0.035)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = 0; x <= W; x += 20) { ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, H); }
  for (let y = 0; y <= H; y += 20) { ctx.moveTo(0, y + 0.5); ctx.lineTo(W, y + 0.5); }
  ctx.stroke();

  ctx.strokeStyle = 'rgba(255,255,255,0.08)';
  ctx.beginPath();
  for (let x = 0; x <= W; x += 100) { ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, H); }
  for (let y = 0; y <= H; y += 100) { ctx.moveTo(0, y + 0.5); ctx.lineTo(W, y + 0.5); }
  ctx.stroke();

  // 坐标刻度
  ctx.fillStyle = '#7c7872';
  ctx.font = '11px Consolas, monospace';
  for (let x = 100; x < W; x += 100) ctx.fillText(`${x}`, x + 4, 14);
  for (let y = 100; y < H; y += 100) ctx.fillText(`${y}`, 4, y - 4);

  // 仿桌面窗口框架
  ctx.fillStyle = '#1f1d1a';
  ctx.strokeStyle = '#3c3935';
  ctx.lineWidth = 1;
  ctx.fillRect(48, 36, 1504, 828);
  ctx.strokeRect(48.5, 36.5, 1503, 827);

  // 顶部标题栏
  ctx.fillStyle = '#262320';
  ctx.fillRect(49, 37, 1502, 42);
  ctx.fillStyle = '#ff5d5d'; ctx.beginPath(); ctx.arc(72, 58, 5, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#f5a524'; ctx.beginPath(); ctx.arc(90, 58, 5, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#3ddc97'; ctx.beginPath(); ctx.arc(108, 58, 5, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#ece9e5';
  ctx.font = '600 13px Inter, system-ui, sans-serif';
  ctx.fillText('Cosyee — Desktop Inspector (1600×900 Mock Screenshot)', 132, 62);

  // 左侧栏
  ctx.fillStyle = '#161412';
  ctx.fillRect(49, 79, 260, 784);
  ctx.strokeStyle = '#2e2b28';
  ctx.beginPath(); ctx.moveTo(309.5, 79); ctx.lineTo(309.5, 863); ctx.stroke();

  ctx.font = '12px Consolas, monospace';
  const navItems = ['src/ui/files/ImageViewer.tsx', 'src/ui/files/ImageViewer.css', 'src/ui/files/ImageThumbs.tsx', 'src/ui/files/FileContext.tsx', 'src/ui/flow/Markdown.tsx', 'src/styles/tokens.css'];
  navItems.forEach((item, i) => {
    const y = 112 + i * 32;
    if (i === 0) {
      ctx.fillStyle = '#2d2925';
      ctx.fillRect(60, y - 16, 238, 24);
    }
    ctx.fillStyle = i === 0 ? '#4a90e2' : '#bcb8b4';
    ctx.fillText(item, 72, y);
  });

  // 右侧主内容区：指标卡片 + 小字号代码清单
  const cards = [
    { label: 'FIT SCALE', value: '0.74x', color: '#4a90e2' },
    { label: 'MAX ZOOM', value: '5.92x', color: '#3ddc97' },
    { label: 'PIXELATED AT', value: '>= 3.0x', color: '#f5a524' },
    { label: 'FLIP DURATION', value: '260ms', color: '#ff8c42' },
  ];
  cards.forEach((c, i) => {
    const x = 340 + i * 296;
    ctx.fillStyle = '#24221f';
    ctx.fillRect(x, 108, 276, 92);
    ctx.strokeStyle = '#36332f';
    ctx.strokeRect(x + 0.5, 108.5, 275, 91);
    ctx.fillStyle = '#94908b';
    ctx.font = '11px Consolas, monospace';
    ctx.fillText(c.label, x + 16, 134);
    ctx.fillStyle = c.color;
    ctx.font = '600 28px Inter, system-ui, sans-serif';
    ctx.fillText(c.value, x + 16, 174);
  });

  // 细节校验区：1px 线条 + 11px 代码文字 + 标尺十字准星
  ctx.fillStyle = '#1b1916';
  ctx.fillRect(340, 224, 1172, 608);
  ctx.strokeStyle = '#2e2b28';
  ctx.strokeRect(340.5, 224.5, 1171, 607);

  ctx.font = '12px Consolas, monospace';
  const lines = [
    '01  function zoomAround(cur, nextScale, cx, cy, nw, nh, vw, vh) {',
    '02    const { fitScale, maxScale } = computeFit(nw, nh, vw, vh);',
    '03    const scale = Math.max(fitScale, Math.min(maxScale, nextScale));',
    '04    const ratio = scale / cur.scale;',
    '05    const rawTx = cx - (cx - cur.tx) * ratio;',
    '06    const rawTy = cy - (cy - cur.ty) * ratio;',
    '07    return { ...clampPan(rawTx, rawTy, scale, nw, nh, vw, vh), scale };',
    '08  }',
    '09',
    '10  // 细节测试：放大至 300% 以上应切换为 image-rendering: pixelated',
    '11  // 细小字符: 0123456789 ABCDEFGHIJKLMNOPQRSTUVWXYZ abcdefghijklmnopqrstuvwxyz',
    '12  // 精确对齐基准点: (800, 450) — 滚轮缩放时该十字准星应保持在光标正下方',
  ];
  lines.forEach((line, i) => {
    ctx.fillStyle = line.includes('//') ? '#7c7975' : '#ece9e5';
    ctx.fillText(line, 364, 264 + i * 24);
  });

  // 中心十字准星 (800, 450)
  ctx.strokeStyle = '#4a90e2';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(760, 450.5); ctx.lineTo(840, 450.5);
  ctx.moveTo(800.5, 410); ctx.lineTo(800.5, 490);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(800, 450, 22, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = '#4a90e2';
  ctx.font = '11px Consolas, monospace';
  ctx.fillText('ANCHOR (800, 450)', 828, 444);

  // 底部 1px 像素棋盘条（放大 3x+ 检查 pixelated）
  for (let i = 0; i < 64; i++) {
    ctx.fillStyle = i % 2 === 0 ? '#ece9e5' : '#2e2b28';
    ctx.fillRect(364 + i * 4, 780, 4, 4);
    ctx.fillStyle = i % 2 === 1 ? '#4a90e2' : '#24221f';
    ctx.fillRect(364 + i * 4, 784, 4, 4);
  }
  ctx.fillStyle = '#94908b';
  ctx.font = '11px Consolas, monospace';
  ctx.fillText('4px pixel-grid swatch — zoom >= 300% to verify crisp pixelated edges', 364, 810);

  return (demoWideCache = canvas.toDataURL('image/png'));
}

function makeDemoPortraitUrl(): string {
  if (demoPortraitCache != null) return demoPortraitCache;
  const W = 780;
  const H = 1400;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return (demoPortraitCache = '');

  ctx.fillStyle = '#1b1916';
  ctx.fillRect(0, 0, W, H);

  // 网格
  ctx.strokeStyle = 'rgba(255,255,255,0.04)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = 0; x <= W; x += 26) { ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, H); }
  for (let y = 0; y <= H; y += 26) { ctx.moveTo(0, y + 0.5); ctx.lineTo(W, y + 0.5); }
  ctx.stroke();

  // 顶栏
  ctx.fillStyle = '#24221f';
  ctx.fillRect(0, 0, W, 88);
  ctx.fillStyle = '#ece9e5';
  ctx.font = '600 22px Inter, system-ui, sans-serif';
  ctx.fillText('Mobile View — 390×700 @2x (780×1400)', 32, 52);

  // 模拟消息气泡
  const cards = [
    { y: 120, h: 190, title: 'Turn #1 · User', body: '检查窄屏 390px 下的工具栏是否溢出、热区是否 >= 44px。' },
    { y: 340, h: 280, title: 'Turn #1 · Assistant', body: '已生成竖图演示数据（780×1400），适应窗口时上下留白，水平居中。' },
    { y: 650, h: 320, title: 'Viewport Metrics', body: 'width=780  height=1400  aspect=9:16.15\npad(desktop)=48px  pad(narrow)=16px' },
    { y: 1000, h: 260, title: 'Touch Gestures', body: 'Pinch to zoom · Single-finger pan · Double-tap toggle' },
  ];
  for (const c of cards) {
    ctx.fillStyle = '#24221f';
    ctx.fillRect(32, c.y, W - 64, c.h);
    ctx.strokeStyle = '#3a3733';
    ctx.strokeRect(32.5, c.y + 0.5, W - 65, c.h - 1);
    ctx.fillStyle = '#4a90e2';
    ctx.font = '600 18px Consolas, monospace';
    ctx.fillText(c.title, 56, c.y + 42);
    ctx.fillStyle = '#d6d3ce';
    ctx.font = '18px Inter, system-ui, sans-serif';
    c.body.split('\n').forEach((line, i) => ctx.fillText(line, 56, c.y + 84 + i * 32));
  }

  return (demoPortraitCache = canvas.toDataURL('image/png'));
}

// 技能 / MCP 面板的本地演示轮（不依赖 mock/flow.ts）
const PANEL_DEMO: Turn = {
  id: 'panel-demo',
  userText: '演示技能与 MCP 面板',
  attachments: [],
  status: 'running',
  statusText: '',
  steps: [
    { kind: 'tool', id: 'm1', name: 'mcp__playwright__browser_navigate', input: { url: 'https://example.com' }, summary: 'browser_navigate', result: { content: [{ type: 'text', text: 'ok' }], isError: false } },
    { kind: 'tool', id: 'm2', name: 'mcp__playwright__browser_click', input: { ref: 'e3' }, summary: 'browser_click', result: { content: 'Element not found', isError: true } },
    { kind: 'tool', id: 'm3', name: 'mcp__my-docs__search', input: { q: 'hooks' }, summary: 'search' },
  ],
  answer:
    '已演示。截好了前后对比图，图在 [shots](shots) 目录，正文里提到的 [cmp-dark-390.png](shots/cmp-dark-390.png) 是窄屏那张。\n\n对比图：\n\n' +
    '- [cmp-dark-390.png](shots/cmp-dark-390.png)\n- [cmp-dark-760.png](shots/cmp-dark-760.png)\n- [missing.png](shots/missing.png)（读取失败的示例）',
  subagents: [],
  skills: [
    { id: 's1', name: 'impeccable', source: 'model', status: 'loaded', body: '# impeccable\n\n演示正文：**设计**前端界面。' },
    { id: 's2', name: 'verify', source: 'user', status: 'loaded', args: 'alpha' },
    { id: 's3', name: 'verify', source: 'model', status: 'loaded' },
    { id: 's4', name: 'ghost', source: 'model', status: 'error', error: 'Unknown skill: ghost' },
    { id: 's5', name: 'debug', source: 'model', status: 'loading' },
  ],
  startedAt: Date.now() - 5000,
};
const DEV_FLOW_META: FlowMeta = {
  mcpServers: ['playwright', 'my-docs'],
  pricing: BUILTIN_PRICES,
  loadSkill: async (name) => ({ name, description: '演示描述', body: `# ${name}\n\n（演示：来自磁盘的 SKILL.md）`, dir: '/demo' }),
};
// 调试页示例元信息：演示模型切换与自动压缩分隔提示
const DEV_SESSION_META: SessionMeta = {
  cache: [
    { id: 'dev-m0', turn: 0, input: 800, create: 12_000, read: 0, rate: 0, model: 'claude-opus-4-6' },
    { id: 'dev-m1', turn: 1, input: 600, create: 2_000, read: 180_000, rate: 98, model: 'claude-sonnet-4-6' },
    { id: 'dev-m2', turn: 2, input: 400, create: 1_200, read: 22_000, rate: 93, model: 'claude-sonnet-4-6' },
  ],
  compactions: [
    {
      id: 'dev-c1',
      turn: 2,
      trigger: 'auto',
      pre: 182_400,
      post: 24_100,
      durationMs: 12_000,
      after: 'dev-m1',
      at: Date.now() - 10 * 60_000,
    },
  ],
};

const SIM_ID = 'sim-turn';
const DEV_CWD = mockWorkspaces[0].path;
const SIM_ANSWER =
  '好的，分析完成。\n\n这是一段**流式**输出的答复，用来观察贴底滚动与光标动画：\n\n' +
  Array.from({ length: 8 }, (_, i) => `${i + 1}. 第 ${i + 1} 条结论：模拟文字不断追加，列表会越来越长。`).join('\n') +
  '\n\n```ts\nconst done = true;\nconsole.log("流式结束");\n```\n\n以上。';

type StopPreset = 'none' | 'waiting' | 'rate_limit' | 'rate_limit_switch' | 'rate_limit_handoff' | 'quota_stopped' | 'retrying' | 'reconnected' | 'undelivered' | `setup_${SetupNeed}`;
const SETUP_DEMO: Record<SetupNeed, [label: string, reason: string]> = {
  engine: ['引擎打不开', '虚拟机与网络正被另一个 Cosyee 占用，请先关掉它，再重启这个 Cosyee'],
  account: ['账号停用', 'Codex 账号已停用，请启用或换一个账号'],
  login: ['没登录', 'Codex 账号还没有登录'],
  network: ['没选网络', '沙箱或网络出口不可用：请先为账号选择网络'],
  vm: ['虚拟机打不开', '虚拟机安装失败：没有开启虚拟化'],
  install: ['没装 CLI', '没有安装 Codex CLI'],
};
const SETUP_PRESETS = SETUP_NEEDS.map(need => [`setup_${need}`, SETUP_DEMO[need][0]] as const);
type PromptPreset = 'none' | 'stale-plan' | 'stale-question';

function makeStopPreset(preset: StopPreset): StopInfo | null {
  const now = Date.now();
  switch (preset) {
    case 'none':
      return null;
    case 'waiting':
      return {
        kind: 'transient',
        reason: 'API Error: 529 overloaded_error',
        retryAt: now + 95_000,
        attempts: 1,
        state: 'waiting',
        at: now - 5_000,
      };
    case 'rate_limit':
      return {
        kind: 'rate_limit',
        reason: "You've hit your 5-hour limit",
        retryAt: now + 45 * 60_000 + 20_000,
        attempts: 0,
        state: 'waiting',
        at: now - 10_000,
      };
    case 'rate_limit_switch':
      return {
        kind: 'rate_limit',
        reason: "You've hit your 5-hour limit",
        retryAt: now + 45 * 60_000 + 20_000,
        attempts: 0,
        state: 'waiting',
        onReset: 'switch',
        at: now - 10_000,
      };
    case 'rate_limit_handoff':
      return {
        kind: 'rate_limit',
        reason: "You've hit your 5-hour limit",
        retryAt: now + 45 * 60_000 + 20_000,
        attempts: 0,
        state: 'waiting',
        onReset: 'handoff',
        at: now - 10_000,
      };
    case 'quota_stopped':
      return {
        kind: 'rate_limit',
        reason: '已停止自动重试',
        attempts: 0,
        state: 'stopped',
        at: now - 10_000,
      };
    case 'retrying':
      return {
        kind: 'transient',
        reason: 'API Error: 529 overloaded_error',
        attempts: 2,
        state: 'retrying',
        at: now,
      };
    case 'reconnected':
      return {
        kind: 'interrupted',
        reason: '服务重启，这一轮没有执行完',
        attempts: 0,
        state: 'stopped',
        at: now - 30_000,
      };
    case 'undelivered':
      return {
        kind: 'fatal',
        reason: '上一条消息可能没有送达，请选择重新发送或放弃',
        attempts: 0,
        state: 'stopped',
        undelivered: 'dev-undelivered',
        at: now - 30_000,
      };
    default: {
      const need = preset.slice('setup_'.length) as SetupNeed;
      return { kind: 'fatal', reason: SETUP_DEMO[need][1], attempts: 0, state: 'stopped', at: now, setup: { need, type: 'codex', accountId: 'dev' } };
    }
  }
}

const DEMO_RESTART_QUEUE: QueueItem[] = [
  { id: 'dev-q-restart', text: '服务恢复后请继续跑完单测并汇总结果', mode: 'later', at: Date.now() - 20_000, held: 'restart' },
  { id: 'dev-q-later', text: '顺便检查下类型定义是否完整', mode: 'later', at: Date.now() - 10_000 },
];

const DEMO_STALE_PLAN: PendingPrompt = {
  kind: 'plan',
  id: 'dev-stale-plan',
  at: Date.now() - 120_000,
  stale: true,
  planFilePath: 'C:/Users/me/.claude/plans/recovery-demo.md',
  plan: [
    '# 重启恢复改造计划',
    '',
    '1. 会话停止提示条支持倒计时刷新与重试进行态',
    '2. 排队消息对排空暂存项显示「重启后发送」并支持撤回编辑',
    '3. 重启后恢复的计划与问答卡片标注「重启前未确认」',
  ].join('\n'),
};

const DEMO_STALE_QUESTION: PendingPrompt = {
  kind: 'question',
  id: 'dev-stale-question',
  at: Date.now() - 90_000,
  stale: true,
  questions: [
    {
      header: '重试策略',
      question: '限流倒计时超过 1 小时时，是否仍然保持自动重试？',
      options: [
        { label: '保持自动重试', description: '到达重置时间后自动继续' },
        { label: '改为手动重试', description: '仅保留提示条，等待手动触发' },
      ],
    },
  ],
};

function initialRecoveryParams(): { stop: StopPreset; prompt: PromptPreset; queue: boolean } {
  const sp = new URLSearchParams(window.location.search);
  const s = sp.get('stop');
  const p = sp.get('prompt');
  const q = sp.get('queue');
  const stop: StopPreset =
    s === 'none' || s === 'waiting' || s === 'rate_limit' || s === 'rate_limit_switch' || s === 'rate_limit_handoff' || s === 'quota_stopped' || s === 'retrying' || s === 'reconnected' || s === 'undelivered' || SETUP_PRESETS.some(([key]) => key === s) ? s as StopPreset : 'waiting';
  const prompt: PromptPreset =
    p === 'none' || p === 'stale-plan' || p === 'stale-question' ? p : 'stale-plan';
  const queue = q === '0' || q === 'false' ? false : true;
  return { stop, prompt, queue };
}

function initialTurns(): Turn[] {
  if (new URLSearchParams(window.location.search).get('turns') === '0') return [];
  const many = new URLSearchParams(window.location.search).get('many') === '1';
  if (!many) return [...mockTurns, PANEL_DEMO];
  return [...mockTurns.filter((t) => t.id !== 'turn-subagents'), manySubagentsTurn, PANEL_DEMO];
}

export default function FlowDev() {
  const init = useMemo(initialRecoveryParams, []);
  const [turns, setTurns] = useState<Turn[]>(initialTurns);
  const [openSub, setOpenSub] = useState<{ turnId: string; toolUseId: string } | null>(null);
  const [stopPreset, setStopPreset] = useState<StopPreset>(init.stop);
  const [stopInfo, setStopInfo] = useState<StopInfo | null>(() => makeStopPreset(init.stop));
  const [promptPreset, setPromptPreset] = useState<PromptPreset>(init.prompt);
  const [queue, setQueue] = useState<QueueItem[]>(() => (init.queue ? DEMO_RESTART_QUEUE : []));
  const [config, setConfig] = useState<SessionConfig>({ model: 'sonnet', effort: 'medium' });
  const [recoveryLog, setRecoveryLog] = useState('');
  // ?handoff=all | wrapping | main | preparing | failed | done | cancelled，取消只改变预览状态。
  const [handoff, setHandoff] = useState(() => new URLSearchParams(location.search).get('handoff'));
  const [failCancel, setFailCancel] = useState(() => new URLSearchParams(location.search).get('handoffFail') === '1');
  const previews = useMemo<Record<string, HandoffProgress>>(() => ({
    wrapping: { state: 'wrapping', total: 3, remaining: 2 },
    main: { state: 'wrapping', total: 3, remaining: 0 },
    preparing: { state: 'preparing' },
    failed: { state: 'failed', error: '整理账号不可用' },
    done: { state: 'done', newSessionId: 'next' },
    cancelled: { state: 'cancelled' },
  }), []);
  const composerRef = useRef<ComposerHandle>(null);
  const timers = useRef<number[]>([]);
  const toolSeq = useRef(0);

  const selectStopPreset = (next: StopPreset) => {
    setStopPreset(next);
    setStopInfo(makeStopPreset(next));
    setRecoveryLog('');
  };

  // 有 stop 演示时，确保最后一轮为非活跃态（done），演示重连/刷新后提示条稳定展示
  const viewTurns = useMemo<Turn[]>(() => {
    if (!stopInfo || turns.length === 0) return turns;
    const last = turns[turns.length - 1]!;
    if (last.status !== 'running' && last.status !== 'understanding') return turns;
    return [...turns.slice(0, -1), { ...last, status: 'done', endedAt: last.endedAt ?? Date.now() }];
  }, [turns, stopInfo]);

  const prompts = useMemo<PendingPrompt[]>(
    () => (promptPreset === 'stale-plan' ? [DEMO_STALE_PLAN] : promptPreset === 'stale-question' ? [DEMO_STALE_QUESTION] : []),
    [promptPreset],
  );

  const patch = useCallback((id: string, fn: (t: Turn) => Turn) => {
    setTurns((ts) => ts.map((t) => (t.id === id ? fn(t) : t)));
  }, []);
  const later = useCallback((ms: number, fn: () => void) => {
    timers.current.push(window.setTimeout(fn, ms));
  }, []);
  const clearTimers = useCallback(() => {
    timers.current.forEach((t) => clearTimeout(t));
    timers.current = [];
  }, []);
  useEffect(() => clearTimers, [clearTimers]);

  // 手动：对「最后一个进行中的轮」操作
  const target = useMemo(
    () => [...turns].reverse().find((t) => t.status === 'running')?.id,
    [turns],
  );
  const appendAnswer = () => target && patch(target, (t) => ({ ...t, answer: t.answer + '\n\n又追加了一段文字，用来测试贴底。'.repeat(2) }));
  const appendTool = () => {
    if (!target) return;
    const id = `tu_sim_${++toolSeq.current}`;
    const step: Step = {
      kind: 'tool',
      id,
      name: 'Bash',
      input: { command: `echo step ${toolSeq.current}` },
      summary: `Bash: echo step ${toolSeq.current}`,
      streaming: true,
    };
    patch(target, (t) => ({ ...t, steps: [...t.steps, step], statusText: `执行第 ${toolSeq.current} 个命令` }));
    later(1200, () =>
      patch(target, (t) => ({
        ...t,
        steps: t.steps.map((s) =>
          s.kind === 'tool' && s.id === id ? { ...s, streaming: false, result: { content: `step ${toolSeq.current}\n`, isError: false } } : s,
        ),
      })),
    );
  };
  const finish = () => target && patch(target, (t) => ({ ...t, status: 'done', endedAt: Date.now() }));

  // 自动模拟一整轮：understanding → running(thinking, 工具) → 流式 answer → done
  const simulate = () => {
    clearTimers();
    const startedAt = Date.now();
    setTurns((ts) => [
      ...ts.filter((t) => t.id !== SIM_ID),
      {
        id: SIM_ID,
        userText: '模拟一轮完整的流式回复',
        attachments: [],
        status: 'understanding',
        statusText: '正在理解问题',
        steps: [],
        answer: '',
        subagents: [],
        startedAt,
      },
    ]);
    later(1500, () =>
      patch(SIM_ID, (t) => ({
        ...t,
        status: 'running',
        statusText: '先看看目录结构',
        steps: [{ kind: 'thinking', text: '用户想看一轮完整的流式效果。我先执行一个命令，再输出答复。' }],
      })),
    );
    later(2500, () =>
      patch(SIM_ID, (t) => ({
        ...t,
        steps: [
          ...t.steps,
          { kind: 'tool', id: 'tu_sim_a', name: 'Bash', input: { command: 'ls -la' }, summary: 'Bash: ls -la', streaming: true },
        ],
      })),
    );
    later(4000, () =>
      patch(SIM_ID, (t) => ({
        ...t,
        statusText: '命令执行完毕，整理结果',
        steps: t.steps.map((s) =>
          s.kind === 'tool' && s.id === 'tu_sim_a'
            ? { ...s, streaming: false, result: { content: 'total 0\ndrwxr-xr-x  2 u u 64 .\n', isError: false } }
            : s,
        ),
      })),
    );
    // 流式 answer：每 40ms 追加几个字符
    const chunk = 4;
    for (let i = chunk, k = 0; i < SIM_ANSWER.length + chunk; i += chunk, k++) {
      later(4600 + k * 40, () => patch(SIM_ID, (t) => ({ ...t, answer: SIM_ANSWER.slice(0, i) })));
    }
    later(4600 + Math.ceil(SIM_ANSWER.length / chunk) * 40 + 400, () =>
      patch(SIM_ID, (t) => ({ ...t, status: 'done', endedAt: Date.now() })),
    );
  };

  const [lastReply, setLastReply] = useState<{ quote: string; reply: string } | null>(null);

  const reset = () => {
    clearTimers();
    setOpenSub(null);
    setTurns(initialTurns());
    setStopPreset('waiting');
    setStopInfo(makeStopPreset('waiting'));
    setPromptPreset('stale-plan');
    setQueue(DEMO_RESTART_QUEUE);
    setRecoveryLog('');
  };

  const run = useMemo(() => {
    if (!openSub) return null;
    return turns.find((t) => t.id === openSub.turnId)?.subagents.find((s) => s.toolUseId === openSub.toolUseId) ?? null;
  }, [openSub, turns]);
  const onOpen = useCallback((turnId: string, toolUseId: string) => setOpenSub({ turnId, toolUseId }), []);
  const onClose = useCallback(() => setOpenSub(null), []);

  // 本地文件预览：调试页没有真实会话，浮窗会显示「读取失败」的错误态（接真实后端的页面里才有完整效果）
  const [preview, setPreview] = useState<{ path: string; line?: number; nonce: number } | null>(null);
  const [imageViewer, setImageViewer] = useState<(ImageOpenRequest & { opener: HTMLElement | null; nonce: number }) | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const files = useMemo<FilesApi>(
    () => ({
      cwd: DEV_CWD,
      open: (req, el) => {
        if (el && !opener.current) opener.current = el;
        setPreview((p) => ({ ...req, nonce: (p?.nonce ?? 0) + 1 }));
      },
      openImage: (req, el) => {
        setImageViewer((v) => ({
          paths: req.paths,
          index: req.index,
          srcs: req.srcs,
          virtual: req.virtual,
          opener: el ?? (document.activeElement as HTMLElement | null),
          nonce: (v?.nonce ?? 0) + 1,
        }));
      },
      reveal: (path) => console.info('[dev] reveal', path),
      terminal: (path) => console.info('[dev] terminal', path),
      openLocal: (path) => console.info('[dev] openLocal', path),
      // 图片缩略图：运行时用 canvas 生成高分辨率演示图；missing 走加载失败
      rawUrl: (path) =>
        path.includes('missing') ? '/__missing__.png' : path.includes('390') ? makeDemoPortraitUrl() : makeDemoWideUrl(),
    }),
    [],
  );
  const closePreview = useCallback((restoreFocus: boolean) => {
    setPreview(null);
    if (restoreFocus && opener.current?.isConnected) opener.current.focus();
    opener.current = null;
  }, []);
  const closeImage = useCallback(() => {
    setImageViewer(null);
  }, []);

  return (
    <FlowMetaContext.Provider value={DEV_FLOW_META}>
    <FilesContext.Provider value={files}>
    <div style={{ display: 'flex', flexDirection: 'column', height: '100vh' }}>
      <div style={{ display: 'flex', gap: 8, padding: 8, borderBottom: '1px solid var(--border)', flexWrap: 'wrap', alignItems: 'center' }}>
        <button onClick={simulate}>模拟完整一轮</button>
        <button onClick={appendAnswer} disabled={!target}>追加答复文字</button>
        <button onClick={appendTool} disabled={!target}>追加工具步骤</button>
        <button onClick={finish} disabled={!target}>结束为 done</button>
        <button onClick={reset}>重置</button>
        <span style={{ color: 'var(--text-3)', fontSize: 12 }}>|</span>
        <span style={{ color: 'var(--text-3)', fontSize: 12 }}>停止提示：</span>
        {(
          [
            ['none', '无'],
            ['waiting', '倒计时中'],
            ['rate_limit', '额度倒计时'],
            ['rate_limit_switch', '额度倒计时·到点切号'],
            ['rate_limit_handoff', '额度倒计时·到点交接'],
            ['quota_stopped', '额度停止'],
            ['retrying', '正在自动重试'],
            ['reconnected', '重连后恢复'],
            ['undelivered', '不确定是否送达'],
            ...SETUP_PRESETS,
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            onClick={() => selectStopPreset(key)}
            style={stopPreset === key ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : undefined}
          >
            {label}
          </button>
        ))}
        <span style={{ color: 'var(--text-3)', fontSize: 12 }}>|</span>
        <label style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <input
            type="checkbox"
            checked={queue.length > 0}
            onChange={(e) => setQueue(e.target.checked ? DEMO_RESTART_QUEUE : [])}
          />
          held=restart 排队
        </label>
        <label style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <input
            type="checkbox"
            checked={promptPreset === 'stale-plan'}
            onChange={(e) => setPromptPreset(e.target.checked ? 'stale-plan' : 'none')}
          />
          stale 计划卡
        </label>
        <label style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <input
            type="checkbox"
            checked={promptPreset === 'stale-question'}
            onChange={(e) => setPromptPreset(e.target.checked ? 'stale-question' : 'none')}
          />
          stale 问答卡
        </label>
        {recoveryLog && <span style={{ color: 'var(--accent)', fontSize: 12 }}>{recoveryLog}</span>}
        <span style={{ color: 'var(--text-3)', fontSize: 12 }}>
          选中回复：{lastReply ? `「${lastReply.quote}」→ ${lastReply.reply || '（空）'}` : '在答复里选中文字试试'}
        </span>
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>
        <ConversationView
          turns={viewTurns}
          footer={<BrowserCardDemo />}
          meta={DEV_SESSION_META}
          onReply={(quote, reply) => setLastReply({ quote, reply })}
          stop={stopInfo}
          onResolveDelivery={(id, action) => setRecoveryLog(`${action === 'resend' ? '重新发送' : '放弃'}：${id}`)}
          onRetryNow={() => {
            setStopPreset('retrying');
            setStopInfo((prev) =>
              prev ? { ...prev, state: 'retrying', attempts: prev.attempts + 1, at: Date.now() } : makeStopPreset('retrying'),
            );
            setRecoveryLog('已触发立即重试');
          }}
          onRetryCancel={() => {
            setStopInfo((prev) => (prev ? { ...prev, state: 'stopped', retryAt: undefined } : null));
            setRecoveryLog('已取消自动重试');
          }}
          onCompactNow={target => setRecoveryLog(`立即压缩：${target.account} · ${target.model}`)}
          stopHandoff={{
            compactAccounts: [{ account: 'backup', label: '个人 Pro' }],
            compactChoices: [{ target: { account: 'backup', model: 'sonnet' }, label: '个人 Pro · Sonnet 4.6' }],
            onNeedCompactModels: () => setRecoveryLog('读取个人 Pro 的压缩模型'),
            onOpen: () => setRecoveryLog('打开交给新会话框'),
            onRunNow: () => {
              setRecoveryLog('立即整理到新会话执行');
              return Promise.resolve();
            },
            onSwitchNow: () => setRecoveryLog('打开切换账号框'),
            onResetAction: (action, compact) => {
              setStopInfo((prev) => {
                if (!prev) return prev;
                const { onReset: _old, onResetCompact: _target, ...rest } = prev;
                return action === 'retry' ? rest : { ...rest, onReset: action, onResetCompact: compact };
              });
              setRecoveryLog(`到点后：${action === 'compact' ? '压缩后继续执行' : action === 'handoff' ? '原账号开新会话继续' : action === 'switch' ? '切换账号执行' : '自动重试'}`);
            },
            summary: '整理 团队 Pro·Opus 4.8 → 新会话 团队 Pro·Sonnet 4.6',
            switchSummary: '切换 个人 Pro·Sonnet 4.6',
          }}
        />
      </div>
      <div style={{ maxWidth: 'var(--content-max)', width: '100%', margin: '0 auto', padding: '0 var(--sp-4) var(--sp-3)', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', gap: 'var(--sp-2)' }}>
        {handoff && Object.entries(previews).map(([name, info]) => (handoff === name || handoff === 'all') && (
          <HandoffNotice key={`${handoff}:${name}`} info={info}
            onCancel={async () => {
              if (failCancel) {
                setFailCancel(false);
                throw new Error('网络中断，请重试');
              }
              setHandoff('cancelled');
              return { cancelled: true };
            }}
            onOpen={() => setRecoveryLog('已打开新会话')} />
        ))}
        <SessionDock turns={viewTurns} sessionKey="dev" onOpenSubagent={onOpen} />
        {prompts[0] && (prompts[0].kind === 'plan' || prompts[0].kind === 'intent') ? (
          <PromptBar
            prompt={prompts[0]}
            more={prompts.length - 1}
            onReply={(_id, reply) => {
              setRecoveryLog(`已回应卡片：${reply.kind}`);
              setPromptPreset('none');
            }}
            onHandoff={async () => {
              setRecoveryLog('已触发新会话执行');
              setPromptPreset('none');
            }}
          />
        ) : (
          <PromptPanel
            items={prompts}
            onReply={(_id, reply) => {
              setRecoveryLog(`已回应卡片：${reply.kind}`);
              setPromptPreset('none');
            }}
          />
        )}
        <Composer
          ref={composerRef}
          sessionKey="dev-flow"
          running={false}
          planReview={promptPreset === 'stale-plan'}
          placeholder={promptPreset === 'stale-plan' ? '继续完善：说说计划哪里要改（Enter 发送）' : undefined}
          queue={queue}
          onQueueSendNow={(id) => {
            setQueue((list) => list.filter((q) => q.id !== id));
            setRecoveryLog(`立即发送排队项 ${id}`);
          }}
          onQueueCancel={(id) => {
            const hit = queue.find((q) => q.id === id);
            setQueue((list) => list.filter((q) => q.id !== id));
            if (hit) {
              composerRef.current?.restoreRejectedText('dev-flow', hit.text, 'append');
              setRecoveryLog(`已撤回「${hit.text.slice(0, 12)}…」至输入框`);
            }
          }}
          onSend={(text) => {
            setRecoveryLog(`已发送：${text.slice(0, 20)}`);
            if (promptPreset === 'stale-plan') setPromptPreset('none');
          }}
          onInterrupt={() => setRecoveryLog('已中断')}
          pick={mockPick}
          upload={mockUpload}
          supportsMixed={false}
          previewInfo={mockPreviewInfo}
          previewRawUrl={mockPreviewRawUrl}
          slashCommands={MOCK_SLASH_COMMANDS}
          skills={MOCK_SKILLS}
          config={config}
          onConfigChange={setConfig}
        />
      </div>
      <SubagentOverlay run={run} onClose={onClose} />
      {preview && <FilePreview session="dev" cwd={DEV_CWD} path={preview.path} line={preview.line} nonce={preview.nonce} onClose={closePreview} />}
      {imageViewer && (
        <ImageViewer
          key={imageViewer.nonce}
          paths={imageViewer.paths}
          initialIndex={imageViewer.index}
          srcs={imageViewer.srcs}
          virtual={imageViewer.virtual}
          opener={imageViewer.opener}
          onClose={closeImage}
        />
      )}
    </div>
    </FilesContext.Provider>
    </FlowMetaContext.Provider>
  );
}

function BrowserCardDemo() {
  const base = {
    sessionId: 'demo', at: 1, updatedAt: 1, profile: 'default', targetId: 'dns',
    title: '检查域名的 DNS 记录', url: 'https://example.com/dns',
  };
  const cards: BrowserCard[] = [
    { ...base, id: 'active', state: 'ai' },
    { ...base, id: 'paused', state: 'user', by: 'user' },
    { ...base, id: 'handoff', state: 'user', by: 'ai', steps: ['向下滚动查看冲突和缺失的 DNS 记录', '确认记录无误后点击保存'] },
    { ...base, id: 'done', state: 'done', title: '域名解析与 DNS 记录管理 · '.repeat(12) },
  ];
  return (
    <div data-brcard-demos style={{ display: 'flex', flexDirection: 'column', gap: 16, padding: '16px 0' }}>
      {cards.map((card) => (
        <div key={card.id} data-brcard-demo={card.id}>
          <BrowserCardView card={card} summary={card.id === 'handoff' ? '修复 hicosyee.com 邮件 DNS 记录并完善邮箱转发规则' : undefined} onOpen={() => {}} onTakeOver={() => {}} onResume={() => {}} />
        </div>
      ))}
    </div>
  );
}
