// 等用户回应的请求（AskUserQuestion 提问 / ExitPlanMode 计划审批 / confirm_intent 意图确认）：显示在输入框上方。
// 意图卡与计划卡带倒计时（截止时间由服务端给，到点服务端自动放行；输入框有字时服务端暂停，见 MainApp 的 prompt.hold）。
// 只显示队首一项；换项时用 key 重置内部状态。
// 动效：整块从输入框上沿浮起；换到下一项时卡片交叉淡入；全部回应完先下沉淡出再卸载。
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { AskQuestion, CompactOptionCost, PendingPrompt, PromptReply } from '@cosyee/shared';
import { Markdown } from '../flow/Markdown';
import { SwitchAccountDialog, type SwitchAccountTarget } from '../header/SwitchAccountDialog';
import { leavingProps, usePresence } from '../motion/usePresence';
import './PromptPanel.css';

export interface PromptPanelProps {
  /** 待回应的请求（按到达顺序） */
  items: PendingPrompt[];
  /** 回应其中一个（id = PendingPrompt.id） */
  onReply: (id: string, reply: PromptReply) => void;
  /** 计划卡「新会话执行」（id = PendingPrompt.id；account = 换账号执行时新会话固定的账号）；不传则不显示该按钮。失败时 reject，卡片内显示原因 */
  onHandoff?: (id: string, account?: string) => Promise<void>;
  /** 计划卡「选择账号」可选的账号（不含当前会话的账号）；不传则不显示该按钮 */
  accountMenu?: PlanAccountMenu;
  /** 所选账号 → 当前窗口批准：本会话切到 account 并固定，然后批准计划。失败时 reject */
  onSwitchApprove?: (id: string, account: string) => Promise<void>;
  /** 卡片自身要求暂停倒计时（计划卡正在选账号 / 换账号执行中）；和输入框有字一起决定 prompt.hold */
  onCardHold?: (hold: boolean) => void;
}

/** 计划卡「选择账号」的数据：选择框与会话切换框共用同一份账号信息 */
export interface PlanAccountMenu {
  /** 当前会话的账号（选择框里显示为「从」） */
  from: { id: string; label: string } | null;
  /** 可选账号（不含当前会话的账号） */
  targets: SwitchAccountTarget[];
  /** 打开选择框时调用（刷新各账号额度） */
  onOpen: () => void;
  /** 选择框打开期间定时强制重读额度 */
  onRefresh?: () => void;
}

const noop = () => {};

export function PromptPanel({ items, onReply, onHandoff, accountMenu, onSwitchApprove, onCardHold }: PromptPanelProps) {
  const ref = useRef<HTMLElement>(null);
  // 退场期间 items 已经空了：继续显示最后一份
  const last = useRef(items);
  if (items.length) last.current = items;
  const { mounted, leaving } = usePresence(items.length > 0, ref, 140);
  // 这次出现时的第一项：之后换成别的项才播「换项」动画，刚出现时只播整块的入场
  const enterId = useRef<string | null>(null);
  const shown = items.length ? items : last.current;
  const cur = mounted ? shown[0] : undefined;
  if (!cur) {
    enterId.current = null;
    return null;
  }
  if (enterId.current === null) enterId.current = cur.id;
  const swap = cur.id !== enterId.current;
  const more = shown.length - 1;
  // 退场中不再接受回应（数字键快捷键是全局监听的）
  const reply = leaving ? noop : onReply;
  const handoff = leaving || !onHandoff ? undefined : onHandoff;
  const switchApprove = leaving || !onSwitchApprove ? undefined : onSwitchApprove;
  const acctMenu = leaving ? undefined : accountMenu;
  const cardCls = swap ? ' is-swap' : '';
  return (
    <section
      ref={ref}
      className={`cz-prompt${leaving ? ' is-leaving' : ''}`}
      role="dialog"
      aria-label={
        cur.kind === 'question'
          ? 'Claude 的提问'
          : cur.kind === 'intent'
            ? '意图确认'
            : cur.kind === 'compact'
              ? '发送前压缩选择'
              : '计划审批'
      }
      {...leavingProps(leaving)}
    >
      {cur.kind === 'question' ? (
        <QuestionCard key={cur.id} id={cur.id} questions={cur.questions} stale={cur.stale} onReply={reply} cls={cardCls} />
      ) : cur.kind === 'intent' ? (
        <IntentCard key={cur.id} id={cur.id} understanding={cur.understanding} seconds={cur.seconds} deadline={cur.deadline} held={cur.held} onReply={reply} cls={cardCls} />
      ) : cur.kind === 'compact' ? (
        <CompactCard
          key={cur.id}
          id={cur.id}
          usedTokens={cur.usedTokens}
          billing={cur.billing}
          options={cur.options}
          seconds={cur.seconds}
          deadline={cur.deadline}
          held={cur.held}
          onReply={reply}
          cls={cardCls}
        />
      ) : (
        <PlanCard key={cur.id} id={cur.id} plan={cur.plan} planFilePath={cur.planFilePath} stale={cur.stale} seconds={cur.seconds} deadline={cur.deadline} held={cur.held} onCardHold={onCardHold} onReply={reply} onHandoff={handoff} accountMenu={acctMenu} onSwitchApprove={switchApprove} cls={cardCls} />
      )}
      {more > 0 && <div className="cz-prompt__more">还有 {more} 个待处理</div>}
    </section>
  );
}

// ───────────── 提问 ─────────────

interface QState {
  picks: string[];
  custom: string;
  customOn: boolean;
}
const EMPTY_Q: QState = { picks: [], custom: '', customOn: false };

/** 一个问题当前的答案；没有答案返回空串 */
function answerOf(q: AskQuestion, s: QState): string {
  const custom = s.customOn ? s.custom.trim() : '';
  if (q.multiSelect) return [...s.picks, ...(custom ? [custom] : [])].join(', ');
  return custom || s.picks[0] || '';
}

const isTextTarget = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
};

function QuestionCard({ id, questions, stale, onReply, cls }: { id: string; questions: AskQuestion[]; stale?: boolean; onReply: PromptPanelProps['onReply']; cls: string }) {
  const [state, setState] = useState<QState[]>(() => questions.map(() => EMPTY_Q));
  const quick = questions.length === 1 && !questions[0]!.multiSelect;
  const answers = questions.map((q, i) => answerOf(q, state[i] ?? EMPTY_Q));
  const valid = answers.every(Boolean);

  const submit = (finalAnswers = answers) => {
    if (!finalAnswers.every(Boolean)) return;
    onReply(id, { kind: 'answer', answers: Object.fromEntries(questions.map((q, i) => [q.question, finalAnswers[i]!])) });
  };
  const patch = (i: number, fn: (s: QState) => QState) => setState((all) => all.map((s, j) => (j === i ? fn(s) : s)));

  const pick = (i: number, label: string) => {
    const q = questions[i]!;
    if (q.multiSelect) {
      patch(i, (s) => ({ ...s, picks: s.picks.includes(label) ? s.picks.filter((x) => x !== label) : [...s.picks, label] }));
    } else if (quick) {
      submit([label]);
    } else {
      patch(i, (s) => ({ ...s, picks: [label], customOn: false }));
    }
  };
  const toggleCustom = (i: number) =>
    patch(i, (s) => ({ ...s, customOn: !s.customOn, picks: !s.customOn && !questions[i]!.multiSelect ? [] : s.picks }));
  const typeCustom = (i: number, v: string) =>
    patch(i, (s) => ({ ...s, custom: v, customOn: true, picks: questions[i]!.multiSelect ? s.picks : [] }));

  // 全局按键：数字键选（第一个）问题的选项，Enter 提交；焦点在输入框 / 按钮上时不抢
  const latest = useRef({ pick, submit, valid });
  latest.current = { pick, submit, valid };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.ctrlKey || e.metaKey || e.altKey || isTextTarget(e.target)) return;
      if (/^[1-9]$/.test(e.key)) {
        const opt = questions[0]!.options[Number(e.key) - 1];
        if (opt) {
          e.preventDefault();
          latest.current.pick(0, opt.label);
        }
      } else if (e.key === 'Enter' && !quick && latest.current.valid && (e.target as HTMLElement | null)?.tagName !== 'BUTTON') {
        e.preventDefault();
        latest.current.submit();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [questions, quick]);

  // 选项依次浮现：跨问题连续编号，CSS 里封顶
  let seq = 0;
  const stagger = () => ({ '--i': seq++ }) as CSSProperties;
  return (
    <div className={`cz-prompt__card${cls}`}>
      <div className="cz-prompt__title">
        <span>Claude 想问你</span>
        {stale && <span className="cz-prompt__stale">重启前未确认</span>}
      </div>
      <div className="cz-prompt__body">
        {questions.map((q, i) => {
          const s = state[i] ?? EMPTY_Q;
          const role = q.multiSelect ? 'checkbox' : 'radio';
          return (
            <div key={i} className="cz-prompt__q" role={q.multiSelect ? 'group' : 'radiogroup'} aria-label={q.question}>
              <div className="cz-prompt__qtext">
                {q.header && <span className="cz-prompt__chip">{q.header}</span>}
                {q.question}
                {q.multiSelect && <span className="cz-prompt__hint">可多选</span>}
              </div>
              {q.options.map((o, j) => {
                const on = s.picks.includes(o.label);
                return (
                  <button
                    key={j}
                    type="button"
                    role={role}
                    aria-checked={on}
                    className={`cz-prompt__opt${on ? ' is-on' : ''}`}
                    style={stagger()}
                    onClick={() => pick(i, o.label)}
                  >
                    <span className={`cz-prompt__mark cz-prompt__mark--${role}`} aria-hidden="true" />
                    <span className="cz-prompt__optmain">
                      <span className="cz-prompt__label">{o.label}</span>
                      {o.description && <span className="cz-prompt__desc">{o.description}</span>}
                    </span>
                    {i === 0 && j < 9 && <kbd className="cz-prompt__key">{j + 1}</kbd>}
                  </button>
                );
              })}
              <div className={`cz-prompt__opt cz-prompt__opt--custom${s.customOn ? ' is-on' : ''}`} style={stagger()}>
                <button
                  type="button"
                  role={role}
                  aria-checked={s.customOn}
                  aria-label="其他"
                  className="cz-prompt__markbtn"
                  onClick={() => toggleCustom(i)}
                >
                  <span className={`cz-prompt__mark cz-prompt__mark--${role}`} aria-hidden="true" />
                </button>
                <input
                  type="text"
                  className="cz-prompt__input"
                  placeholder="其他：输入自己的回答"
                  aria-label="其他回答"
                  value={s.custom}
                  onChange={(e) => typeCustom(i, e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229) return;
                    e.preventDefault();
                    if (valid) submit();
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>
      <div className="cz-prompt__actions">
        <button type="button" className="cz-prompt__btn" onClick={() => onReply(id, { kind: 'skip' })}>跳过</button>
        {!quick && (
          <button type="button" className="cz-prompt__btn cz-prompt__btn--primary" disabled={!valid} onClick={() => submit()}>提交</button>
        )}
      </div>
    </div>
  );
}

// ───────────── 倒计时 ─────────────

/** 剩余秒数（每秒刷新）；不倒计时或已暂停时为 null */
function useRemaining(deadline: number | null | undefined): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!deadline) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [deadline]);
  return deadline ? Math.max(0, Math.ceil((deadline - now) / 1000)) : null;
}

const fmtSecs = (n: number) => (n >= 60 ? `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}` : `${n} 秒`);

/** 标题右侧的倒计时：「58 秒后自动继续」/「输入中，已暂停」；进度条随剩余时间缩短 */
function Countdown({ seconds, deadline, held, verb }: { seconds?: number; deadline?: number | null; held?: boolean; verb: string }) {
  const left = useRemaining(held ? null : deadline);
  if (!seconds) return null;
  if (held || left === null) {
    return <span className="cz-prompt__count is-held" title="输入框清空后继续倒计时">输入中，已暂停</span>;
  }
  const pct = Math.max(0, Math.min(100, (left / seconds) * 100));
  return (
    <span className="cz-prompt__count" role="timer" aria-live="off" title={`倒计时结束后${verb}；在下方输入框打字会暂停`}>
      <span className="cz-prompt__count-bar" aria-hidden="true"><i style={{ '--pct': `${pct}%` } as CSSProperties} /></span>
      {fmtSecs(left)}后{verb}
    </span>
  );
}

// ───────────── 意图确认 ─────────────

// 纠正内容不在卡片里填：直接写在下方的主输入框（占位提示「纠正理解…」，发送即作为纠正回给模型，见 MainApp）
function IntentCard({ id, understanding, seconds, deadline, held, onReply, cls }: {
  id: string;
  understanding: string;
  seconds: number;
  deadline: number | null;
  held: boolean;
  onReply: PromptPanelProps['onReply'];
  cls: string;
}) {
  return (
    <div className={`cz-prompt__card${cls}`}>
      <div className="cz-prompt__title">
        <span>我的理解对吗？</span>
        <Countdown seconds={seconds} deadline={deadline} held={held} verb="自动确认" />
      </div>
      <div className="cz-prompt__plan cz-prompt__intent">
        <Markdown text={understanding} className="cz-flow__md--small" />
      </div>
      <div className="cz-prompt__actions">
        <span className="cz-prompt__tip">理解有偏差，直接在下方输入框纠正</span>
        <span className="cz-prompt__btns">
          <button type="button" className="cz-prompt__btn cz-prompt__btn--primary" onClick={() => onReply(id, { kind: 'intentConfirm' })}>
            对，继续
          </button>
        </span>
      </div>
    </div>
  );
}

// ───────────── 发送前压缩选择 ─────────────

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 10_000) return `${Number((tokens / 10_000).toFixed(1))} 万`;
  return `${Math.round(tokens)}`;
}

export function formatCompactCost(cost: CompactOptionCost, billing: 'api' | 'subscription' | 'other'): string {
  if (billing === 'subscription' && cost.percent !== null) {
    if (cost.percent < 0.1) return '约 <0.1%';
    if (cost.percent >= 10) return `约 ${Math.round(cost.percent)}%`;
    return `约 ${Number(cost.percent.toFixed(1))}%`;
  }
  if (cost.usd !== null) {
    if (cost.usd < 0.01) return '约 <$0.01';
    return `约 $${cost.usd.toFixed(2)}`;
  }
  return '—';
}

function CompactCard({
  id,
  usedTokens,
  billing,
  options,
  seconds,
  deadline,
  held,
  onReply,
  cls,
}: {
  id: string;
  usedTokens: number;
  billing: 'api' | 'subscription' | 'other';
  options: {
    check: CompactOptionCost;
    direct: CompactOptionCost;
    handoff?: CompactOptionCost;
  };
  seconds: number;
  deadline: number | null;
  held: boolean;
  onReply: PromptPanelProps['onReply'];
  cls: string;
}) {
  const apiFallback = billing === 'subscription' && options.check.percent === null && options.check.usd !== null;
  const quotaWindow =
    billing === 'subscription' && options.check.percent !== null
      ? options.check.window === 'weekly' ? '每周' : ' 5 小时'
      : null;
  return (
    <div className={`cz-prompt__card${cls}`}>
      <div className="cz-prompt__title">
        <span>缓存已过期，压缩前选一下</span>
        <Countdown seconds={seconds} deadline={deadline} held={held} verb="自动整理并压缩" />
      </div>
      <div className="cz-prompt__compact-body">
        <span>上下文约 {formatCompactTokens(usedTokens)}，压缩需要重读一遍</span>
        {apiFallback && <span className="cz-prompt__compact-note">按 API 价折算</span>}
        {quotaWindow && <span className="cz-prompt__compact-note">百分比为占{quotaWindow}额度</span>}
      </div>
      <div className="cz-prompt__actions cz-prompt__actions--compact">
        <span className="cz-prompt__btns">
          <button
            type="button"
            className="cz-prompt__btn cz-prompt__btn--primary"
            onClick={() => onReply(id, { kind: 'compactChoice', choice: 'check' })}
          >
            <span>先整理再压缩</span>
            <span className="cz-prompt__btn-cost">{formatCompactCost(options.check, billing)}</span>
          </button>
          <button
            type="button"
            className="cz-prompt__btn"
            onClick={() => onReply(id, { kind: 'compactChoice', choice: 'direct' })}
          >
            <span>直接压缩</span>
            <span className="cz-prompt__btn-cost">{formatCompactCost(options.direct, billing)}</span>
          </button>
          {options.handoff && (
            <button
              type="button"
              className="cz-prompt__btn"
              onClick={() => onReply(id, { kind: 'compactChoice', choice: 'handoff' })}
            >
              <span>新会话执行</span>
              <span className="cz-prompt__btn-cost">{formatCompactCost(options.handoff, billing)}</span>
            </button>
          )}
        </span>
      </div>
    </div>
  );
}

// ───────────── 计划 ─────────────

interface PlanCardProps {
  id: string;
  plan: string;
  planFilePath?: string;
  stale?: boolean;
  seconds?: number;
  deadline?: number | null;
  held?: boolean;
  onCardHold?: PromptPanelProps['onCardHold'];
  onReply: PromptPanelProps['onReply'];
  onHandoff?: PromptPanelProps['onHandoff'];
  accountMenu?: PlanAccountMenu;
  onSwitchApprove?: PromptPanelProps['onSwitchApprove'];
  cls: string;
}

// 修改意见不在卡片里填：直接写在下方的主输入框（占位提示「继续完善…」，发送即作为意见回给模型，见 MainApp）
function PlanCard({ id, plan, planFilePath, stale, seconds, deadline, held, onCardHold, onReply, onHandoff, accountMenu, onSwitchApprove, cls }: PlanCardProps) {
  // 进行中的操作：新会话执行 / 批准并执行（所选账号时为换账号）；期间所有按钮禁用，被点的按钮转圈
  const [handing, setHanding] = useState<'handoff' | 'switch' | null>(null);
  const [error, setError] = useState('');
  // 「选择账号」只决定账号，不切换；执行位置由旁边两个按钮决定
  const [picked, setPicked] = useState<string | null>(null);
  const [pickOpen, setPickOpen] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true; // StrictMode 下会先卸载再挂载一次
    return () => { alive.current = false; };
  }, []);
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
  // 新会话执行：没选账号就沿用当前会话的账号；选了就用所选账号
  const handoff = () => {
    if (!onHandoff) return;
    run('handoff', '新会话执行失败', () => (picked ? onHandoff(id, picked) : onHandoff(id)));
  };
  // 批准并执行：没选账号就在当前账号下直接批准；选了就先切到所选账号并固定，再批准
  const approve = () => {
    if (picked && onSwitchApprove) run('switch', '换账号执行失败', () => onSwitchApprove(id, picked));
    else onReply(id, { kind: 'approve' });
  };
  const canPick = !!accountMenu && accountMenu.targets.length > 0 && !!onHandoff && !!onSwitchApprove;
  const pickedLabel = picked ? accountMenu?.targets.find((t) => t.id === picked)?.label ?? null : null;
  const openPick = () => {
    if (handing) return;
    accountMenu?.onOpen();
    setPickOpen(true);
  };
  const busy = handing !== null;
  // 选账号 / 换账号执行期间暂停倒计时，免得服务端在用户操作时自动批准
  const cardHold = busy || pickOpen;
  useEffect(() => {
    if (!seconds) return;
    onCardHold?.(cardHold);
  }, [cardHold, seconds, onCardHold]);
  useEffect(() => () => onCardHold?.(false), [onCardHold]);
  return (
    <div className={`cz-prompt__card${cls}`}>
      <div className="cz-prompt__title">
        <span>计划已就绪，等你批准</span>
        {stale && <span className="cz-prompt__stale">重启前未确认</span>}
        {!stale && <Countdown seconds={seconds} deadline={deadline} held={held || cardHold} verb="自动批准" />}
      </div>
      <div className="cz-prompt__plan">
        <Markdown text={plan} className="cz-flow__md--small" />
      </div>
      {planFilePath && <div className="cz-prompt__path" title={planFilePath}>{planFilePath}</div>}
      {error && <div className="cz-prompt__error" role="alert">{error}</div>}
      <div className="cz-prompt__actions">
        <span className="cz-prompt__tip">想改哪里，直接在下方输入框说</span>
        <span className="cz-prompt__btns">
          {canPick && (
            <button
              type="button"
              className="cz-prompt__btn cz-prompt__btn--acct"
              title={pickedLabel ? `执行账号：${pickedLabel}，点按更换` : '选择计划执行的账号；不选则用当前账号'}
              disabled={busy}
              aria-haspopup="dialog"
              onClick={openPick}
            >
              {pickedLabel ? `账号：${pickedLabel} ▾` : '选择账号 ▾'}
            </button>
          )}
          {onHandoff && (
            <button
              type="button"
              className={`cz-prompt__btn${handing === 'handoff' ? ' is-busy' : ''}`}
              title={picked ? '用所选账号在新会话里按计划执行，当前会话保留' : '在新会话里按计划执行，当前会话保留'}
              disabled={busy}
              aria-busy={handing === 'handoff'}
              onClick={handoff}
            >
              {handing === 'handoff' && <span className="cz-prompt__spin" aria-hidden="true" />}
              新会话执行
            </button>
          )}
          <button
            type="button"
            className={`cz-prompt__btn cz-prompt__btn--primary${handing === 'switch' ? ' is-busy' : ''}`}
            title={picked ? '切到所选账号并固定，再批准执行' : '批准后切换到自动模式执行'}
            disabled={busy}
            aria-busy={handing === 'switch'}
            onClick={approve}
          >
            {handing === 'switch' && <span className="cz-prompt__spin" aria-hidden="true" />}
            批准并执行
          </button>
        </span>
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
