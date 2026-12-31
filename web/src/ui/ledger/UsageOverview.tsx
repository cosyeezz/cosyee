// 总用量面板：左边按 后端 → 账号 → 模型 逐级选，右边看选中项的请求、token、花费、按天走势与构成；
// 选中具体账号时下方嵌入该账号的额度窗口（复用 LedgerPanel 的内嵌模式）。
// 数据来自 GET /api/ledger/summary（按账本请求聚合，不依赖额度快照）。
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { LedgerBackend, LedgerSummary, LedgerSummaryAccount, LedgerSummaryRange } from '@cosyee/shared';
import { api } from '../../core/api';
import { formatCredits, formatUsd } from '../context/cost';
import { BrandIcon } from '../icons/BrandIcon';
import { Icon } from '../icons/Icon';
import { OpenUsage } from '../toolbox/ServiceTools';
import { UsageMigration } from '../toolbox/UsageMigration';
import { Button, IconButton, MeterBar, SegmentedControl } from '../kit';
import { canAnimate } from '../motion/reduced';
import { useDismiss } from '../sidebar/useDismiss';
import { useFocusTrap } from '../sidebar/useFocusTrap';
import {
  CODEBUDDY_CNY_HINT,
  formatCodeBuddyCny,
  formatCodeBuddyCredits,
  formatLedgerTokens,
  formatModelName,
  totalTokens,
  unpricedHint,
} from './format';
import { LedgerPanel } from './LedgerPanel';
import {
  accountKey,
  accountLabel,
  ALL_KEY,
  BACKEND_COLOR,
  BACKEND_NAME,
  backendKey,
  brandOf,
  cacheHitRate,
  creditSplit,
  dayLabel,
  EMPTY_TOTALS,
  formatCount,
  metricOf,
  modelKey,
  resolveNode,
  type OverviewKey,
  type OverviewMetric,
  type OverviewNode,
} from './overviewModel';
import './UsageOverview.css';

export interface UsageOverviewTarget {
  backend: LedgerBackend;
  account: string;
  accountName?: string;
  plan?: string | null;
}

export interface UsageOverviewProps {
  onClose: () => void;
  /** 预选的账号（从账号卡「用量」进入时） */
  initial?: UsageOverviewTarget | null;
  defaultRange?: LedgerSummaryRange;
  /** true = 内嵌渲染（dev 预览）；默认模态弹层 */
  inline?: boolean;
  renderHead?: (controls: React.ReactNode, caption?: string) => React.ReactNode;
  /** 固定当前时间（dev 预览 / 测试），传给内嵌的额度窗口列表 */
  now?: number;
}

type LoadState =
  | { status: 'loading' }
  | { status: 'ok'; data: LedgerSummary }
  | { status: 'error'; message: string };

const RANGE_ITEMS = [
  { value: '1d' as const, label: '今天' },
  { value: '7d' as const, label: '7 天' },
  { value: '30d' as const, label: '30 天' },
];
const METRIC_ITEMS = [
  { value: 'requests' as const, label: '请求' },
  { value: 'tokens' as const, label: 'Token' },
  { value: 'cost' as const, label: '花费' },
];

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function compact(n: number): string {
  if (n >= 100_000) return `${Math.round(n / 1000)}k`;
  return formatCount(n);
}

function formatMetric(v: number, m: OverviewMetric): string {
  if (m === 'requests') return formatCount(v);
  if (m === 'tokens') return formatLedgerTokens(v);
  return formatUsd(v);
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function rangeCaption(s: LedgerSummary): string {
  const a = new Date(s.sinceAt);
  const b = new Date(Math.max(s.sinceAt, s.untilAt - 1));
  const d = (x: Date) => `${pad2(x.getMonth() + 1)}/${pad2(x.getDate())}`;
  return d(a) === d(b) ? d(a) : `${d(a)} – ${d(b)}`;
}

type PinnedTarget = UsageOverviewTarget & { accountKind?: LedgerSummaryAccount['accountKind']; model?: string | null };

/** 只为导航和空节点补齐路径，不把上个账期的用量带过来。null 表示未记录模型，undefined 表示选中账号。 */
function withPinned(data: LedgerSummary, target: PinnedTarget): LedgerSummary {
  const { backend, account, model } = target;
  const b = data.tree.find((row) => row.backend === backend);
  const a = b?.accounts.find((row) => row.account === account);
  if (a && (model === undefined || a.models.some((row) => row.model === model))) return data;
  const row: LedgerSummaryAccount = a ?? {
    ...EMPTY_TOTALS, account, accountName: target.accountName ?? null,
    accountKind: target.accountKind ?? 'subscription', models: [],
  };
  const pinned = model === undefined ? row : { ...row, models: [...row.models, { ...EMPTY_TOTALS, model }] };
  const accounts = b?.accounts ?? [];
  const branch = {
    ...(b ?? EMPTY_TOTALS), backend,
    accounts: a ? accounts.map((item) => item === a ? pinned : item) : [...accounts, pinned],
  };
  return { ...data, tree: b ? data.tree.map((item) => item === b ? branch : item) : [...data.tree, branch] };
}

export function UsageOverview({ onClose, initial = null, defaultRange = '7d', inline = false, renderHead, now }: UsageOverviewProps) {
  const [range, setRange] = useState<LedgerSummaryRange>(defaultRange);
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const openUsage = useContext(OpenUsage);
  const [selected, setSelected] = useState<OverviewKey>(() =>
    initial ? accountKey(initial.backend, initial.account) : ALL_KEY,
  );
  const [pinned, setPinned] = useState<PinnedTarget | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() =>
    initial ? new Set([backendKey(initial.backend), accountKey(initial.backend, initial.account)]) : new Set(),
  );
  const [metric, setMetric] = useState<OverviewMetric>('requests');
  const [leaving, setLeaving] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const closingRef = useRef(false);

  const [revision, setRevision] = useState(0);
  const load = useCallback(() => setRevision((n) => n + 1), []);
  // 刷新、重试和范围切换共用 effect，清理时同时作废旧请求的成功和失败回调。
  useEffect(() => {
    setState({ status: 'loading' });
    let alive = true;
    api.ledgerSummary(range).then(
      (data) => alive && setState({ status: 'ok', data }),
      (e) => alive && setState({ status: 'error', message: errText(e) }),
    );
    return () => {
      alive = false;
    };
  }, [range, revision]);

  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    const panel = panelRef.current;
    if (inline || !panel || !canAnimate(panel)) {
      onClose();
      return;
    }
    closingRef.current = true;
    setLeaving(true);
    const anim = panel.animate(
      [
        { opacity: 1, transform: 'translateY(0) scale(1)' },
        { opacity: 0, transform: 'translateY(6px) scale(.97)' },
      ],
      { duration: 170, easing: 'cubic-bezier(.4, 0, 1, 1)', fill: 'forwards' },
    );
    scrimRef.current?.animate([{}, { backgroundColor: 'transparent', backdropFilter: 'blur(0px)' }], {
      duration: 170,
      easing: 'ease-in',
      fill: 'forwards',
    });
    anim.onfinish = () => onClose();
    anim.oncancel = () => onClose();
  }, [inline, onClose]);

  useFocusTrap(panelRef, !inline && !leaving);
  useDismiss(!inline && !leaving, panelRef, requestClose);

  const data = state.status === 'ok' ? state.data : null;
  const navigation = useMemo(() => {
    if (!data) return null;
    const tree = initial ? withPinned(data, initial) : data;
    return pinned ? withPinned(tree, pinned) : tree;
  }, [data, initial, pinned]);
  const node = useMemo<OverviewNode | null>(() => {
    if (!data || !navigation) return null;
    return resolveNode(data, selected, metric) ?? resolveNode(navigation, selected, metric) ?? resolveNode(data, ALL_KEY, metric);
  }, [data, navigation, selected, metric]);

  const choose = (key: OverviewKey) => {
    const hit = navigation && resolveNode(navigation, key, metric);
    const a = hit?.account;
    if (hit?.backend && a) {
      setPinned({
        backend: hit.backend, account: a.account, accountName: accountLabel(a),
        accountKind: a.accountKind, model: hit.model?.model,
      });
    } else if (hit?.level !== 'backend' || hit.backend !== pinned?.backend) {
      // 点击补出的父级时保留路径，否则刚选中的后端会随子项一起消失。
      setPinned(null);
    }
    setSelected(key);
  };

  const select = (key: OverviewKey, expandable: boolean) => {
    if (expandable) {
      setExpanded((prev) => {
        const next = new Set(prev);
        if (selected === key && next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
    }
    choose(key);
  };

  /** 从右侧构成列表点进子项：顺带展开父级 */
  const drill = (key: OverviewKey) => {
    const p = key.split('|');
    setExpanded((prev) => {
      const next = new Set(prev);
      if (p[0] === 'a' || p[0] === 'm') next.add(backendKey(p[1] as LedgerBackend));
      if (p[0] === 'm') next.add(accountKey(p[1] as LedgerBackend, p[2] ?? ''));
      if (p[0] === 'b' || p[0] === 'a') next.add(key);
      return next;
    });
    choose(key);
  };

  const controls = <div className="cz-uov__head-acts">
    <SegmentedControl size="sm" items={RANGE_ITEMS} value={range} onChange={setRange} aria-label="统计范围" />
    <IconButton size="sm" aria-label="刷新" disabled={state.status === 'loading'} onClick={() => load()}>
      <Icon name="refresh" size={14} />
    </IconButton>
    {!inline && <IconButton size="sm" aria-label="关闭" onClick={requestClose}><Icon name="close" size={14} /></IconButton>}
  </div>;
  const panel = (
    <div
      ref={panelRef}
      className={`cz-uov${inline ? ' is-inline' : ' cz-uov--modal'}${leaving ? ' is-leaving' : ''}`}
      role={inline ? 'region' : 'dialog'}
      aria-modal={inline ? undefined : 'true'}
      aria-label="总用量"
    >
      {!(inline && renderHead) && <header className="cz-uov__head">
        <div className="cz-uov__head-title">
          <h2>总用量</h2>
          {openUsage && <Button size="sm" className="cz-open-usage" aria-label="用量明细"
            onClick={() => openUsage(node?.account?.account || (initial && selected === accountKey(initial.backend, initial.account) ? initial.account : undefined))}>
            用量明细
          </Button>}
          {data && data.enabled && <span className="cz-uov__range-cap">{rangeCaption(data)}</span>}
        </div>
        {controls}
      </header>}
      {openUsage && !openUsage.failure && <UsageMigration onDone={load} />}

      {state.status === 'error' && (
        <div className="cz-uov__state" role="alert">
          <Icon name="alert" size={18} />
          <div className="cz-uov__state-title">读取总用量失败</div>
          <div className="cz-uov__state-desc">{state.message}</div>
          <button type="button" className="ui-btn ui-btn--sm" onClick={() => load()}>
            重试
          </button>
        </div>
      )}

      {data && !data.enabled && (
        <div className="cz-uov__state" role="alert">
          <Icon name="alert" size={18} />
          <div className="cz-uov__state-title">账本统计已停用</div>
          <div className="cz-uov__state-desc">
            服务端写入用量数据库失败时会自动停用账本，避免影响正常对话。请检查磁盘空间或服务日志后重启服务。
          </div>
        </div>
      )}

      {(state.status === 'loading' || (data && data.enabled)) && (
        <div className="cz-uov__body">
          <nav className="cz-uov__nav" aria-label="后端与账号">
            {state.status === 'loading' ? (
              <div className="cz-uov__nav-skel" aria-busy="true" aria-label="正在读取">
                {[0, 1, 2, 3, 4].map((i) => (
                  <span key={i} className="ui-skeleton" />
                ))}
              </div>
            ) : (
              navigation && (
                <UsageTree
                  data={navigation}
                  selected={node?.key ?? selected}
                  expanded={expanded}
                  onSelect={select}
                />
              )
            )}
          </nav>
          <section className="cz-uov__detail" aria-live="polite">
            {state.status === 'loading' || !node || !data ? (
              <div className="cz-uov__detail-skel" aria-hidden="true">
                <span className="ui-skeleton cz-uov__skel-title" />
                <div className="cz-uov__stats">
                  {[0, 1, 2, 3].map((i) => (
                    <span key={i} className="ui-skeleton ui-skeleton--block" />
                  ))}
                </div>
                <span className="ui-skeleton ui-skeleton--block cz-uov__skel-chart" />
              </div>
            ) : (
              <UsageDetail
                key={node.key}
                data={data}
                node={node}
                metric={metric}
                onMetric={setMetric}
                onDrill={drill}
                plan={initial && node.key === accountKey(initial.backend, initial.account) ? initial.plan : null}
                now={now}
              />
            )}
          </section>
        </div>
      )}
    </div>
  );

  if (inline && renderHead) return <>{renderHead(controls, data?.enabled ? rangeCaption(data) : undefined)}<div className="cz-mc-body cz-usage">{panel}</div></>;
  if (inline) return panel;
  return createPortal(
    <div ref={scrimRef} className="cz-uov__scrim">
      {panel}
    </div>,
    document.body,
  );
}

function TreeRow({
  depth,
  label,
  count,
  selected,
  expandable,
  open,
  icon,
  share,
  color,
  onClick,
}: {
  depth: 0 | 1 | 2;
  label: string;
  count: number;
  selected: boolean;
  expandable: boolean;
  open: boolean;
  icon: ReactNode;
  share: number;
  color: string;
  onClick: () => void;
}) {
  return (
    <li role="none">
      <button
        type="button"
        role="treeitem"
        aria-selected={selected}
        aria-expanded={expandable ? open : undefined}
        className={`ui-list__item cz-uov__row cz-uov__row--d${depth}`}
        style={{ '--share-r': Math.max(0, Math.min(1, share)), '--row-c': color } as CSSProperties}
        onClick={onClick}
        title={label}
      >
        <span className={`cz-uov__chev${expandable ? '' : ' is-leaf'}${open ? ' is-open' : ''}`} aria-hidden="true">
          {expandable && <Icon name="chevron-right" size={12} />}
        </span>
        {icon}
        <span className="ui-list__text cz-uov__row-label">{label}</span>
        <span className="ui-list__meta cz-uov__row-count">{compact(count)}</span>
      </button>
    </li>
  );
}

function UsageTree({
  data,
  selected,
  expanded,
  onSelect,
}: {
  data: LedgerSummary;
  selected: OverviewKey;
  expanded: Set<string>;
  onSelect: (key: OverviewKey, expandable: boolean) => void;
}) {
  const total = Math.max(1, data.totals.requests);
  return (
    <ul className="ui-list cz-uov__tree" role="tree" aria-label="后端、账号与模型">
      <TreeRow
        depth={0}
        label="全部"
        count={data.totals.requests}
        selected={selected === ALL_KEY}
        expandable={false}
        open={false}
        icon={<Icon name="chart" size={14} />}
        share={0}
        color="var(--accent)"
        onClick={() => onSelect(ALL_KEY, false)}
      />
      {data.tree.map((b) => {
        const bk = backendKey(b.backend);
        const bOpen = expanded.has(bk);
        const color = BACKEND_COLOR[b.backend];
        return (
          <li role="none" key={bk}>
            <ul role="group" className="cz-uov__group">
              <TreeRow
                depth={0}
                label={BACKEND_NAME(b.backend)}
                count={b.requests}
                selected={selected === bk}
                expandable
                open={bOpen}
                icon={<BrandIcon kind={brandOf(b.backend, b.accounts[0]?.accountKind)} size={14} />}
                share={b.requests / total}
                color={color}
                onClick={() => onSelect(bk, true)}
              />
              {bOpen &&
                b.accounts.map((a) => {
                  const ak = accountKey(b.backend, a.account);
                  const aOpen = expanded.has(ak);
                  return (
                    <li role="none" key={ak}>
                      <ul role="group" className="cz-uov__group">
                        <TreeRow
                          depth={1}
                          label={accountLabel(a)}
                          count={a.requests}
                          selected={selected === ak}
                          expandable={a.models.length > 0}
                          open={aOpen}
                          icon={<span className="cz-uov__dot" style={{ '--dot-c': color } as CSSProperties} />}
                          share={a.requests / Math.max(1, b.requests)}
                          color={color}
                          onClick={() => onSelect(ak, a.models.length > 0)}
                        />
                        {aOpen &&
                          a.models.map((m) => {
                            const mk = modelKey(b.backend, a.account, m.model);
                            return (
                              <TreeRow
                                key={mk}
                                depth={2}
                                label={formatModelName(m.model)}
                                count={m.requests}
                                selected={selected === mk}
                                expandable={false}
                                open={false}
                                icon={null}
                                share={m.requests / Math.max(1, a.requests)}
                                color={color}
                                onClick={() => onSelect(mk, false)}
                              />
                            );
                          })}
                      </ul>
                    </li>
                  );
                })}
            </ul>
          </li>
        );
      })}
    </ul>
  );
}

function Stat({ label, value, note, title }: { label: string; value: string; note?: string | null; title?: string }) {
  return (
    <div className="cz-uov__stat" title={title}>
      <span className="cz-uov__stat-k">{label}</span>
      <span className="cz-uov__stat-v">{value}</span>
      <span className="cz-uov__stat-note">{note ?? ' '}</span>
    </div>
  );
}

function UsageDetail({
  data,
  node,
  metric,
  onMetric,
  onDrill,
  plan,
  now,
}: {
  data: LedgerSummary;
  node: OverviewNode;
  metric: OverviewMetric;
  onMetric: (m: OverviewMetric) => void;
  onDrill: (key: OverviewKey) => void;
  plan: string | null | undefined;
  now?: number;
}) {
  const t = node.totals;
  const tokens = totalTokens(t.tokens);
  const hit = cacheHitRate(t.tokens);
  const share = data.totals.requests > 0 && node.level !== 'all' ? t.requests / data.totals.requests : null;
  const brand = node.backend ? brandOf(node.backend, node.account?.accountKind) : null;
  const showDaily = data.daily.length > 1;

  const partsTotal = node.parts.reduce((s, p) => s + p.value, 0);
  const tokenParts = node.level === 'model';

  // CodeBuddy 积分与 Kiro credits 单位不同，分开写
  const credits = creditSplit(data, node);
  const creditNote =
    [
      credits.codebuddy > 0 ? `${formatCodeBuddyCredits(credits.codebuddy)} ${formatCodeBuddyCny(credits.codebuddy)}` : null,
      credits.other > 0 ? formatCredits(credits.other) : null,
    ]
      .filter(Boolean)
      .join(' · ') || null;
  const creditTitle =
    [
      credits.codebuddy > 0 ? `CodeBuddy 按积分计费：${formatCodeBuddyCredits(credits.codebuddy)}（${CODEBUDDY_CNY_HINT}）` : null,
      credits.other > 0 ? `Kiro CLI 按 credits 计量：${formatCredits(credits.other)}（走 Kiro 额度，不折算美元）` : null,
    ]
      .filter(Boolean)
      .join('；') || undefined;

  return (
    <div className="cz-uov__detail-inner">
      <div className="cz-uov__hero">
        <div className="cz-uov__ident">
          {brand ? (
            <span className="cz-uov__brand">
              <BrandIcon kind={brand} size={18} />
            </span>
          ) : (
            <span className="cz-uov__brand">
              <Icon name="chart" size={16} />
            </span>
          )}
          <div className="cz-uov__ident-text">
            {node.path && <span className="cz-uov__path">{node.path}</span>}
            <h3 className="cz-uov__title" title={node.title}>
              {node.title}
            </h3>
          </div>
          {plan && <span className="ui-badge">{plan}</span>}
          {share !== null && <span className="ui-badge">占全部 {Math.round(share * 100)}%</span>}
        </div>
      </div>

      <div className="cz-uov__stats">
        <Stat
          label="请求"
          value={formatCount(t.requests)}
          note={creditNote}
          title={creditTitle}
        />
        <Stat
          label="Token"
          value={formatLedgerTokens(tokens)}
          note={tokens > 0 ? `输出 ${formatLedgerTokens(t.tokens.output)}` : null}
          title={`${formatCount(tokens)} token`}
        />
        <Stat
          label="等效花费"
          value={formatUsd(t.costUsd)}
          note={t.unpricedRequests > 0 ? `${formatCount(t.unpricedRequests)} 次未计价` : null}
          title={
            `按当前价格表折算的等效 API 花费，按积分计费的请求也照模型价折算` +
            (t.unpricedRequests > 0 ? `；${unpricedHint(t)}` : '')
          }
        />
        <Stat
          label="缓存命中"
          value={hit === null ? '—' : `${Math.round(hit * 100)}%`}
          note={t.tokens.read > 0 ? `命中 ${formatLedgerTokens(t.tokens.read)}` : null}
          title="命中缓存 ÷ 全部输入（含缓存写入）"
        />
      </div>

      {t.requests === 0 ? (
        <div className="cz-uov__empty">
          <Icon name="chart" size={18} />
          <span>这段时间没有请求</span>
        </div>
      ) : (
        <>
          <div className="cz-uov__block-head">
            <span className="cz-uov__block-title">{showDaily ? '按天' : node.partsTitle}</span>
            <SegmentedControl size="sm" items={METRIC_ITEMS} value={metric} onChange={onMetric} aria-label="统计口径" />
          </div>
          {showDaily && <DailyBars data={data} node={node} metric={metric} />}

          {node.parts.length > 0 && (
            <div className="cz-uov__block">
              {showDaily && <span className="cz-uov__block-title">{node.partsTitle}</span>}
              <MeterBar
                className="cz-uov__meter"
                ariaLabel={`${node.partsTitle}占比`}
                segments={node.parts
                  .filter((p) => p.value > 0)
                  .map((p) => ({
                    key: p.key,
                    pct: partsTotal > 0 ? (p.value / partsTotal) * 100 : 0,
                    color: p.color,
                    title: p.label,
                  }))}
              />
              <ul className="cz-uov__parts">
                {node.parts.map((p) => {
                  const pct = partsTotal > 0 ? p.value / partsTotal : 0;
                  const val = tokenParts ? formatLedgerTokens(p.value) : formatMetric(p.value, metric);
                  const inner = (
                    <>
                      <span className="cz-uov__dot" style={{ '--dot-c': p.color } as CSSProperties} />
                      <span className="cz-uov__part-label">{p.label}</span>
                      <span className="cz-uov__part-bar" aria-hidden="true">
                        <span style={{ '--w': `${pct * 100}%`, '--bar-c': p.color } as CSSProperties} />
                      </span>
                      <span className="cz-uov__part-val">{val}</span>
                      <span className="cz-uov__part-pct">{Math.round(pct * 100)}%</span>
                    </>
                  );
                  return (
                    <li key={p.key}>
                      {p.nodeKey ? (
                        <button type="button" className="cz-uov__part" onClick={() => onDrill(p.nodeKey!)}>
                          {inner}
                          <Icon name="chevron-right" size={12} />
                        </button>
                      ) : (
                        <div className="cz-uov__part is-static">{inner}</div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </>
      )}

      {node.level === 'account' && node.backend && (
        <div className="cz-uov__block cz-uov__quota">
          <span className="cz-uov__block-title">额度窗口</span>
          <LedgerPanel
            target={{
              backend: node.backend,
              account: node.key.split('|').slice(2).join('|'),
              accountName: node.title,
              brand: brandOf(node.backend, node.account?.accountKind),
              plan,
            }}
            onClose={() => {}}
            now={now}
            inline
            bare
          />
        </div>
      )}
    </div>
  );
}

function DailyBars({ data, node, metric }: { data: LedgerSummary; node: OverviewNode; metric: OverviewMetric }) {
  const cols = data.daily.map((d) => {
    const segs = node.dayTotals(d).map((s) => ({ ...s, v: metricOf(s.totals, metric) }));
    return { d, segs, sum: segs.reduce((a, s) => a + s.v, 0) };
  });
  const max = Math.max(0, ...cols.map((c) => c.sum));
  const dense = cols.length > 10;
  const tip = (c: (typeof cols)[number]) => {
    let req = 0;
    let tok = 0;
    let cost = 0;
    for (const sg of c.segs) {
      req += sg.totals.requests;
      tok += totalTokens(sg.totals.tokens);
      cost += sg.totals.costUsd;
    }
    return `${c.d.day}：${formatCount(req)} 次请求 · ${formatLedgerTokens(tok)} token · ${formatUsd(cost)}`;
  };
  return (
    <div className={`cz-uov__bars${dense ? ' is-dense' : ''}`} role="img" aria-label="按天用量">
      <span className="cz-uov__bars-max">{max > 0 ? formatMetric(max, metric) : ''}</span>
      <div className="cz-uov__bars-plot">
        {cols.map((c) => (
          <div key={c.d.day} className="cz-uov__col" title={tip(c)}>
            <div className="cz-uov__col-stack" style={{ '--h': `${max > 0 ? (c.sum / max) * 100 : 0}%` } as CSSProperties}>
              {c.segs
                .filter((s) => s.v > 0)
                .map((s) => (
                  <span
                    key={s.key}
                    style={{ '--seg-h': `${c.sum > 0 ? (s.v / c.sum) * 100 : 0}%`, '--seg-c': s.color } as CSSProperties}
                  />
                ))}
            </div>
          </div>
        ))}
      </div>
      <div className="cz-uov__bars-axis" aria-hidden="true">
        {cols.map((c, i) => (
          <span key={c.d.day}>{!dense || i % 5 === 0 || i === cols.length - 1 ? dayLabel(c.d.day) : ''}</span>
        ))}
      </div>
    </div>
  );
}
