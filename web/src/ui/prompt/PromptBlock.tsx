// 会话流里的意图确认 / 计划审批块：挂在对应工具步骤（confirm_intent / ExitPlanMode）处。
// 待处理时边框流光（.cz-beam），处理后停止流动并显示结果徽标；正文走会话正文字号与 --text，不限高。
import { useLayoutEffect, useRef, useState, type CSSProperties, type MutableRefObject, type Ref } from 'react';
import type { PendingPrompt, PlanBrief, Step, ToolStep } from '@cosyee/shared';
import { Markdown } from '../flow/Markdown';
import { planOf, planVerdict, toolContentToText } from '../flow/format';
import { Icon } from '../icons/Icon';
import { Badge, type BadgeVariant } from '../kit';
import './PromptBlock.css';

export type PromptBlockKind = 'intent' | 'plan';

export type PromptBlockStatus =
  | 'pending'
  | 'history'
  | 'stale'
  | 'confirmed'
  | 'timeout'
  | 'corrected'
  | 'cancelled'
  | 'approved'
  | 'auto'
  | 'revised'
  | 'handoff'
  | 'incomplete';

export const PROMPT_BLOCK_STATUS_LABEL: Record<PromptBlockStatus, { text: string; variant: BadgeVariant }> = {
  pending: { text: '等你确认', variant: 'accent' },
  history: { text: '历史计划（只读）', variant: 'neutral' },
  stale: { text: '重启前未确认（只读）', variant: 'neutral' },
  confirmed: { text: '已确认', variant: 'ok' },
  timeout: { text: '超时自动确认', variant: 'neutral' },
  corrected: { text: '已纠正', variant: 'warn' },
  cancelled: { text: '已取消', variant: 'neutral' },
  approved: { text: '已批准', variant: 'ok' },
  auto: { text: '超时自动批准', variant: 'neutral' },
  revised: { text: '已打回修改', variant: 'warn' },
  handoff: { text: '已转新会话执行', variant: 'neutral' },
  incomplete: { text: '未完成', variant: 'neutral' },
};

export interface PromptBlockProps {
  kind: PromptBlockKind;
  status: PromptBlockStatus;
  text: string;
  note?: string;
  planFilePath?: string;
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
  planFilePath,
  folded = false,
  onToggle,
  toolUseId,
  promptId,
  blockRef,
}: PromptBlockProps) {
  const isIntent = kind === 'intent';
  const pending = isIntent && status === 'pending';
  const displayStatus = !isIntent && status === 'pending' ? 'history' : status;
  const label = PROMPT_BLOCK_STATUS_LABEL[displayStatus];
  const ref = useRef<HTMLElement | null>(null);
  // 流光一圈的时长随周长走，长计划块上光点不至于飞奔（约 260px/s，最少 4.8s）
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
      aria-label={isIntent ? '意图识别' : '执行计划'}
      data-prompt-block={kind}
      data-prompt-status={displayStatus}
      data-tool-use-id={toolUseId}
      data-prompt-id={isIntent ? promptId : undefined}
    >
      <span className={`cz-beam cz-prompt-block__beam${pending ? ' is-on' : ''}`} aria-hidden="true" />
      <button type="button" className="cz-prompt-block__head" onClick={onToggle} aria-expanded={!folded} disabled={!onToggle}>
        <span className="cz-prompt-block__title">{isIntent ? '意图识别' : '执行计划'}</span>
        <Badge variant={label.variant} className="cz-prompt-block__badge">{label.text}</Badge>
        {onToggle && <Icon name={folded ? 'chevron-down' : 'chevron-up'} size={14} className="cz-prompt-block__chev" />}
      </button>
      {!folded && (
        <>
          {text ? <Markdown text={text} className="cz-prompt-block__md" /> : <div className="cz-flow__io-empty">（空）</div>}
          {note && (
            <div className="cz-prompt-block__note">
              <span className="cz-prompt-block__note-k">{status === 'corrected' ? '你的纠正' : '修改意见'}</span>
              <span className="cz-prompt-block__note-v">{note}</span>
            </div>
          )}
          {!isIntent && planFilePath && (
            <div className="cz-prompt-block__path" title={planFilePath}>{planFilePath}</div>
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
    (step.name === 'ExitPlanMode' || step.name === 'mcp__cosyee__confirm_intent' || step.name === 'confirm_intent')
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
  planFilePath?: string;
  pendingPrompt?: PendingPrompt;
}

export function resolvePromptStep(
  step: ToolStep,
  opts: {
    pendingPrompts?: ReadonlyMap<string, PendingPrompt>;
    planHandoffs?: readonly { toolUseId: string; to: string }[];
    planBrief?: PlanBrief;
    turnActive: boolean;
  },
): ResolvedPromptStep {
  const kind: PromptBlockKind = step.name === 'ExitPlanMode' ? 'plan' : 'intent';
  const input = step.input && typeof step.input === 'object' ? (step.input as Record<string, unknown>) : {};
  const pending = opts.pendingPrompts?.get(step.id);
  const pendingMatch = pending && pending.kind === kind ? pending : undefined;

  const text =
    kind === 'intent'
      ? pendingMatch?.kind === 'intent'
        ? pendingMatch.understanding
        : typeof input.understanding === 'string'
          ? input.understanding
          : ''
      : pendingMatch?.kind === 'plan'
        ? pendingMatch.plan
        : planOf(step.input);

  const planFilePath =
    kind === 'plan'
      ? pendingMatch?.kind === 'plan'
        ? pendingMatch.planFilePath
        : typeof input.planFilePath === 'string'
          ? input.planFilePath
          : undefined
      : undefined;

  if (pendingMatch?.kind === 'intent') {
    return { kind, status: 'pending', text, pendingPrompt: pendingMatch };
  }

  if (kind === 'intent') {
    if (step.result) {
      const parsed = parseIntentResult(toolContentToText(step.result.content), !!step.result.isError);
      return { kind, status: parsed.status, text, note: parsed.note };
    }
    return { kind, status: opts.turnActive ? 'pending' : 'incomplete', text };
  }

  // kind === 'plan'
  const handoff = opts.planHandoffs?.find((h) => h.toolUseId === step.id);
  if (handoff) {
    return { kind, status: 'handoff', text, planFilePath };
  }
  if (step.result) {
    const output = toolContentToText(step.result.content);
    const verdict = planVerdict(output, !!step.result.isError);
    if (verdict?.approved) {
      const isAuto =
        opts.planBrief?.status === 'approved' &&
        opts.planBrief.auto === true &&
        opts.planBrief.toolUseId === step.id;
      return { kind, status: isAuto ? 'auto' : 'approved', text, planFilePath };
    }
    if (verdict && !verdict.approved) {
      return { kind, status: 'revised', text, note: verdict.feedback, planFilePath };
    }
    return { kind, status: 'incomplete', text, planFilePath };
  }
  return { kind, status: pendingMatch?.kind === 'plan' && pendingMatch.stale ? 'stale' : 'history', text, planFilePath };
}
