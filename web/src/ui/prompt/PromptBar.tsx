// 输入框上方的意图确认操作条。
// 「倒计时时长 ▾」就地改秒数：全局记住，当前卡按新秒数从头计时。
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { PendingPrompt, PromptReply } from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '../kit';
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

export function PromptBar(props: PromptBarProps) {
  // 兼容旧数据和预览调用方，计划不能挂载计时器或操作控件。
  if (props.prompt.kind !== 'intent') return null;
  return <IntentBar {...props} prompt={props.prompt} />;
}

function IntentBar({
  prompt,
  more = 0,
  onReply,
  onPauseToggle,
  onLocate,
  onRetime,
}: PromptBarProps & { prompt: Extract<InlinePrompt, { kind: 'intent' }> }) {
  const total = prompt.seconds;
  const timed = total > 0;
  const paused = !!prompt.paused;

  const frozen = paused || !!prompt.held;
  const left = useBarRemaining(total, prompt.deadline, frozen, prompt.remainingMs);
  const pct = timed ? Math.max(0, Math.min(100, (left / total) * 100)) : 0;
  const verb = '自动确认';
  const timeText = !timed
      ? `不会${verb}`
      : frozen
        ? `已暂停 · 剩 ${fmtClock(left)}`
        : `${fmt(left)}后${verb}`;

  return (
    <div className="cz-prompt-bar-wrap">
      <div
        className={`cz-prompt-bar${frozen && timed ? ' is-paused' : ''}`}
        role="region"
        aria-label="意图确认操作"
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
          <span className="cz-prompt-bar__kind">意图确认</span>
          <span className="cz-prompt-bar__time" role="timer" aria-live="off">
            {timeText}
          </span>
          {more > 0 && <span className="cz-prompt-bar__more">· 还有 {more} 个</span>}
        </button>
        <span className="cz-prompt-bar__acts">
          {onRetime && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className="cz-prompt-bar__span"
                  title="意图确认倒计时时长，改后所有会话都按这个时长"
                  aria-label={`意图确认倒计时时长：${fmtSpan(total)}`}
                >
                  <Icon name="hourglass" size={14} />
                  {fmtSpan(total)}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="cz-prompt-bar__span-menu">
                <div className="cz-prompt-bar__span-head">意图确认倒计时 · 全局</div>
                {(RETIME_PRESETS.includes(total) ? RETIME_PRESETS : [...RETIME_PRESETS, total].sort((a, b) => a - b)).map((s) => (
                  <DropdownMenuCheckboxItem
                    key={s}
                    checked={s === total}
                    onSelect={() => { if (s !== total) onRetime(prompt, s); }}
                  >
                    {s === 0 ? '不自动确认' : fmtSpan(s)}
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {timed && onPauseToggle && (
            <Button
              variant="ghost"
              size="sm"
              aria-pressed={paused}
              onClick={() => onPauseToggle(prompt.id, !paused)}
              title={paused ? '从剩余时间继续倒计时' : '暂停倒计时，不会自动执行'}
            >
              {paused ? '继续' : '暂停'}
            </Button>
          )}
          <Button variant="primary" size="sm" onClick={() => onReply(prompt.id, { kind: 'intentConfirm' })}>
            对，继续
          </Button>
        </span>
      </div>
    </div>
  );
}

/** compact 随打字暂停；意图确认随引用和划词回复暂停。 */
export function wantPromptAutoHold(
  kind: PendingPrompt['kind'] | undefined,
  composerEmpty: boolean,
  hasQuotes = false,
  selectionReplyOpen = false,
): boolean {
  if (kind === 'compact') return !composerEmpty;
  if (kind === 'intent') return hasQuotes || selectionReplyOpen;
  return false;
}
