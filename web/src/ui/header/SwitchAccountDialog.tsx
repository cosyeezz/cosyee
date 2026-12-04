// 会话级切换执行账号的确认框：选目标账号（各窗口剩余额度）、看清风险（缓存失效要重新写入的估算花费、
// 执行中会等安全点）、切换模式下选「单次 / 固定」，再确认。目标账号任一窗口剩余不足 5% 时醒目提示但不禁止。
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { UsageInfo } from '@cosyee/shared';
import { useMorph } from '../motion/morph';
import { useFocusTrap } from '../sidebar/useFocusTrap';
import { claudeWindows, QuotaLines, type QuotaWindow } from '../sidebar/AccountQuota';
import { resetShort } from '../usage/format';
import { formatTokens } from '../context/formatTokens';
import { formatUsd } from '../context/cost';
import { Icon } from '../icons/Icon';
import { Button, SegmentedControl } from '../kit';
import './SwitchAccountDialog.css';

export type SwitchMode = 'once' | 'pin';

export interface SwitchAccountTarget {
  id: string;
  label: string;
  /** undefined = 还在读；null = 没有额度信息（API Key 账号等） */
  quota?: UsageInfo | null;
  disabled?: boolean;
  /** 不可选的原因（未登录等） */
  note?: string;
}

export interface SwitchAccountDialogProps {
  from: { id: string; label: string } | null;
  /** 可切换的目标（不含当前账号） */
  targets: SwitchAccountTarget[];
  initial?: string | null;
  /** 切换模式下才有「单次 / 固定」；并行模式一律固定 */
  modeChoice: boolean;
  /** 只选账号、不切换（计划卡「选择账号」）：标题与按钮换成「选择」，不显示风险信息与单次 / 固定，由调用方决定何时切换 */
  pickOnly?: boolean;
  initialMode?: SwitchMode;
  /** 会话正在执行：会在安全点暂停后再切 */
  running: boolean;
  contextTokens?: number | null;
  /** 换号后重新写缓存的估算花费（美元）；null = 算不出 */
  recacheUsd?: number | null;
  onConfirm: (target: string, mode: SwitchMode) => Promise<void> | void;
  onClose: () => void;
}

/** 额度剩余（%）：取用量最高的那个窗口；没有数据返回 null */
export function remainPct(info: UsageInfo | null | undefined): number | null {
  if (!info || info.limits.length === 0) return null;
  const used = Math.max(...info.limits.map((l) => l.percent));
  return Math.max(0, Math.min(100, Math.round(100 - used)));
}

const LOW_PCT = 5;

/** 低额度提示：用完了说「已用尽」并带重置时间，没用完才说「可能很快用尽」 */
export function lowText(label: string, win: QuotaWindow | null, remain: number, now = Date.now()): string {
  const which = win ? `${label} 的「${win.label}」额度` : `${label} 的额度`;
  if (remain > 0) return `${which}只剩 ${remain}%，切过去可能很快用尽。`;
  const reset = win ? resetShort(win.resetsAt, now) : '';
  return `${which}已用尽，切过去请求会被限制${reset ? `，${reset}` : '，要等额度重置'}。`;
}

const MODE_ITEMS = [
  { value: 'once' as const, label: '单次' },
  { value: 'pin' as const, label: '固定' },
];

const MODE_HINT: Record<SwitchMode, string> = {
  once: '下次全局切换账号时，这个会话回到跟随全局。',
  pin: '一直用这个账号，全局切换不影响它；可在菜单里改回跟随全局。',
};

export function SwitchAccountDialog({
  from,
  targets,
  initial,
  modeChoice,
  initialMode = 'once',
  pickOnly = false,
  running,
  contextTokens,
  recacheUsd,
  onConfirm,
  onClose,
}: SwitchAccountDialogProps) {
  const scrimRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const { requestClose } = useMorph(panelRef, { scrimRef, restoreFocus: true });
  useFocusTrap(panelRef);
  const close = () => requestClose(onClose);

  const firstPick = targets.find((t) => t.id === initial && !t.disabled) ?? targets.find((t) => !t.disabled) ?? null;
  const [pick, setPick] = useState<string | null>(firstPick?.id ?? null);
  const [mode, setMode] = useState<SwitchMode>(modeChoice ? initialMode : 'pin');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const target = useMemo(() => targets.find((t) => t.id === pick) ?? null, [targets, pick]);
  const targetRemain = remainPct(target?.quota);
  const low = targetRemain !== null && targetRemain < LOW_PCT;
  const lowWindow = useMemo(() => {
    if (!target?.quota) return null;
    const ws = claudeWindows(target.quota);
    return ws.reduce<(typeof ws)[number] | null>((a, w) => (!a || w.percent > a.percent ? w : a), null);
  }, [target]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        close();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const confirm = async () => {
    if (!pick || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm(pick, modeChoice && !pickOnly ? mode : 'pin');
      requestClose(onClose);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return createPortal(
    <div ref={scrimRef} className="cz-acct-dlg__scrim cz-modal-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) close(); }}>
      <div ref={panelRef} className="cz-acct-dlg cz-swacct cz-modal" role="dialog" aria-modal="true" aria-labelledby="cz-swacct-title">
        <div className="cz-swacct__head">
          <div id="cz-swacct-title" className="cz-acct-dlg__title">{pickOnly ? '选择执行账号' : '切换执行账号'}</div>
          <div className="cz-swacct__route">
            <span className="cz-swacct__from" title="当前账号">{from?.label ?? '当前账号'}</span>
            <Icon name="arrow-right" size={14} className="cz-swacct__arrow" />
            <span className={`cz-swacct__to${target ? '' : ' is-empty'}`}>{target?.label ?? '选择账号'}</span>
          </div>
        </div>

        {targets.length === 0 ? (
          <p className="cz-acct-dlg__text cz-acct-dlg__text--muted">没有其它可用的账号。</p>
        ) : (
          <div className="cz-swacct__list" role="radiogroup" aria-label="目标账号">
            {targets.map((t) => {
              const r = remainPct(t.quota);
              const sel = t.id === pick;
              const tone = r === null ? '' : r < LOW_PCT ? ' is-danger' : r < 20 ? ' is-warn' : '';
              return (
                <button
                  key={t.id}
                  type="button"
                  role="radio"
                  aria-checked={sel}
                  disabled={t.disabled || busy}
                  className={`cz-swacct__opt${sel ? ' is-selected' : ''}${tone}`}
                  onClick={() => setPick(t.id)}
                >
                  <span className="cz-swacct__radio" aria-hidden="true" />
                  <span className="cz-swacct__name">{t.label}</span>
                  {t.disabled ? (
                    <span className="cz-swacct__note">{t.note ?? '不可用'}</span>
                  ) : t.quota === undefined ? (
                    <span className="cz-swacct__skel" aria-label="正在读取额度" />
                  ) : r === null ? (
                    <span className="cz-swacct__note">无额度信息</span>
                  ) : (
                    <span className="cz-swacct__remain">
                      <span className="cz-swacct__bar" aria-hidden="true"><i style={{ width: `${r}%` }} /></span>
                      <span className="cz-swacct__pct">余 {r}%</span>
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {target?.quota && <QuotaLines windows={claudeWindows(target.quota)} />}

        {low && (
          <div className="cz-swacct__warn" role="alert">
            <Icon name="alert" size={15} />
            <span>
              {lowText(target!.label, lowWindow, targetRemain!)}
            </span>
          </div>
        )}

        {!pickOnly && (
          <dl className="cz-swacct__facts">
            <div className="cz-swacct__fact">
              <dt>当前上下文</dt>
              <dd>{contextTokens ? `${formatTokens(contextTokens)} tokens` : '—'}</dd>
            </div>
            <div className="cz-swacct__fact">
              <dt>重新写缓存</dt>
              <dd>{recacheUsd == null ? '—' : `约 ${formatUsd(recacheUsd)}`}</dd>
            </div>
            <p className="cz-swacct__fact-hint">换账号后原来的缓存不能用，下一次请求要把整段上下文重新写入缓存。</p>
          </dl>
        )}

        {running && !pickOnly && (
          <p className="cz-swacct__running">
            <span className="cz-swacct__pulse" aria-hidden="true" />
            正在执行：会在下一个安全点（工具调用结束或回复结束）暂停后切换，期间发的消息先暂存。
          </p>
        )}

        {modeChoice && !pickOnly && (
          <div className="cz-swacct__mode">
            <SegmentedControl size="sm" items={MODE_ITEMS} value={mode} onChange={setMode} aria-label="切换方式" disabled={busy} />
            <span className="cz-swacct__mode-hint">{MODE_HINT[mode]}</span>
          </div>
        )}

        {error && <p className="cz-acct-dlg__text cz-acct-dlg__text--error">{error}</p>}

        <div className="cz-acct-dlg__btns">
          <Button variant="ghost" onClick={close} disabled={busy}>取消</Button>
          <Button variant="primary" onClick={() => void confirm()} disabled={!pick} loading={busy}>
            {pickOnly ? '选择' : running ? '在安全点切换' : '切换'}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
