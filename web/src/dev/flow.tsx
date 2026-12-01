// 会话流调试页：http://127.0.0.1:5173/?dev=flow
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SessionMeta, Step, Turn } from '@cosyee/shared';
import '../styles/tokens.css';
import { ConversationView } from '../ui/flow/ConversationView';
import { SessionDock } from '../ui/flow/SessionDock';
import { SubagentOverlay } from '../ui/flow/SubagentOverlay';
import { FilesContext, type FilesApi, type ImageOpenRequest } from '../ui/files/FileContext';
import { FlowMetaContext, type FlowMeta } from '../ui/flow/flowContext';
import { FilePreview } from '../ui/files/FilePreview';
import { ImageViewer } from '../ui/files/ImageViewer';
import { mockTurns } from '../mock/flow';
import { mockWorkspaces } from '../mock/shell';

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

export default function FlowDev() {
  const [turns, setTurns] = useState<Turn[]>(() => [...mockTurns, PANEL_DEMO]);
  const [openSub, setOpenSub] = useState<{ turnId: string; toolUseId: string } | null>(null);
  const timers = useRef<number[]>([]);
  const toolSeq = useRef(0);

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
    setTurns([...mockTurns, PANEL_DEMO]);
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
        <span style={{ color: 'var(--text-3)', fontSize: 12 }}>手动按钮作用于最后一个 running 的轮</span>
        <span style={{ color: 'var(--text-3)', fontSize: 12 }}>
          选中回复：{lastReply ? `「${lastReply.quote}」→ ${lastReply.reply || '（空）'}` : '在答复里选中文字试试'}
        </span>
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>
        <ConversationView turns={turns} meta={DEV_SESSION_META} onReply={(quote, reply) => setLastReply({ quote, reply })} />
      </div>
      <div style={{ maxWidth: 'var(--content-max)', width: '100%', margin: '0 auto', padding: '0 var(--sp-4) var(--sp-3)', boxSizing: 'border-box' }}>
        <SessionDock turns={turns} sessionKey="dev" onOpenSubagent={onOpen} />
      </div>
      <SubagentOverlay run={run} onClose={onClose} />
      {preview && <FilePreview session="dev" cwd={DEV_CWD} path={preview.path} line={preview.line} nonce={preview.nonce} onClose={closePreview} />}
      {imageViewer && (
        <ImageViewer
          key={imageViewer.nonce}
          paths={imageViewer.paths}
          initialIndex={imageViewer.index}
          opener={imageViewer.opener}
          onClose={closeImage}
        />
      )}
    </div>
    </FilesContext.Provider>
    </FlowMetaContext.Provider>
  );
}
