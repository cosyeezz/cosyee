// 顶栏「语音用量」管理页：居中模态（≤600px 全屏）。
// 三块：免费额度（剩余量大数字 + 已用细条 + 98% 停用刻度）、近 30 天用量柱状图、计费策略与校准。
// 数据来自 GET /api/speech/usage；策略写回 POST /api/speech/settings（billing / monthlyCapYuan）。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { SpeechBillingPolicy, SpeechUsageDay, SpeechUsageItem, SpeechUsageKind, SpeechUsageView } from '@cosyee/shared';
import { api } from '../../core/api';
import { Icon } from '../icons/Icon';
import { useDismiss } from '../sidebar/useDismiss';
import { useFocusTrap } from '../sidebar/useFocusTrap';
import { inertLeaving, useAlwaysPresence } from '../twofa/motion';
import './SpeechUsagePanel.css';

export interface SpeechUsagePanelProps {
  open: boolean;
  onClose: () => void;
  /** 每次拿到新数据时回调，顶栏用它决定图标上的停用小红点 */
  onView?: (view: SpeechUsageView) => void;
}

const KINDS: SpeechUsageKind[] = ['tts3', 'tts2', 'asr'];
const KIND_NAME: Record<SpeechUsageKind, string> = { tts3: '朗读 3.0', tts2: '朗读 2.0', asr: '语音识别' };
const KIND_ROLE: Record<SpeechUsageKind, string> = { tts3: '首选 · 小何', tts2: '备用 · 爽快思思', asr: '通话与听写' };
const UNIT_LABEL: Record<SpeechUsageKind, string> = { tts3: '字符剩余', tts2: '字剩余', asr: '小时剩余' };
const PRICE_TEXT: Record<SpeechUsageKind, string> = { tts3: '1.5 元/万字符', tts2: '3 元/万字', asr: '1 元/小时' };
const STOP_TEXT: Record<NonNullable<SpeechUsageItem['stopReason']>, string> = {
  'free-quota': '免费额度已用完',
  expired: '免费期已过',
  'monthly-cap': '已到本月上限',
};

type Load = { status: 'loading' } | { status: 'ok'; data: SpeechUsageView } | { status: 'error'; message: string };
type ChartMode = 'tts' | 'asr';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 大数字：字符用「万」，识别用小时 */
export function formatRemaining(kind: SpeechUsageKind, n: number): { value: string; unit: string } {
  if (kind === 'asr') {
    // 向下取整：剩 19.97 小时显示 19.9，不把余量说多
    const h = Math.max(0, n) / 3600;
    const v = h >= 10 ? (Math.floor(h * 10) / 10).toFixed(1) : (Math.floor(h * 100) / 100).toFixed(2);
    return { value: v, unit: UNIT_LABEL.asr };
  }
  const v = Math.max(0, n);
  if (v >= 10_000) return { value: `${(Math.floor(v / 100) / 100).toFixed(2).replace(/\.?0+$/, '')}万`, unit: UNIT_LABEL[kind] };
  return { value: Math.round(v).toLocaleString('zh-CN'), unit: UNIT_LABEL[kind] };
}

function formatAmount(kind: SpeechUsageKind, n: number): string {
  if (kind === 'asr') {
    const min = n / 60;
    return min >= 60 ? `${(min / 60).toFixed(1)} 小时` : `${min < 10 ? min.toFixed(1) : Math.round(min)} 分钟`;
  }
  return `${Math.round(n).toLocaleString('zh-CN')} ${kind === 'tts3' ? '字符' : '字'}`;
}

const yuan = (n: number) => `¥${n.toFixed(2)}`;

function daysLeft(expire: string, now: number): number {
  const t = Date.parse(`${expire}T00:00:00`);
  return Number.isFinite(t) ? Math.max(0, Math.ceil((t - now) / 86_400_000)) : 0;
}

function QuotaCard({ item, tick }: { item: SpeechUsageItem; tick: number }) {
  const ratio = item.freeQuota > 0 ? Math.min(1, item.used / item.freeQuota) : 0;
  const tone = item.stopped ? 'is-stopped' : ratio >= 0.8 ? 'is-warn' : '';
  const big = formatRemaining(item.kind, item.remaining);
  return (
    <div className={`cz-su-card ${tone}`}>
      <div className="cz-su-card__top">
        <span className="cz-su-card__name">{KIND_NAME[item.kind]}</span>
        {item.stopped ? (
          <span className="cz-su-chip is-stopped">已停用</span>
        ) : (
          <span className="cz-su-card__role">{KIND_ROLE[item.kind]}</span>
        )}
      </div>
      <div className="cz-su-card__num">
        <span className="cz-su-card__value">{big.value}</span>
        <span className="cz-su-card__unit">{big.unit}</span>
      </div>
      <div
        className="cz-su-meter"
        role="meter"
        aria-label={`${KIND_NAME[item.kind]}免费额度已用`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(ratio * 100)}
      >
        <i style={{ width: `${ratio * 100}%` }} />
        <b style={{ left: `${tick * 100}%` }} title={`用到 ${Math.round(tick * 100)}% 自动停用`} />
      </div>
      <div className="cz-su-card__foot">
        {item.stopped && item.stopReason ? (
          <span className="is-bad">{STOP_TEXT[item.stopReason]} · 改用{item.kind === 'tts3' ? ' 2.0' : '本机'}</span>
        ) : (
          <>
            <span>已用 {Math.round(ratio * 1000) / 10}%</span>
            <span>今日 {formatAmount(item.kind, item.today)}</span>
          </>
        )}
      </div>
    </div>
  );
}

function UsageChart({ days, mode }: { days: SpeechUsageDay[]; mode: ChartMode }) {
  const rows = days.slice(-30);
  const val = (d: SpeechUsageDay) => (mode === 'tts' ? d.tts3 + d.tts2 : d.asr);
  const max = Math.max(1, ...rows.map(val));
  const total = rows.reduce((s, d) => s + val(d), 0);
  if (total === 0) {
    return <div className="cz-su-chart__empty">近 30 天还没有{mode === 'tts' ? '朗读' : '识别'}用量</div>;
  }
  return (
    <div className="cz-su-chart" role="img" aria-label={`近 30 天${mode === 'tts' ? '朗读' : '识别'}用量柱状图`}>
      {rows.map((d) => {
        const tip =
          mode === 'tts'
            ? `${d.date}\n3.0 ${formatAmount('tts3', d.tts3)}\n2.0 ${formatAmount('tts2', d.tts2)}`
            : `${d.date}\n识别 ${formatAmount('asr', d.asr)}`;
        const h = (v: number) => `${(v / max) * 100}%`;
        return (
          <div key={d.date} className="cz-su-chart__col" title={tip}>
            {mode === 'tts' ? (
              <>
                <i className="is-tts2" style={{ height: h(d.tts2) }} />
                <i className="is-tts3" style={{ height: h(d.tts3) }} />
              </>
            ) : (
              <i className="is-asr" style={{ height: h(d.asr) }} />
            )}
          </div>
        );
      })}
    </div>
  );
}

export default function SpeechUsagePanel({ open, onClose, onView }: SpeechUsagePanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const { mounted, leaving } = useAlwaysPresence(open, panelRef, 140);
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [chart, setChart] = useState<ChartMode>('tts');
  const [capDraft, setCapDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [calOpen, setCalOpen] = useState(false);
  const [calKind, setCalKind] = useState<SpeechUsageKind>('tts3');
  const [calValue, setCalValue] = useState('');
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null);
  const onViewRef = useRef(onView);
  onViewRef.current = onView;

  const apply = useCallback((data: SpeechUsageView) => {
    setLoad({ status: 'ok', data });
    setCapDraft(String(data.monthlyCapYuan));
    onViewRef.current?.(data);
  }, []);

  const refresh = useCallback(() => {
    api.speechUsage().then(apply, (e) => setLoad({ status: 'error', message: errText(e) }));
  }, [apply]);

  useEffect(() => {
    if (!open) return;
    setNote(null);
    refresh();
  }, [open, refresh]);

  useFocusTrap(panelRef, open && !leaving);
  useDismiss(open && !leaving, panelRef, onClose);

  const data = load.status === 'ok' ? load.data : null;
  const now = Date.now();

  const savePolicy = async (billing: SpeechBillingPolicy, cap?: number) => {
    setSaving(true);
    setNote(null);
    try {
      await api.setSpeechSettings(cap === undefined ? { billing } : { billing, monthlyCapYuan: cap });
      apply(await api.speechUsage());
    } catch (e) {
      setNote({ text: `保存失败：${errText(e)}`, bad: true });
    } finally {
      setSaving(false);
    }
  };

  const commitCap = () => {
    if (!data) return;
    const n = Number(capDraft);
    if (!Number.isFinite(n) || n < 0) {
      setCapDraft(String(data.monthlyCapYuan));
      return;
    }
    const cap = Math.round(n * 100) / 100;
    if (cap !== data.monthlyCapYuan) void savePolicy(data.billing, cap);
  };

  const submitCalibrate = async () => {
    const raw = Number(calValue);
    if (!Number.isFinite(raw) || raw < 0) {
      setNote({ text: '请填控制台显示的剩余数字', bad: true });
      return;
    }
    const remaining = calKind === 'asr' ? raw * 3600 : raw;
    setSaving(true);
    try {
      apply(await api.calibrateSpeechUsage(calKind, remaining));
      setCalOpen(false);
      setCalValue('');
      setNote({ text: `已按控制台校准${KIND_NAME[calKind]}` });
    } catch (e) {
      setNote({ text: `校准失败：${errText(e)}`, bad: true });
    } finally {
      setSaving(false);
    }
  };

  const subtitle = useMemo(() => {
    if (!data) return load.status === 'error' ? '读取失败' : '读取中…';
    if (data.quotaExpired) return `免费期已于 ${data.quotaExpireDate} 结束`;
    return `免费期至 ${data.quotaExpireDate} · 还剩 ${daysLeft(data.quotaExpireDate, now)} 天`;
  }, [data, load.status, now]);

  if (!mounted) return null;

  return createPortal(
    <div className={`cz-su-scrim${leaving ? ' is-leaving' : ''}`}>
      <div
        ref={panelRef}
        className={`cz-su${leaving ? ' is-leaving' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label="语音用量"
        {...inertLeaving(leaving)}
      >
        <div className="cz-su-head">
          <span className="cz-su-head__ic"><Icon name="waveform" size={18} /></span>
          <div className="cz-su-head__info">
            <div className="cz-su-head__title">语音用量</div>
            <div className="cz-su-head__sub">{subtitle}</div>
          </div>
          <button type="button" className="cz-su-icon-btn" onClick={refresh} title="刷新" aria-label="刷新">
            <Icon name="refresh" size={15} />
          </button>
          <button type="button" className="cz-su-icon-btn" onClick={onClose} title="关闭" aria-label="关闭语音用量">
            <Icon name="close" size={16} />
          </button>
        </div>

        <div className="cz-su-body">
          {load.status === 'error' && (
            <div className="cz-su-empty">
              读不到用量：{load.message}
              <button type="button" className="cz-su-btn" onClick={refresh}>重试</button>
            </div>
          )}
          {load.status === 'loading' && <div className="cz-su-empty">读取中…</div>}

          {data && (
            <>
              {data.anyStopped && (
                <div className="cz-su-banner" role="status">
                  <Icon name="alert" size={14} />
                  <span>
                    {data.ttsStopped && data.asrStopped
                      ? '朗读和识别的云端额度都已停用，现在用本机模型。'
                      : data.ttsStopped
                        ? '朗读的云端额度已停用，现在用本机模型朗读。'
                        : data.items.tts3.stopped
                          ? '朗读 3.0 已停用，自动改用 2.0。'
                          : '识别的云端额度已停用，现在用本机模型识别。'}
                  </span>
                </div>
              )}

              <section className="cz-su-cards" aria-label="免费额度">
                {KINDS.map((k) => (
                  <QuotaCard key={k} item={data.items[k]} tick={data.stopThreshold} />
                ))}
              </section>

              <section className="cz-su-sec">
                <div className="cz-su-sec__head">
                  <span className="cz-su-sec__title">近 30 天</span>
                  <div className="cz-su-seg" role="tablist" aria-label="图表类型">
                    {(['tts', 'asr'] as const).map((m) => (
                      <button
                        key={m}
                        type="button"
                        role="tab"
                        aria-selected={chart === m}
                        className={chart === m ? 'is-on' : ''}
                        onClick={() => setChart(m)}
                      >
                        {m === 'tts' ? '朗读' : '识别'}
                      </button>
                    ))}
                  </div>
                  <span className="cz-su-grow" />
                  <span className="cz-su-month">
                    本月估算 <b>{yuan(data.monthEstimatedYuan)}</b>
                  </span>
                </div>
                <UsageChart days={data.days} mode={chart} />
                {chart === 'tts' && data.days.some((d) => d.tts3 + d.tts2 > 0) && (
                  <div className="cz-su-legend">
                    <span><i className="is-tts3" />3.0</span>
                    <span><i className="is-tts2" />2.0</span>
                  </div>
                )}
              </section>

              <section className="cz-su-sec">
                <div className="cz-su-sec__head">
                  <span className="cz-su-sec__title">计费策略</span>
                </div>
                <div className="cz-su-seg is-wide" role="radiogroup" aria-label="计费策略">
                  {(['free-only', 'allow-paid'] as const).map((b) => (
                    <button
                      key={b}
                      type="button"
                      role="radio"
                      aria-checked={data.billing === b}
                      className={data.billing === b ? 'is-on' : ''}
                      disabled={saving}
                      onClick={() => data.billing !== b && void savePolicy(b)}
                    >
                      {b === 'free-only' ? '免费用完即停' : '允许付费'}
                    </button>
                  ))}
                </div>
                {data.billing === 'free-only' ? (
                  <p className="cz-su-hint">
                    免费额度用到 {Math.round(data.stopThreshold * 100)}% 自动停用：朗读 3.0 停了改用 2.0，都停了改用本机模型，不会产生费用。
                  </p>
                ) : (
                  <>
                    <label className="cz-su-cap">
                      <span>每月上限</span>
                      <span className="cz-su-cap__field">
                        ¥
                        <input
                          type="number"
                          min={0}
                          step={1}
                          inputMode="decimal"
                          value={capDraft}
                          disabled={saving}
                          onChange={(e) => setCapDraft(e.target.value)}
                          onBlur={commitCap}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                          }}
                          aria-label="每月费用上限（元）"
                        />
                      </span>
                      <span className="cz-su-hint">{data.monthlyCapYuan > 0 ? '本月估算费用到上限后全部停用' : '0 表示不设上限'}</span>
                    </label>
                    <p className="cz-su-hint">单价：{KINDS.map((k) => `${KIND_NAME[k]} ${PRICE_TEXT[k]}`).join(' · ')}</p>
                  </>
                )}
              </section>

              <section className="cz-su-sec">
                {!calOpen ? (
                  <div className="cz-su-sec__head">
                    <span className="cz-su-hint">数字和火山引擎控制台对不上？</span>
                    <span className="cz-su-grow" />
                    <button type="button" className="cz-su-btn" onClick={() => setCalOpen(true)}>校准</button>
                  </div>
                ) : (
                  <form
                    className="cz-su-cal"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void submitCalibrate();
                    }}
                  >
                    <select value={calKind} onChange={(e) => setCalKind(e.target.value as SpeechUsageKind)} aria-label="校准项目">
                      {KINDS.map((k) => <option key={k} value={k}>{KIND_NAME[k]}</option>)}
                    </select>
                    <input
                      autoFocus
                      type="number"
                      min={0}
                      step="any"
                      inputMode="decimal"
                      value={calValue}
                      placeholder={calKind === 'asr' ? '控制台剩余小时' : calKind === 'tts3' ? '控制台剩余字符' : '控制台剩余字数'}
                      onChange={(e) => setCalValue(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          e.stopPropagation();
                          setCalOpen(false);
                        }
                      }}
                      aria-label="控制台显示的剩余量"
                    />
                    <button type="button" className="cz-su-btn is-ghost" onClick={() => setCalOpen(false)}>取消</button>
                    <button type="submit" className="cz-su-btn is-primary" disabled={saving || calValue === ''}>保存</button>
                  </form>
                )}
                {note && <p className={`cz-su-hint${note.bad ? ' is-bad' : ''}`} role="status">{note.text}</p>}
              </section>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
