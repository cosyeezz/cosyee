// 输入框上方的意图确认 / 计划审批操作条：顶沿细进度线 + 倒计时（点击定位到流内块）+ 暂停/继续 + 主操作；
// 计划审批另有「选择账号 ▾」「新会话执行」（窄屏下「选择账号」收进「更多」下拉菜单）；
// 「倒计时时长 ▾」就地改秒数：全局记住，当前卡按新秒数从头计时。
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { PendingPrompt, PromptReply } from '@cosyee/shared';
import { SwitchAccountDialog } from '../header/SwitchAccountDialog';
import { Icon } from '../icons/Icon';
import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../kit';
import type { PlanAccountMenu } from './PromptPanel';
import './PromptBar.css';

export type InlinePrompt = Extract<PendingPrompt, { kind: 'intent' | 'plan' }>;

export interface PromptBarProps {
  prompt: InlinePrompt;
  /** 队首之外还有多少个待处理请求 */
  more?: number;
  /** 回应当前请求 */
  onReply: (id: string, reply: PromptReply) => void;
  /** 手动暂停 / 继续倒计时 */
  onPauseToggle?: (id: string, paused: boolean) => void;
  /** 点击左侧标签，定位到会话流里对应的块 */
  onLocate?: (prompt: InlinePrompt) => void;
  /** 计划「新会话执行」 */
  onHandoff?: (id: string, account?: string) => Promise<void>;
  /** 计划「选择账号」菜单数据 */
  accountMenu?: PlanAccountMenu;
  /** 计划「所选账号 → 当前窗口批准」 */
  onSwitchApprove?: (id: string, account: string) => Promise<void>;
  /** 卡片自身要求暂停倒计时（选账号 / 换账号执行中） */
  onCardHold?: (hold: boolean) => void;
  /** 改倒计时时长（秒，0 = 不自动）：全局记住，当前卡从头计时 */
  onRetime?: (prompt: InlinePrompt, seconds: number) => void;
}

/** 倒计时时长预设（秒）；0 = 不自动 */
const RETIME_PRESETS = [0, 30, 60, 120, 180, 300, 600];
const fmtSpan = (s: number) => (s === 0 ? '不自动' : s % 60 === 0 ? `${s / 60} 分钟` : `${s} 秒`);

const fmt = (s: number) => (s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : `${s} 秒`);
const fmtClock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

/** 跟踪倒计时剩余秒数；暂停时定格在服务端给的 remainingMs 或上次读数 */
function useBarRemaining(seconds: number, deadline: number | null | undefined, frozen: boolean, remainingMs: number | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  const lastLeft = useRef<number>(seconds);

  useEffect(() => {
    if (frozen || !deadline) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [deadline, frozen]);

  if (seconds <= 0) return 0;
  if (frozen || !deadline) {
    if (typeof remainingMs === 'number' && Number.isFinite(remainingMs)) {
      const s = Math.max(0, Math.ceil(remainingMs / 1000));
      lastLeft.current = s;
      return s;
    }
    return lastLeft.current;
  }
  const s = Math.max(0, Math.ceil((deadline - now) / 1000));
  lastLeft.current = s;
  return s;
}

export function PromptBar({
  prompt,
  more = 0,
  onReply,
  onPauseToggle,
  onLocate,
  onHandoff,
  accountMenu,
  onSwitchApprove,
  onCardHold,
  onRetime,
}: PromptBarProps) {
  const isIntent = prompt.kind === 'intent';
  const stale = prompt.kind === 'plan' && !!prompt.stale;
  const total = stale ? 0 : (prompt.seconds ?? 0);
  const timed = total > 0;
  const paused = !!prompt.paused;

  // 计划专属状态：选账号、新会话执行 / 换账号批准中、错误信息
  const [handing, setHanding] = useState<'handoff' | 'switch' | null>(null);
  const [error, setError] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const [pickOpen, setPickOpen] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  // 换到另一个 prompt 时重置计划操作状态
  useEffect(() => {
    setHanding(null);
    setError('');
    setPicked(null);
    setPickOpen(false);
  }, [prompt.id]);

  const busy = handing !== null;
  const cardHold = !isIntent && (busy || pickOpen);
  useEffect(() => {
    if (!timed) return;
    onCardHold?.(cardHold);
  }, [cardHold, timed, onCardHold]);
  useEffect(() => () => onCardHold?.(false), [onCardHold]);

  const frozen = paused || !!prompt.held || cardHold;
  const left = useBarRemaining(total, prompt.deadline, frozen, prompt.remainingMs);
  const pct = timed ? Math.max(0, Math.min(100, (left / total) * 100)) : 0;
  const verb = isIntent ? '自动确认' : '自动批准';

  const run = (kind: 'handoff' | 'switch', fail: string, task: () => Promise<void>) => {
    if (handing) return;
    setHanding(kind);
    setError('');
    task().then(
      () => { if (alive.current) setHanding(null); },
      (e: unknown) => {
        if (!alive.current) return;
        setHanding(null);
        setError(`${fail}：${e instanceof Error ? e.message : String(e)}`);
      },
    );
  };

  const handoff = () => {
    if (!onHandoff) return;
    run('handoff', '新会话执行失败', () => (picked ? onHandoff(prompt.id, picked) : onHandoff(prompt.id)));
  };

  const confirm = () => {
    if (isIntent) {
      onReply(prompt.id, { kind: 'intentConfirm' });
    } else if (picked && onSwitchApprove) {
      run('switch', '换账号执行失败', () => onSwitchApprove(prompt.id, picked));
    } else {
      onReply(prompt.id, { kind: 'approve' });
    }
  };

  const canPick = !isIntent && !!accountMenu && accountMenu.targets.length > 0 && !!onHandoff && !!onSwitchApprove;
  const pickedLabel = picked ? accountMenu?.targets.find((t) => t.id === picked)?.label ?? null : null;
  const openPick = () => {
    if (handing) return;
    accountMenu?.onOpen();
    setPickOpen(true);
  };

  const timeText = stale
    ? '重启前未确认，不会自动批准'
    : !timed
      ? `不会${verb}`
      : frozen
        ? `已暂停 · 剩 ${fmtClock(left)}`
        : `${fmt(left)}后${verb}`;

  return (
    <div className="cz-prompt-bar-wrap">
      <div
        className={`cz-prompt-bar${frozen && timed ? ' is-paused' : ''}`}
        role="region"
        aria-label={isIntent ? '意图确认操作' : '计划审批操作'}
      >
        {timed && (
          <span className="cz-prompt-bar__track" aria-hidden="true">
            <i style={{ '--pct': `${pct}%` } as CSSProperties} />
          </span>
        )}
        <button
          type="button"
          className="cz-prompt-bar__label"
          onClick={onLocate ? () => onLocate(prompt) : undefined}
          disabled={!onLocate}
          title={onLocate ? '定位到会话里的内容' : undefined}
        >
          <span className="cz-prompt-bar__kind">{isIntent ? '意图确认' : '计划审批'}</span>
          <span className="cz-prompt-bar__time" role="timer" aria-live="off">
            {timeText}
          </span>
          {more > 0 && <span className="cz-prompt-bar__more">· 还有 {more} 个</span>}
        </button>
        <span className="cz-prompt-bar__acts">
          {!stale && onRetime && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className="cz-prompt-bar__span"
                  disabled={busy}
                  title={`${isIntent ? '意图确认' : '计划批准'}倒计时时长，改后所有会话都按这个时长`}
                  aria-label={`${isIntent ? '意图确认' : '计划批准'}倒计时时长：${fmtSpan(total)}`}
                >
                  <Icon name="hourglass" size={14} />
                  {fmtSpan(total)}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="cz-prompt-bar__span-menu">
                <div className="cz-prompt-bar__span-head">{isIntent ? '意图确认' : '计划批准'}倒计时 · 全局</div>
                {(RETIME_PRESETS.includes(total) ? RETIME_PRESETS : [...RETIME_PRESETS, total].sort((a, b) => a - b)).map((s) => (
                  <DropdownMenuCheckboxItem
                    key={s}
                    checked={s === total}
                    onSelect={() => { if (s !== total) onRetime(prompt, s); }}
                  >
                    {s === 0 ? `不自动${isIntent ? '确认' : '批准'}` : fmtSpan(s)}
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {timed && onPauseToggle && (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              aria-pressed={paused}
              onClick={() => onPauseToggle(prompt.id, !paused)}
              title={paused ? '从剩余时间继续倒计时' : '暂停倒计时，不会自动执行'}
            >
              {paused ? '继续' : '暂停'}
            </Button>
          )}
          {canPick && (
            <>
              <Button
                size="sm"
                className="cz-prompt-bar__acct"
                disabled={busy}
                aria-haspopup="dialog"
                title={pickedLabel ? `执行账号：${pickedLabel}，点按更换` : '选择计划执行的账号；不选则用当前账号'}
                onClick={openPick}
              >
                {pickedLabel ? `账号：${pickedLabel} ▾` : '选择账号 ▾'}
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="sm" variant="ghost" className="cz-prompt-bar__more-btn" disabled={busy} aria-label="更多计划操作">
                    更多
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={openPick}>
                    {pickedLabel ? `账号：${pickedLabel}（更换）` : '选择账号'}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          )}
          {!isIntent && onHandoff && (
            <Button
              size="sm"
              disabled={busy}
              loading={handing === 'handoff'}
              title={picked ? '用所选账号在新会话里按计划执行，当前会话保留' : '在新会话里按计划执行，当前会话保留'}
              onClick={handoff}
            >
              新会话执行
            </Button>
          )}
          <Button
            variant="primary"
            size="sm"
            disabled={busy}
            loading={handing === 'switch'}
            title={!isIntent && picked ? '切到所选账号并固定，再批准执行' : undefined}
            onClick={confirm}
          >
            {isIntent ? '对，继续' : '批准并执行'}
          </Button>
        </span>
        {error && <div className="cz-prompt-bar__error" role="alert">{error}</div>}
      </div>
      {pickOpen && accountMenu && (
        <SwitchAccountDialog
          pickOnly
          from={accountMenu.from}
          targets={accountMenu.targets}
          initial={picked}
          running={false}
          onRefreshQuota={accountMenu.onRefresh}
          onConfirm={(r) => setPicked(r.account)}
          onClose={() => setPickOpen(false)}
        />
      )}
    </div>
  );
}

/** 倒计时是否应由前端自动发 hold（不含手动暂停）：compact 随打字暂停；intent / plan 不随打字暂停，卡内操作、引用和划词回复会暂停。 */
export function wantPromptAutoHold(
  kind: PendingPrompt['kind'] | undefined,
  composerEmpty: boolean,
  cardHold: boolean,
  hasQuotes = false,
  selectionReplyOpen = false,
): boolean {
  if (kind === 'compact') return !composerEmpty;
  if (kind === 'intent' || kind === 'plan') return cardHold || hasQuotes || selectionReplyOpen;
  return false;
}
