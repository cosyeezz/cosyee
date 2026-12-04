// 设计系统「画板」两个质感方向稿（布局已定：A 三栏工作台——左组件+大纲，中间各尺寸并排，右属性/修复）。
// 只做稿：http://127.0.0.1:5273/?dev=board-draft&dir=1|2&theme=dark|light
// 方向 1「工作台」：实底停靠三栏、发丝分隔，尺寸框是平铺的屏幕，标签走一行等宽小字
// 方向 2「环境画布」：点阵环境光画布，尺寸框是悬浮卡片、磨砂标签胶囊；两侧磨砂浮动面板，修法卡带聚光
// 画板内的尺寸框在稿里用容器查询模拟真实视口（正式版每个尺寸一个 iframe）；溢出检查是真实测量。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type ReactNode } from 'react';
import { Icon, type IconName } from '../ui/icons/Icon';
import { Badge, Button, Card, Chip, IconButton, SegmentedControl, StatusDot, Switch, TextField } from '../ui/kit';
import './board-draft.css';

type Kind = 'Stack' | 'Row' | 'Grid' | 'Surface' | 'Text' | 'Button' | 'Chip' | 'TextField' | 'Switch' | 'Card';
type Props = Record<string, string | boolean>;
interface Node { id: string; kind: Kind; props: Props; children?: Node[] }

const VPS = [
  { w: 390, name: '手机', tier: '紧凑' },
  { w: 340, name: '窄抽屉', tier: '紧凑' },
  { w: 768, name: '平板', tier: '中等' },
  { w: 1280, name: '桌面', tier: '宽' },
] as const;

const CONTAINERS: Kind[] = ['Stack', 'Row', 'Grid', 'Surface'];
const PALETTE: { group: string; items: { kind: Kind; label: string; icon: IconName }[] }[] = [
  {
    group: '布局',
    items: [
      { kind: 'Stack', label: '纵向堆叠', icon: 'arrow-down' },
      { kind: 'Row', label: '横排', icon: 'swap-h' },
      { kind: 'Grid', label: '网格', icon: 'md-split' },
      { kind: 'Surface', label: '面板', icon: 'compact' },
    ],
  },
  {
    group: '组件',
    items: [
      { kind: 'Button', label: '按钮', icon: 'plus' },
      { kind: 'Chip', label: '芯片', icon: 'tag' },
      { kind: 'TextField', label: '输入框', icon: 'pencil' },
      { kind: 'Switch', label: '开关', icon: 'check' },
      { kind: 'Card', label: '卡片', icon: 'file' },
      { kind: 'Text', label: '文字', icon: 'note' },
    ],
  },
];
const KIND_LABEL: Record<Kind, string> = {
  Stack: '纵向堆叠', Row: '横排', Grid: '网格', Surface: '面板', Text: '文字',
  Button: '按钮', Chip: '芯片', TextField: '输入框', Switch: '开关', Card: '卡片',
};

let seq = 100;
const nid = (k: Kind) => `${k.toLowerCase()}-${++seq}`;
const DEFAULTS: Record<Kind, Props> = {
  Stack: { gap: 'md' }, Row: { gap: 'sm', align: 'start', wrap: false, compact: 'keep', overflow: 'none' },
  Grid: { cols: 'auto', min: '160' }, Surface: { pad: 'md' }, Text: { text: '标题文字', size: 'lg' },
  Button: { label: '按钮', variant: 'neutral' }, Chip: { label: '芯片' }, TextField: { placeholder: '请输入' },
  Switch: { label: '开关项' }, Card: { title: '卡片标题', body: '一句说明文字' },
};

function initialTree(): Node {
  return {
    id: 'surface-1', kind: 'Surface', props: { pad: 'md' }, children: [{
      id: 'stack-1', kind: 'Stack', props: { gap: 'md' }, children: [
        { id: 'text-1', kind: 'Text', props: { text: '发布设置', size: 'lg' } },
        {
          id: 'row-1', kind: 'Row', props: { gap: 'sm', align: 'start', wrap: false, compact: 'keep', overflow: 'none' }, children: [
            { id: 'button-1', kind: 'Button', props: { label: '保存草稿', variant: 'primary' } },
            { id: 'button-2', kind: 'Button', props: { label: '预览效果', variant: 'neutral' } },
            { id: 'button-3', kind: 'Button', props: { label: '分享链接', variant: 'neutral' } },
            { id: 'button-4', kind: 'Button', props: { label: '导出 PDF', variant: 'neutral' } },
            { id: 'button-5', kind: 'Button', props: { label: '发布到团队', variant: 'ghost' } },
          ],
        },
        {
          id: 'row-2', kind: 'Row', props: { gap: 'sm', align: 'start', wrap: true, compact: 'stack', overflow: 'none' }, children: [
            { id: 'textfield-1', kind: 'TextField', props: { placeholder: '搜索模板' } },
            { id: 'switch-1', kind: 'Switch', props: { label: '公开' } },
          ],
        },
        {
          id: 'grid-1', kind: 'Grid', props: { cols: 'auto', min: '160' }, children: [
            { id: 'card-1', kind: 'Card', props: { title: '访问', body: '1,204 次本周' } },
            { id: 'card-2', kind: 'Card', props: { title: '收藏', body: '86 人' } },
            { id: 'card-3', kind: 'Card', props: { title: '评论', body: '12 条待回复' } },
          ],
        },
      ],
    }],
  };
}

function find(n: Node, id: string): Node | null {
  if (n.id === id) return n;
  for (const c of n.children ?? []) { const r = find(c, id); if (r) return r; }
  return null;
}
function parentOf(n: Node, id: string): Node | null {
  for (const c of n.children ?? []) { if (c.id === id) return n; const r = parentOf(c, id); if (r) return r; }
  return null;
}
function mapTree(n: Node, fn: (n: Node) => Node): Node {
  const m = fn(n);
  return m.children ? { ...m, children: m.children.map((c) => mapTree(c, fn)) } : m;
}
function removeNode(n: Node, id: string): Node {
  return { ...n, children: n.children?.filter((c) => c.id !== id).map((c) => removeNode(c, id)) };
}
function insertInto(n: Node, parentId: string, node: Node, index?: number): Node {
  return mapTree(n, (x) => {
    if (x.id !== parentId || !x.children) return x;
    const ch = [...x.children];
    ch.splice(index ?? ch.length, 0, node);
    return { ...x, children: ch };
  });
}
function newNode(kind: Kind): Node {
  const n: Node = { id: nid(kind), kind, props: { ...DEFAULTS[kind] } };
  if (CONTAINERS.includes(kind)) n.children = [];
  return n;
}

// ───── 画板内容渲染（各尺寸共用，靠 data-nid 联动） ─────
interface Issue { vp: number; id: string; kind: 'row' | 'grid'; msg: string; need: number; have: number }
type Preview = { id: string; props: Props } | null;

function RenderNode({ n, preview }: { n: Node; preview: Preview }) {
  const p = preview && preview.id === n.id ? { ...n.props, ...preview.props } : n.props;
  const kids = (n.children ?? []).map((c) => <RenderNode key={c.id} n={c} preview={preview} />);
  const base = { 'data-nid': n.id, 'data-kind': n.kind } as Record<string, string>;
  switch (n.kind) {
    case 'Surface':
      return <div {...base} data-container="" className={`bd-n bd-surface bd-pad-${p.pad}`}>{kids.length ? kids : <Empty />}</div>;
    case 'Stack':
      return <div {...base} data-container="" className={`bd-n bd-stack bd-gap-${p.gap}`}>{kids.length ? kids : <Empty />}</div>;
    case 'Row': {
      const more = p.overflow === 'more';
      return (
        <div
          {...base}
          data-container=""
          className={`bd-n bd-row bd-gap-${p.gap} bd-al-${p.align}${p.wrap ? ' is-wrap' : ''}${p.compact === 'stack' ? ' is-stack' : ''}${more ? ' is-more' : ''}`}
        >
          {kids.length ? kids : <Empty />}
          {more && <IconButton className="bd-more" size="md" variant="neutral" aria-label="更多"><Icon name="more" size={14} /></IconButton>}
        </div>
      );
    }
    case 'Grid':
      return (
        <div
          {...base}
          data-container=""
          className={`bd-n bd-grid${p.cols === 'auto' ? '' : ' is-fixed'}`}
          style={{ '--bd-cols': p.cols === 'auto' ? undefined : p.cols, '--bd-min': `${p.min}px` } as CSSProperties}
        >
          {kids.length ? kids : <Empty />}
        </div>
      );
    case 'Text':
      return <div {...base} className={`bd-n bd-text bd-text--${p.size}`}>{String(p.text)}</div>;
    case 'Button':
      return <span {...base} className="bd-n bd-leaf"><Button variant={p.variant as 'neutral'} tabIndex={-1}>{String(p.label)}</Button></span>;
    case 'Chip':
      return <span {...base} className="bd-n bd-leaf"><Chip tabIndex={-1}>{String(p.label)}</Chip></span>;
    case 'TextField':
      return <span {...base} className="bd-n bd-leaf bd-leaf--field"><TextField placeholder={String(p.placeholder)} tabIndex={-1} /></span>;
    case 'Switch':
      return <label {...base} className="bd-n bd-leaf bd-switch"><Switch defaultChecked tabIndex={-1} /><span>{String(p.label)}</span></label>;
    case 'Card':
      return (
        <div {...base} className="bd-n bd-leaf bd-leaf--card">
          <Card variant="raised"><div className="bd-card__t">{String(p.title)}</div><div className="bd-card__b">{String(p.body)}</div></Card>
        </div>
      );
  }
}
const Empty = () => <div className="bd-empty">拖入组件</div>;

// ───── 属性契约 → 字段 ─────
type Field = { key: string; label: string; type: 'seg' | 'text' | 'switch'; options?: { value: string; label: string }[]; scope?: 'compact' };
const SCALE = [{ value: 'xs', label: 'xs' }, { value: 'sm', label: 'sm' }, { value: 'md', label: 'md' }, { value: 'lg', label: 'lg' }];
const FIELDS: Record<Kind, Field[]> = {
  Surface: [{ key: 'pad', label: '内边距', type: 'seg', options: SCALE }],
  Stack: [{ key: 'gap', label: '间距', type: 'seg', options: SCALE }],
  Row: [
    { key: 'gap', label: '间距', type: 'seg', options: SCALE },
    { key: 'align', label: '对齐', type: 'seg', options: [{ value: 'start', label: '起' }, { value: 'center', label: '中' }, { value: 'end', label: '末' }, { value: 'between', label: '两端' }] },
    { key: 'wrap', label: '允许换行', type: 'switch' },
    { key: 'overflow', label: '放不下', type: 'seg', options: [{ value: 'none', label: '不处理' }, { value: 'more', label: '收进更多' }] },
    { key: 'compact', label: '紧凑档', type: 'seg', options: [{ value: 'keep', label: '保持横排' }, { value: 'stack', label: '改纵向' }], scope: 'compact' },
  ],
  Grid: [
    { key: 'cols', label: '列数', type: 'seg', options: [{ value: 'auto', label: '自动' }, { value: '2', label: '2' }, { value: '3', label: '3' }, { value: '4', label: '4' }] },
    { key: 'min', label: '最小列宽', type: 'seg', options: [{ value: '140', label: '140' }, { value: '160', label: '160' }, { value: '200', label: '200' }] },
  ],
  Text: [
    { key: 'text', label: '文字', type: 'text' },
    { key: 'size', label: '字号', type: 'seg', options: [{ value: 'sm', label: 'sm' }, { value: 'md', label: 'md' }, { value: 'lg', label: 'lg' }, { value: 'xl', label: 'xl' }] },
  ],
  Button: [
    { key: 'label', label: '文字', type: 'text' },
    { key: 'variant', label: '变体', type: 'seg', options: [{ value: 'primary', label: '主要' }, { value: 'neutral', label: '常规' }, { value: 'ghost', label: '幽灵' }] },
  ],
  Chip: [{ key: 'label', label: '文字', type: 'text' }],
  TextField: [{ key: 'placeholder', label: '占位文字', type: 'text' }],
  Switch: [{ key: 'label', label: '标签', type: 'text' }],
  Card: [{ key: 'title', label: '标题', type: 'text' }, { key: 'body', label: '正文', type: 'text' }],
};

interface Fix { key: string; title: string; desc: string; props: Props; scope: 'all' | 'compact' }
function fixesFor(issue: Issue): Fix[] {
  if (issue.kind === 'row') return [
    { key: 'wrap', title: '允许换行', desc: '放不下的项自动折到下一行', props: { wrap: true }, scope: 'all' },
    { key: 'more', title: '收进「更多」', desc: '紧凑档只留前两项，其余进菜单', props: { overflow: 'more' }, scope: 'all' },
    { key: 'stack', title: '紧凑档改纵向', desc: '仅 < 600 宽度时纵向排列', props: { compact: 'stack' }, scope: 'compact' },
  ];
  return [
    { key: 'auto', title: '按最小宽度自动排列', desc: '列数随宽度变化', props: { cols: 'auto' }, scope: 'all' },
    { key: 'min', title: '最小列宽改 140', desc: '更多尺寸能放下', props: { min: '140' }, scope: 'all' },
  ];
}

function codegen(n: Node, d = 0): string {
  const pad = '  '.repeat(d);
  const tag = n.kind;
  const attrs = Object.entries(n.props)
    .filter(([k]) => !['text', 'label', 'title', 'body'].includes(k))
    .map(([k, v]) => (typeof v === 'boolean' ? (v ? ` ${k}` : '') : ` ${k}="${v}"`))
    .join('');
  const text = n.props.text ?? n.props.label ?? n.props.title;
  if (n.children?.length) return `${pad}<${tag}${attrs}>\n${n.children.map((c) => codegen(c, d + 1)).join('\n')}\n${pad}</${tag}>`;
  if (text != null) return `${pad}<${tag}${attrs}>${String(text)}</${tag}>`;
  return `${pad}<${tag}${attrs} />`;
}

// ───── 主组件 ─────
export default function BoardDraft() {
  const q = new URLSearchParams(location.search);
  const [dir, setDir] = useState(q.get('dir') === '1' ? '1' : '2');
  const [theme, setTheme] = useState(q.get('theme') === 'light' ? 'light' : 'dark');
  useEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);

  const [tree, setTree] = useState<Node>(initialTree);
  const [sel, setSel] = useState<string | null>('row-1');
  const [hov, setHov] = useState<string | null>(null);
  const [tab, setTab] = useState<'props' | 'fix'>('props');
  const [scope, setScope] = useState<'all' | 'down'>('all');
  const [preview, setPreview] = useState<Preview>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [checking, setChecking] = useState(false);
  const [helping, setHelping] = useState(false);
  const [codeOpen, setCodeOpen] = useState(false);
  const [zoom, setZoom] = useState<'fit' | '100'>('fit');
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [justFixed, setJustFixed] = useState<string | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  const frameRefs = useRef<(HTMLDivElement | null)[]>([]);
  const [scale, setScale] = useState(0.5);
  const [heights, setHeights] = useState<number[]>(VPS.map(() => 400));

  // 适配缩放：按自然高度和换行排布，找最大能放下的比例
  useLayoutEffect(() => {
    const st = stageRef.current;
    if (!st) return;
    const fit = () => {
      const hs = frameRefs.current.map((f) => (f ? f.scrollHeight : 400));
      setHeights(hs);
      if (zoom === '100') { setScale(1); return; }
      const W = st.clientWidth - 48, H = st.clientHeight - 48, gap = 20, label = 30;
      let best = 0.2;
      for (let k = 1; k >= 0.2; k -= 0.01) {
        let x = 0, rowH = 0, total = 0;
        VPS.forEach((v, i) => {
          const w = v.w * k;
          if (x > 0 && x + gap + w > W) { total += rowH + gap; x = 0; rowH = 0; }
          x += (x > 0 ? gap : 0) + w;
          rowH = Math.max(rowH, hs[i] * k + label);
        });
        total += rowH;
        if (total <= H && VPS.every((v) => v.w * k <= W)) { best = k; break; }
      }
      setScale(best);
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(st);
    frameRefs.current.forEach((f) => f && ro.observe(f));
    return () => ro.disconnect();
  }, [zoom, tree, preview]);

  // 停止编辑 400ms 后对每个尺寸做真实溢出测量
  const runCheck = useCallback(() => {
    const out: Issue[] = [];
    frameRefs.current.forEach((f, i) => {
      if (!f) return;
      f.querySelectorAll<HTMLElement>('[data-kind="Row"],[data-kind="Grid"]').forEach((el) => {
        if (el.scrollWidth > el.clientWidth + 1) {
          const kind = el.dataset.kind === 'Row' ? 'row' : 'grid';
          const n = el.children.length;
          out.push({
            vp: VPS[i].w, id: el.dataset.nid!, kind, need: el.scrollWidth, have: el.clientWidth,
            msg: kind === 'row'
              ? `横排里 ${n} 项总宽 ${el.scrollWidth}px，这里只有 ${el.clientWidth}px`
              : `网格列数固定，需要 ${el.scrollWidth}px，这里只有 ${el.clientWidth}px`,
          });
        }
      });
    });
    setIssues(out);
    setChecking(false);
  }, []);
  useEffect(() => {
    if (preview) return;
    setChecking(true);
    const t = setTimeout(runCheck, 400);
    return () => clearTimeout(t);
  }, [tree, preview, runCheck]);

  const selNode = sel ? find(tree, sel) : null;
  const selIssues = issues.filter((i) => i.id === sel);
  const firstIssue = selIssues[0] ?? issues[0] ?? null;
  const issueNode = firstIssue ? find(tree, firstIssue.id) : null;

  const setProp = (id: string, key: string, v: string | boolean) =>
    setTree((t) => mapTree(t, (n) => (n.id === id ? { ...n, props: { ...n.props, [key]: v } } : n)));
  const applyFix = (id: string, f: Fix) => {
    setPreview(null);
    setTree((t) => mapTree(t, (n) => (n.id === id ? { ...n, props: { ...n.props, ...f.props } } : n)));
    setJustFixed(f.key);
    setTimeout(() => setJustFixed(null), 1400);
  };

  const pickFromFrame = (e: React.MouseEvent) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-nid]');
    if (!el) return;
    e.stopPropagation();
    setSel(el.dataset.nid!);
    setTab(issues.some((i) => i.id === el.dataset.nid) ? 'fix' : 'props');
  };
  const hoverFromFrame = (e: React.MouseEvent) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-nid]');
    setHov(el?.dataset.nid ?? null);
  };

  // 选中 / 悬停 / 问题 / 拖放目标：在所有尺寸里同步打标
  useEffect(() => {
    frameRefs.current.forEach((f, i) => {
      if (!f) return;
      f.querySelectorAll('.is-sel,.is-hov,.is-bad,.is-drop').forEach((el) => el.classList.remove('is-sel', 'is-hov', 'is-bad', 'is-drop'));
      if (sel) f.querySelector(`[data-nid="${sel}"]`)?.classList.add('is-sel');
      if (hov && hov !== sel) f.querySelector(`[data-nid="${hov}"]`)?.classList.add('is-hov');
      if (dropTarget) f.querySelector(`[data-nid="${dropTarget}"]`)?.classList.add('is-drop');
      issues.filter((x) => x.vp === VPS[i].w).forEach((x) => f.querySelector(`[data-nid="${x.id}"]`)?.classList.add('is-bad'));
    });
  });

  const onDragStart = (e: DragEvent, kind: Kind) => { e.dataTransfer.setData('text/kind', kind); e.dataTransfer.effectAllowed = 'copy'; };
  const onDragOver = (e: DragEvent) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-container]');
    if (!el) return;
    e.preventDefault();
    setDropTarget(el.dataset.nid!);
  };
  const onDrop = (e: DragEvent) => {
    const kind = e.dataTransfer.getData('text/kind') as Kind;
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-container]');
    setDropTarget(null);
    if (!kind || !el) return;
    e.preventDefault();
    const node = newNode(kind);
    setTree((t) => insertInto(t, el.dataset.nid!, node));
    setSel(node.id);
    setTab('props');
  };
  const insertKind = (kind: Kind) => {
    const target = selNode && CONTAINERS.includes(selNode.kind) ? selNode.id : (sel && parentOf(tree, sel)?.id) || 'stack-1';
    const node = newNode(kind);
    setTree((t) => insertInto(t, target, node));
    setSel(node.id);
  };
  const del = () => {
    if (!sel || sel === 'surface-1') return;
    const p = parentOf(tree, sel);
    setTree((t) => removeNode(t, sel));
    setSel(p?.id ?? null);
  };

  const helpMe = () => {
    if (!firstIssue) return;
    setHelping(true);
    setTimeout(() => {
      const f = fixesFor(firstIssue).find((x) => x.key === 'more') ?? fixesFor(firstIssue)[0];
      applyFix(firstIssue.id, f);
      setHelping(false);
    }, 900);
  };

  const vpIssues = (w: number) => issues.filter((i) => i.vp === w);
  const code = useMemo(() => codegen(tree), [tree]);

  return (
    <div className={`bd bd--d${dir}`} onClick={() => setSel(null)}>
      <header className="bd-top" onClick={(e) => e.stopPropagation()}>
        <IconButton size="sm" aria-label="返回"><Icon name="arrow-left" size={15} /></IconButton>
        <span className="bd-top__t">设计系统</span>
        <Badge>Cosyee</Badge>
        <span className="bd-top__sep" />
        <SegmentedControl size="sm" value="board" onChange={() => {}} items={[{ value: 'gallery', label: '陈列页' }, { value: 'board', label: '画板' }]} />
        <span className="bd-top__doc"><Icon name="file" size={13} />发布设置页<span className="bd-muted">· 已保存</span></span>
        <span className="bd-grow" />
        <IconButton size="sm" aria-label="撤销"><Icon name="undo" size={14} /></IconButton>
        <SegmentedControl size="sm" value={zoom} onChange={setZoom} items={[{ value: 'fit', label: '适配' }, { value: '100', label: '100%' }]} />
        <SegmentedControl size="sm" value={theme} onChange={setTheme} items={[{ value: 'dark', label: '深色' }, { value: 'light', label: '浅色' }]} />
        <Button size="sm" variant="neutral" onClick={() => setCodeOpen((v) => !v)}><Icon name="terminal" size={13} />生成代码</Button>
        <Button size="sm" variant="primary">定稿</Button>
      </header>

      <div className="bd-body">
        <aside className="bd-left" onClick={(e) => e.stopPropagation()}>
          {PALETTE.map((g) => (
            <section key={g.group} className="bd-sec">
              <div className="bd-sec__h">{g.group}</div>
              <div className="bd-pal">
                {g.items.map((it) => (
                  <button
                    key={it.kind}
                    type="button"
                    draggable
                    onDragStart={(e) => onDragStart(e, it.kind)}
                    onDragEnd={() => setDropTarget(null)}
                    onDoubleClick={() => insertKind(it.kind)}
                    className="bd-pal__it"
                    title="拖进画板，或双击插入到选中的容器"
                  >
                    <Icon name={it.icon} size={14} />
                    <span>{it.label}</span>
                  </button>
                ))}
              </div>
            </section>
          ))}
          <section className="bd-sec bd-sec--grow">
            <div className="bd-sec__h">大纲</div>
            <Outline n={tree} d={0} sel={sel} hov={hov} issues={issues} onSel={(id) => { setSel(id); setTab(issues.some((i) => i.id === id) ? 'fix' : 'props'); }} onHov={setHov} />
          </section>
        </aside>

        <main className="bd-stage" ref={stageRef} onDragOver={onDragOver} onDrop={onDrop} onDragLeave={() => setDropTarget(null)}>
          <div className="bd-frames" style={{ '--k': scale } as CSSProperties}>
            {VPS.map((v, i) => {
              const bad = vpIssues(v.w);
              return (
                <div key={v.w} className={`bd-fw${bad.length ? ' has-bad' : ''}${preview ? ' is-preview' : ''}`} style={{ width: v.w * scale }}>
                  <div className="bd-fw__lbl">
                    <span className="bd-fw__pill">
                      <span className="bd-fw__w">{v.w}</span>
                      <span className="bd-fw__name">{v.name}</span>
                      <span className="bd-fw__tier">{v.tier}</span>
                    </span>
                    <span className="bd-grow" />
                    {bad.length > 0 ? (
                      <button
                        type="button"
                        className="bd-fw__bad"
                        onClick={(e) => { e.stopPropagation(); setSel(bad[0].id); setTab('fix'); }}
                        title={bad[0].msg}
                      >
                        <StatusDot tone="danger" />{bad.length}
                      </button>
                    ) : (
                      <span className={`bd-fw__ok${checking ? ' is-checking' : ''}`}><StatusDot tone={checking ? 'muted' : 'ok'} /></span>
                    )}
                  </div>
                  <div className="bd-fw__clip" style={{ height: heights[i] * scale }}>
                    <div
                      className="bd-frame"
                      ref={(el) => { frameRefs.current[i] = el; }}
                      style={{ width: v.w, transform: `scale(${scale})` }}
                      onClick={pickFromFrame}
                      onMouseMove={hoverFromFrame}
                      onMouseLeave={() => setHov(null)}
                    >
                      <RenderNode n={tree} preview={preview} />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </main>

        <aside className="bd-right" onClick={(e) => e.stopPropagation()}>
          <div className="bd-right__tabs">
            <SegmentedControl
              size="sm"
              value={tab}
              onChange={setTab}
              items={[
                { value: 'props', label: '属性' },
                { value: 'fix', label: <span className="bd-tablbl">修复{issues.length > 0 && <span className="bd-tabcount">{new Set(issues.map((i) => i.id)).size}</span>}</span> },
              ]}
            />
          </div>

          {tab === 'props' && (selNode ? (
            <div className="bd-props">
              <div className="bd-props__hd">
                <span className="bd-props__kind">{KIND_LABEL[selNode.kind]}</span>
                <code className="bd-muted">{selNode.id}</code>
                <span className="bd-grow" />
                <IconButton size="sm" aria-label="删除" onClick={del}><Icon name="trash" size={13} /></IconButton>
              </div>
              <div className="bd-scope">
                <span className="bd-muted">作用于</span>
                <SegmentedControl size="sm" value={scope} onChange={setScope} items={[{ value: 'all', label: '所有尺寸' }, { value: 'down', label: '仅紧凑档' }]} />
              </div>
              {FIELDS[selNode.kind].map((f) => (
                <div key={f.key} className="bd-field">
                  <div className="bd-field__l">
                    {f.label}
                    {f.scope === 'compact' && <Badge variant="accent">分档</Badge>}
                  </div>
                  {f.type === 'seg' && (
                    <SegmentedControl size="sm" value={String(selNode.props[f.key])} onChange={(v) => setProp(selNode.id, f.key, v)} items={f.options!} />
                  )}
                  {f.type === 'text' && (
                    <TextField size="sm" value={String(selNode.props[f.key])} onChange={(e) => setProp(selNode.id, f.key, e.target.value)} />
                  )}
                  {f.type === 'switch' && (
                    <Switch size="sm" checked={Boolean(selNode.props[f.key])} onCheckedChange={(v) => setProp(selNode.id, f.key, v)} />
                  )}
                </div>
              ))}
              {selIssues.length > 0 && (
                <button type="button" className="bd-props__warn" onClick={() => setTab('fix')}>
                  <StatusDot tone="danger" />
                  <span>{selIssues.map((i) => i.vp).join('、')} 下溢出</span>
                  <span className="bd-grow" />
                  去修复<Icon name="chevron-right" size={12} />
                </button>
              )}
            </div>
          ) : (
            <div className="bd-blank">
              <Icon name="wand" size={18} />
              <div>在任一尺寸里点选节点</div>
              <div className="bd-muted">选中会在所有尺寸同步高亮</div>
            </div>
          ))}

          {tab === 'fix' && (firstIssue && issueNode ? (
            <div className="bd-fix">
              <div className="bd-fix__cause">
                <div className="bd-fix__where">
                  <Badge variant="danger">溢出</Badge>
                  <span>{KIND_LABEL[issueNode.kind]}</span>
                  <code className="bd-muted">{issueNode.id}</code>
                </div>
                <div className="bd-fix__msg">{firstIssue.msg}</div>
                <div className="bd-fix__vps">
                  {VPS.map((v) => {
                    const hit = issues.find((x) => x.id === firstIssue.id && x.vp === v.w);
                    return (
                      <span key={v.w} className={`bd-fix__vp${hit ? ' is-bad' : ''}`}>
                        {v.w}
                        {hit && <span className="bd-muted"> +{hit.need - hit.have}</span>}
                      </span>
                    );
                  })}
                </div>
                <div className="bd-meter">
                  <i style={{ width: `${(firstIssue.have / firstIssue.need) * 100}%` }} />
                </div>
              </div>
              <div className="bd-sec__h">候选修法 · 悬停预览所有尺寸</div>
              <div className="bd-fix__list" onMouseLeave={() => setPreview(null)}>
                {fixesFor(firstIssue).map((f) => (
                  <button
                    key={f.key}
                    type="button"
                    className={`bd-fixit${justFixed === f.key ? ' is-done' : ''}`}
                    onMouseEnter={() => setPreview({ id: firstIssue.id, props: f.props })}
                    onFocus={() => setPreview({ id: firstIssue.id, props: f.props })}
                    onClick={() => applyFix(firstIssue.id, f)}
                  >
                    <span className="bd-fixit__t">
                      {f.title}
                      {f.scope === 'all' ? <Badge variant="ok">所有尺寸</Badge> : <Badge>仅紧凑档</Badge>}
                    </span>
                    <span className="bd-fixit__d">{f.desc}</span>
                  </button>
                ))}
              </div>
              <Button variant="primary" loading={helping} onClick={helpMe}><Icon name="wand" size={13} />帮我修</Button>
              <div className="bd-muted bd-fix__foot">修法只用规范里已有的属性，不写死宽度；应用后自动复查所有尺寸。</div>
            </div>
          ) : (
            <div className="bd-blank">
              <StatusDot tone="ok" />
              <div>所有尺寸都没有问题</div>
              <div className="bd-muted">停止编辑后自动检查截断、溢出与触控尺寸</div>
            </div>
          ))}
        </aside>
      </div>

      <footer className="bd-status" onClick={(e) => e.stopPropagation()}>
        {VPS.map((v) => {
          const n = vpIssues(v.w).length;
          return (
            <span key={v.w} className="bd-status__vp">
              <StatusDot tone={checking ? 'muted' : n ? 'danger' : 'ok'} />
              {v.w}
            </span>
          );
        })}
        <span className="bd-status__sep" />
        <span className="bd-muted">{checking ? '检查中…' : issues.length ? `${new Set(issues.map((i) => i.id)).size} 处问题` : '全部通过'}</span>
        <span className="bd-grow" />
        <span className="bd-muted">lint 新增违规 0</span>
        <span className="bd-status__sep" />
        <SegmentedControl size="sm" value={dir} onChange={setDir} items={[{ value: '1', label: '方向 1 工作台' }, { value: '2', label: '方向 2 环境画布' }]} />
      </footer>

      {codeOpen && (
        <div className="bd-code" onClick={(e) => e.stopPropagation()}>
          <div className="bd-code__hd">
            <span>生成的 JSX</span>
            <Badge variant="ok">lint 通过</Badge>
            <span className="bd-grow" />
            <IconButton size="sm" aria-label="复制"><Icon name="copy" size={13} /></IconButton>
            <IconButton size="sm" aria-label="关闭" onClick={() => setCodeOpen(false)}><Icon name="close" size={13} /></IconButton>
          </div>
          <pre>{code}</pre>
        </div>
      )}
    </div>
  );
}

function Outline({ n, d, sel, hov, issues, onSel, onHov }: {
  n: Node; d: number; sel: string | null; hov: string | null; issues: Issue[];
  onSel: (id: string) => void; onHov: (id: string | null) => void;
}): ReactNode {
  const bad = issues.some((i) => i.id === n.id);
  return (
    <>
      <button
        type="button"
        className={`bd-ol${sel === n.id ? ' is-on' : ''}${hov === n.id ? ' is-hov' : ''}`}
        style={{ paddingLeft: `calc(var(--sp-2) + ${d} * var(--sp-3))` }}
        onClick={() => onSel(n.id)}
        onMouseEnter={() => onHov(n.id)}
        onMouseLeave={() => onHov(null)}
      >
        <span className={`bd-ol__k${CONTAINERS.includes(n.kind) ? ' is-box' : ''}`} />
        <span className="bd-ol__n">{KIND_LABEL[n.kind]}</span>
        <span className="bd-ol__v">{String(n.props.label ?? n.props.text ?? n.props.title ?? '')}</span>
        {bad && <StatusDot tone="danger" />}
      </button>
      {n.children?.map((c) => <Outline key={c.id} n={c} d={d + 1} sel={sel} hov={hov} issues={issues} onSel={onSel} onHov={onHov} />)}
    </>
  );
}
