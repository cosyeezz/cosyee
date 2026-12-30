// 会话流里的意图确认块：挂在对应工具步骤（confirm_intent）处。
// 待处理时边框流光（.cz-beam），处理后停止流动并显示结果徽标；正文走会话正文字号与 --text，不限高。
import { useLayoutEffect, useRef, useState, type CSSProperties, type MutableRefObject, type Ref } from 'react';
import type { PendingPrompt, Step, ToolStep } from '@cosyee/shared';
import { Markdown } from '../flow/Markdown';
import { toolContentToText } from '../flow/format';
import { Icon } from '../icons/Icon';
import { Badge, type BadgeVariant } from '../kit';
import './PromptBlock.css';

export type PromptBlockKind = 'intent';

export type PromptBlockStatus =
  | 'pending'
  | 'confirmed'
  | 'timeout'
  | 'corrected'
  | 'cancelled'
  | 'incomplete';

export const PROMPT_BLOCK_STATUS_LABEL: Record<PromptBlockStatus, { text: string; variant: BadgeVariant }> = {
  pending: { text: '等你确认', variant: 'accent' },
  confirmed: { text: '已确认', variant: 'ok' },
  timeout: { text: '超时自动确认', variant: 'neutral' },
  corrected: { text: '已纠正', variant: 'warn' },
  cancelled: { text: '已取消', variant: 'neutral' },
  incomplete: { text: '未完成', variant: 'neutral' },
};

export interface PromptBlockProps {
  kind: PromptBlockKind;
  status: PromptBlockStatus;
  text: string;
  note?: string;
  folded?: boolean;
  onToggle?: () => void;
  toolUseId?: string;
  promptId?: string;
  blockRef?: Ref<HTMLElement>;
}

export function PromptBlock({
  kind,
  status,
  text,
  note,
  folded = false,
  onToggle,
  toolUseId,
  promptId,
  blockRef,
}: PromptBlockProps) {
  const pending = status === 'pending';
  const label = PROMPT_BLOCK_STATUS_LABEL[status];
  const ref = useRef<HTMLElement | null>(null);
  // 流光一圈的时长随周长走，长文本块上光点不至于飞奔（约 260px/s，最少 4.8s）
  const [period, setPeriod] = useState(4.8);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!pending || !el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      const per = 2 * (el.offsetWidth + el.offsetHeight);
      if (per > 0) setPeriod(Math.max(4.8, per / 260));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [pending]);
  const setRefs = (el: HTMLElement | null) => {
    ref.current = el;
    if (typeof blockRef === 'function') blockRef(el);
    else if (blockRef) (blockRef as MutableRefObject<HTMLElement | null>).current = el;
  };
  return (
    <section
      ref={setRefs}
      className={`cz-prompt-block${pending ? ' is-pending' : ''}${folded ? ' is-folded' : ''}`}
      style={{ '--beam-period': `${period.toFixed(1)}s` } as CSSProperties}
      aria-label="意图识别"
      data-prompt-block={kind}
      data-prompt-status={status}
      data-tool-use-id={toolUseId}
      data-prompt-id={promptId}
    >
      <span className={`cz-beam cz-prompt-block__beam${pending ? ' is-on' : ''}`} aria-hidden="true" />
      <button type="button" className="cz-prompt-block__head" onClick={onToggle} aria-expanded={!folded} disabled={!onToggle}>
        <span className="cz-prompt-block__title">意图识别</span>
        <Badge variant={label.variant} className="cz-prompt-block__badge">{label.text}</Badge>
        {onToggle && <Icon name={folded ? 'chevron-down' : 'chevron-up'} size={14} className="cz-prompt-block__chev" />}
      </button>
      {!folded && (
        <>
          {text ? <Markdown text={text} className="cz-prompt-block__md" /> : <div className="cz-flow__io-empty">（空）</div>}
          {note && (
            <div className="cz-prompt-block__note">
              <span className="cz-prompt-block__note-k">你的纠正</span>
              <span className="cz-prompt-block__note-v">{note}</span>
            </div>
          )}
        </>
      )}
    </section>
  );
}

// ───────────── 工具步骤 → 流内块映射 ─────────────

export function isPromptToolStep(step: Step): step is ToolStep {
  return (
    step.kind === 'tool' &&
    (step.name === 'mcp__cosyee__confirm_intent' || step.name === 'confirm_intent')
  );
}

export function parseIntentResult(text: string, isError: boolean): { status: 'confirmed' | 'timeout' | 'corrected' | 'cancelled'; note?: string } {
  const t = text.trim();
  if (/^confirmed[：:]/i.test(t)) return { status: 'confirmed' };
  if (/^timeout[：:]/i.test(t)) return { status: 'timeout' };
  if (/^corrected[：:]/i.test(t)) {
    const nl = t.indexOf('\n');
    const note = (nl >= 0 ? t.slice(nl + 1) : t.replace(/^corrected[：:]\s*/i, '')).trim();
    return { status: 'corrected', note: note || undefined };
  }
  if (/^cancelled[：:]/i.test(t)) return { status: 'cancelled' };
  return { status: isError ? 'cancelled' : 'confirmed' };
}

export interface ResolvedPromptStep {
  kind: PromptBlockKind;
  status: PromptBlockStatus;
  text: string;
  note?: string;
  pendingPrompt?: PendingPrompt;
}

export function resolvePromptStep(
  step: ToolStep,
  opts: {
    pendingPrompts?: ReadonlyMap<string, PendingPrompt>;
    turnActive: boolean;
  },
): ResolvedPromptStep {
  const kind = 'intent';
  const input = step.input && typeof step.input === 'object' ? (step.input as Record<string, unknown>) : {};
  const pending = opts.pendingPrompts?.get(step.id);
  if (pending?.kind === 'intent') {
    return { kind, status: 'pending', text: pending.understanding, pendingPrompt: pending };
  }
  const text = typeof input.understanding === 'string' ? input.understanding : '';
  if (step.result) {
    const parsed = parseIntentResult(toolContentToText(step.result.content), !!step.result.isError);
    return { kind, status: parsed.status, text, note: parsed.note };
  }
  return { kind, status: opts.turnActive ? 'pending' : 'incomplete', text };
}
