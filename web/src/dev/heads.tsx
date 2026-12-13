// 大面板头部统一（B2）预览稿：http://127.0.0.1:5273/?dev=heads&theme=dark|light&ver=old|new&color=now|mid|deep&design=stone|mist|paper&narrow=1&drawers=1
// 「改前」直接用各面板现有的样式文件和结构；「改后」是准备进 kit 的 PanelHead。只有头部是真的，内容区是占位。
import { useEffect, useState, type ReactNode } from 'react';
import '../styles/tokens.css';
import '../styles/motion.css';
import { Badge, Button, IconButton, SegmentedControl, TextField } from '../ui/kit';
import { BrandIcon } from '../ui/icons/BrandIcon';
import { Icon } from '../ui/icons/Icon';
import '../ui/mail/MailPanel.css';
import '../ui/address/AddressPanel.css';
import '../ui/ledger/LedgerPanel.css';
import '../ui/ledger/UsageOverview.css';
import '../ui/evolve/EvolvePanel.css';
import '../ui/sidebar/Sidebar.css';
import '../ui/sidebar/AccountManager.css';
import '../ui/speech/SpeechUsagePanel.css';
import '../ui/flow/flow.css';
import '../ui/flow/systemPrompt/SystemPrompt.css';
import stone from '../../../design/designs/stone.json';
import mist from '../../../design/designs/mist.json';
import paper from '../../../design/designs/paper.json';
import COLORS from './heads-colors.json';
import './heads.css';

const params = new URLSearchParams(location.search);
const DESIGNS = { stone, mist, paper };
type DesignId = keyof typeof DESIGNS;
type Ver = 'old' | 'new';
type ColorStep = 'now' | 'mid' | 'deep';
const pick = <const T extends string>(key: string, all: readonly T[], dflt: NoInfer<T>): T => {
  const v = params.get(key) as T | null;
  return v && all.includes(v) ? v : dflt;
};

/* ───── 改后：统一头部 ───── */

interface PanelHeadProps {
  icon: ReactNode;
  title: string;
  /** 标题右边的小标记（套餐、状态） */
  tag?: ReactNode;
  sub?: ReactNode;
  /** 搜索 / 标签页；窄时换到第二行 */
  center?: ReactNode;
  actions?: ReactNode;
  onRefresh?: () => void;
  onClose: () => void;
}

function PanelHead({ icon, title, tag, sub, center, actions, onRefresh, onClose }: PanelHeadProps) {
  const [spin, setSpin] = useState(false);
  return (
    <header className={`hd${center ? ' has-center' : ''}`}>
      <span className="hd__ic" aria-hidden="true">{icon}</span>
      <div className="hd__info">
        <div className="hd__row">
          <h2 className="hd__title" title={title}>{title}</h2>
          {tag}
        </div>
        {sub && <div className="hd__sub">{sub}</div>}
      </div>
      {center && <div className="hd__center">{center}</div>}
      <div className="hd__acts">
        {actions}
        {onRefresh && (
          <IconButton
            aria-label="刷新"
            title="刷新"
            className={spin ? 'is-spin' : undefined}
            onClick={() => { setSpin(true); onRefresh(); setTimeout(() => setSpin(false), 700); }}
          >
            <Icon name="refresh" size={15} />
          </IconButton>
        )}
        <IconButton aria-label={`关闭${title}`} title="关闭（Esc）" onClick={onClose}><Icon name="close" size={16} /></IconButton>
      </div>
    </header>
  );
}

/* ───── 各面板：改前 / 改后 ───── */

const RANGES = [
  { value: 'today', label: '今天' },
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' },
] as const;
const EVO = [
  { value: 'issues', label: '问题' },
  { value: 'changes', label: '改动' },
  { value: 'skills', label: 'Skill' },
  { value: 'prompt', label: '提示词' },
  { value: 'monitor', label: '监控' },
] as const;
type EvoTab = (typeof EVO)[number]['value'];
type Range = (typeof RANGES)[number]['value'];
const ADDR_SUB = '真实住宅地址 + 同地域风格姓名 + 临时邮箱，用于地址校验测试';
const noop = () => {};

interface HeadProps { ver: Ver; onClose: () => void }

function MailHead({ onClose }: HeadProps) {
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(false);
  return (
    <PanelHead
      icon={<Icon name="mail" size={18} />}
      title="邮件"
      sub="3 个邮箱 · 12 封未读"
      center={<TextField size="sm" type="search" placeholder="搜索邮件" aria-label="搜索邮件" value={q} onChange={(e) => setQ(e.target.value)} prefix={<Icon name="search" size={14} />} />}
      actions={(
        <>
          <Button size="sm" variant={sel ? 'neutral' : 'ghost'} onClick={() => setSel(!sel)}>{sel ? '完成' : '选择'}</Button>
          <IconButton aria-label="在独立窗口打开" title="在独立窗口打开"><Icon name="pop-out" size={15} /></IconButton>
        </>
      )}
      onRefresh={noop}
      onClose={onClose}
    />
  );
}

function MailOld({ onClose }: HeadProps) {
  return (
    <header className="cz-mail-head">
      <span className="cz-mail-head__ic" aria-hidden="true"><Icon name="mail" size={18} /></span>
      <div className="cz-mail-head__info">
        <div className="cz-mail-head__title">邮件</div>
        <div className="cz-mail-head__sub">3 个邮箱 · 12 封未读</div>
      </div>
      <div className="cz-mail-head__search"><TextField size="sm" type="search" placeholder="搜索邮件" aria-label="搜索邮件" prefix={<Icon name="search" size={14} />} /></div>
      <Button size="sm" variant="ghost">选择</Button>
      <IconButton aria-label="立即同步"><Icon name="refresh" size={15} /></IconButton>
      <IconButton aria-label="在独立窗口打开"><Icon name="pop-out" size={15} /></IconButton>
      <IconButton aria-label="关闭邮件" onClick={onClose}><Icon name="close" size={16} /></IconButton>
    </header>
  );
}

function EvolveHead({ ver, onClose }: HeadProps) {
  const [tab, setTab] = useState<EvoTab>('issues');
  if (ver === 'old') {
    return (
      <header className="cz-evolve__head">
        <div className="cz-evolve__title">
          <span className="cz-evolve__title-ico"><Icon name="wand" size={15} /></span>
          <h2>自我优化</h2>
        </div>
        <div className="cz-evolve-seg" role="tablist" aria-label="问题状态">
          {EVO.map((t) => (
            <button key={t.value} type="button" role="tab" aria-selected={t.value === tab} className={`cz-evolve-seg__btn${t.value === tab ? ' is-active hd-old-on' : ''}`} onClick={() => setTab(t.value)}>{t.label}</button>
          ))}
        </div>
        <div className="cz-evolve__head-acts">
          <button type="button" className="cz-evolve-icon-btn" aria-label="刷新"><Icon name="refresh" size={14} /></button>
          <button type="button" className="cz-evolve-icon-btn" aria-label="关闭" onClick={onClose}><Icon name="close" size={14} /></button>
        </div>
      </header>
    );
  }
  return (
    <PanelHead
      icon={<Icon name="wand" size={18} />}
      title="自我优化"
      center={<SegmentedControl aria-label="页签" items={EVO} value={tab} onChange={setTab} />}
      onRefresh={noop}
      onClose={onClose}
    />
  );
}

function OverviewHead({ ver, onClose }: HeadProps) {
  const [range, setRange] = useState<Range>('7d');
  const seg = <SegmentedControl size="sm" items={RANGES} value={range} onChange={setRange} aria-label="统计范围" />;
  const cap = { today: '12 月 11 日', '7d': '12 月 5 日 – 12 月 11 日', '30d': '11 月 12 日 – 12 月 11 日' }[range];
  if (ver === 'old') {
    return (
      <header className="cz-uov__head">
        <div className="cz-uov__head-title"><h2>总用量</h2><span className="cz-uov__range-cap">{cap}</span></div>
        <div className="cz-uov__head-acts">
          {seg}
          <IconButton size="sm" aria-label="刷新"><Icon name="refresh" size={14} /></IconButton>
          <IconButton size="sm" aria-label="关闭" onClick={onClose}><Icon name="close" size={14} /></IconButton>
        </div>
      </header>
    );
  }
  return <PanelHead icon={<Icon name="chart" size={18} />} title="总用量" sub={cap} center={seg} onRefresh={noop} onClose={onClose} />;
}

function LedgerHead({ ver, onClose }: HeadProps) {
  if (ver === 'old') {
    return (
      <div className="hd-old-ledger">
        <div className="cz-ledger__head">
          <div className="cz-ledger__ident">
            <span className="cz-ledger__brand"><BrandIcon kind="claude" size={16} /></span>
            <div className="cz-ledger__title-wrap">
              <div className="cz-ledger__title-row">
                <h2 className="cz-ledger__title">工作账号</h2><Badge>Max 20x</Badge><span className="cz-ledger__subtitle-tag">用量统计</span>
              </div>
            </div>
          </div>
          <div className="cz-ledger__head-acts">
            <button type="button" className="cz-ledger__icon-btn" aria-label="刷新用量统计"><Icon name="refresh" size={14} /></button>
            <button type="button" className="cz-ledger__icon-btn" aria-label="关闭" onClick={onClose}><Icon name="close" size={14} /></button>
          </div>
        </div>
      </div>
    );
  }
  return <PanelHead icon={<BrandIcon kind="claude" size={18} />} title="工作账号" tag={<Badge>Max 20x</Badge>} sub="用量统计" onRefresh={noop} onClose={onClose} />;
}

function AccountsHead({ ver, onClose }: HeadProps) {
  if (ver === 'old') {
    return (
      <div className="cz-am hd-old-am">
        <div className="cz-acct-mgr__head">
          <h2 className="cz-acct-mgr__title">管理账号</h2>
          <button type="button" className="cz-acct-mgr__btn cz-acct-mgr__btn--ico cz-acct-mgr__usage"><Icon name="chart" size={11} />总用量</button>
          <button type="button" className="cz-acct-mgr__x" aria-label="关闭" onClick={onClose}><Icon name="close" size={14} /></button>
        </div>
      </div>
    );
  }
  return (
    <PanelHead
      icon={<Icon name="users" size={18} />}
      title="管理账号"
      actions={<Button size="sm" variant="ghost" title="全部后端、账号的请求次数、token 与花费"><Icon name="chart" size={14} />总用量</Button>}
      onClose={onClose}
    />
  );
}

function SpeechHead({ ver, onClose }: HeadProps) {
  if (ver === 'old') {
    return (
      <div className="cz-su-head">
        <span className="cz-su-head__ic"><Icon name="waveform" size={18} /></span>
        <div className="cz-su-head__info"><div className="cz-su-head__title">语音用量</div><div className="cz-su-head__sub">本月 · 1 月 1 日重置</div></div>
        <IconButton aria-label="刷新"><Icon name="refresh" size={15} /></IconButton>
        <IconButton aria-label="关闭语音用量" onClick={onClose}><Icon name="close" size={16} /></IconButton>
      </div>
    );
  }
  return <PanelHead icon={<Icon name="waveform" size={18} />} title="语音用量" sub="本月 · 1 月 1 日重置" onRefresh={noop} onClose={onClose} />;
}

function AddressHead({ ver, onClose }: HeadProps) {
  if (ver === 'old') {
    return (
      <header className="cz-addr-head">
        <span className="cz-addr-head__ic"><Icon name="address" size={17} /></span>
        <div className="cz-addr-head__info"><div className="cz-addr-head__title">测试地址</div><div className="cz-addr-head__sub">{ADDR_SUB}</div></div>
        <IconButton aria-label="关闭测试地址" onClick={onClose}><Icon name="close" size={16} /></IconButton>
      </header>
    );
  }
  return <PanelHead icon={<Icon name="address" size={18} />} title="测试地址" sub={ADDR_SUB} onClose={onClose} />;
}

function SubagentHead({ ver, onClose }: HeadProps) {
  if (ver === 'old') {
    return (
      <header className="cz-flow__panel-head">
        <Icon name="hourglass" size={18} />
        <div className="cz-flow__panel-title"><span className="cz-flow__panel-name">盘点大面板头部现状</span></div>
        <span className="cz-flow__ptag cz-flow__agent-state">运行中</span>
        <button type="button" className="cz-flow__head-btn"><Icon name="stop" size={12} />停止</button>
        <button type="button" className="cz-flow__icon-btn" aria-label="关闭" onClick={onClose}><Icon name="close" size={16} /></button>
      </header>
    );
  }
  return (
    <PanelHead
      icon={<Icon name="hourglass" size={18} />}
      title="盘点大面板头部现状"
      sub="运行中"
      actions={<Button size="sm" variant="ghost"><Icon name="stop" size={14} />停止</Button>}
      onClose={onClose}
    />
  );
}

function PromptHead({ ver, onClose }: HeadProps) {
  if (ver === 'old') {
    return (
      <header className="sp-head">
        <div className="sp-head__row">
          <h2 className="sp-head__title">系统提示词</h2>
          <span className="sp-spacer" />
          <IconButton size="sm" aria-label="复制全文"><Icon name="copy" size={14} /></IconButton>
          <IconButton size="sm" aria-label="关闭" onClick={onClose}><Icon name="close" size={14} /></IconButton>
        </div>
      </header>
    );
  }
  return (
    <PanelHead
      icon={<Icon name="note" size={18} />}
      title="系统提示词"
      actions={<IconButton aria-label="复制全文" title="复制全文"><Icon name="copy" size={15} /></IconButton>}
      onClose={onClose}
    />
  );
}

const PANELS: { id: string; name: string; width: number; Head: (p: HeadProps) => JSX.Element; drawer?: boolean }[] = [
  { id: 'mail', name: '邮件', width: 1240, Head: (p) => (p.ver === 'old' ? <MailOld {...p} /> : <MailHead {...p} />) },
  { id: 'evolve', name: '自我优化', width: 1240, Head: EvolveHead },
  { id: 'overview', name: '总用量', width: 980, Head: OverviewHead },
  { id: 'ledger', name: '用量统计', width: 820, Head: LedgerHead },
  { id: 'accounts', name: '管理账号', width: 760, Head: AccountsHead },
  { id: 'speech', name: '语音用量', width: 760, Head: SpeechHead },
  { id: 'address', name: '测试地址', width: 860, Head: AddressHead },
  { id: 'subagent', name: '子代理运行', width: 760, Head: SubagentHead, drawer: true },
  { id: 'prompt', name: '系统提示词', width: 820, Head: PromptHead, drawer: true },
];

/* ───── 浅色状态色 ───── */

function Colors() {
  return (
    <section className="hd-colors" aria-label="状态色">
      <div className="hd-colors__row">
        <Badge variant="ok">已连接</Badge><Badge variant="warn">即将到期</Badge><Badge variant="danger">登录失效</Badge>
        <Button size="sm" variant="danger">移除账号</Button>
      </div>
      <div className="hd-colors__row">
        <span className="hd-tx is-ok"><i />同步完成，共 12 封新邮件</span>
        <span className="hd-tx is-warn"><i />额度剩余 8%</span>
        <span className="hd-tx is-danger"><i />授权码不对，重新复制一次</span>
      </div>
    </section>
  );
}

/* ───── 预览页 ───── */

export default function HeadsPreview() {
  const [theme, setTheme] = useState<'dark' | 'light'>(pick('theme', ['dark', 'light'], 'light'));
  const [design, setDesign] = useState<DesignId>(pick('design', ['stone', 'mist', 'paper'], 'stone'));
  const [ver, setVer] = useState<Ver>(pick('ver', ['old', 'new'], 'new'));
  const [color, setColor] = useState<ColorStep>(pick('color', ['now', 'mid', 'deep'], 'mid'));
  const [narrow, setNarrow] = useState(params.get('narrow') === '1');
  const [drawers, setDrawers] = useState(params.get('drawers') === '1');
  const [closed, setClosed] = useState<string[]>([]);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    const vars: Record<string, string> = { ...DESIGNS[design].palette[theme] };
    if (theme === 'light' && color !== 'now') Object.assign(vars, COLORS[color][design]);
    for (const [k, v] of Object.entries(vars)) root.style.setProperty(`--${k}`, v);
    return () => { for (const k of Object.keys(vars)) root.style.removeProperty(`--${k}`); };
  }, [theme, design, color]);

  const shown = PANELS.filter((p) => !closed.includes(p.id));
  return (
    <div className="hd-page" data-mix={color === 'mid' ? '1' : undefined}>
      <div className="hd-ctl">
        <SegmentedControl size="sm" aria-label="版本" value={ver} onChange={setVer} items={[{ value: 'old', label: '改前' }, { value: 'new', label: '改后' }]} />
        <SegmentedControl size="sm" aria-label="主题" value={theme} onChange={setTheme} items={[{ value: 'light', label: '浅色' }, { value: 'dark', label: '深色' }]} />
        <SegmentedControl size="sm" aria-label="配色" value={design} onChange={setDesign} items={[{ value: 'stone', label: '暖石墨' }, { value: 'mist', label: '冷雾' }, { value: 'paper', label: '纸' }]} />
        {theme === 'light' && (
          <SegmentedControl size="sm" aria-label="浅色状态色" value={color} onChange={setColor} items={[{ value: 'now', label: '现在' }, { value: 'mid', label: '适中' }, { value: 'deep', label: '最深' }]} />
        )}
        <Button size="sm" aria-pressed={narrow} variant={narrow ? 'neutral' : 'ghost'} onClick={() => setNarrow(!narrow)}>手机宽度</Button>
        <Button size="sm" aria-pressed={drawers} variant={drawers ? 'neutral' : 'ghost'} onClick={() => setDrawers(!drawers)}>抽屉也统一</Button>
        {closed.length > 0 && <Button size="sm" variant="ghost" onClick={() => setClosed([])}>还原已关闭的</Button>}
      </div>
      <main className={`hd-main${narrow ? ' is-narrow' : ''}`}>
        <Colors />
        {shown.map(({ id, name, width, Head, drawer }) => (
          <section
            key={id}
            id={`p-${id}`}
            className={`hd-panel${ver === 'new' ? ' is-new' : ''}${drawer ? ' is-drawer' : ''}`}
            style={{ '--w': `${width}px` } as React.CSSProperties}
            aria-label={name}
          >
            <Head ver={drawer && !drawers ? 'old' : ver} onClose={() => setClosed((c) => [...c, id])} />
            <div className="hd-stub" aria-hidden="true"><i /><i /><i /></div>
          </section>
        ))}
      </main>
    </div>
  );
}
