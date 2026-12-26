// 管理账号面板里的一行账号（两行布局）：名字 + 套餐 + 标签 / 额度条或说明 / 大号剩余 / 眼睛（在额度面板显示）/ 「⋯」菜单。
// 行默认展开详情（各窗口额度、到期、主机、备注…），展开时不再显示汇总条和大号剩余，点行收起后才回到汇总；
// 异常（登录失效 / 需要登录）时第二行只给一个主按钮；已停用整行变淡。
// 行的数据由 AccountsPage 按服务商整理成 RowModel，这里只负责展示和交互。
import { useLayoutEffect, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { Icon, type IconName } from '../icons/Icon';
import { Badge } from '../kit/Badge';
import { Button } from '../kit/Button';
import { Dialog } from '../kit/Dialog';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../kit/DropdownMenu';
import { IconButton } from '../kit/IconButton';
import type { QuotaRemainTone } from '@cosyee/shared';
import { planChip } from './accountParts';
import { useDismiss } from './useDismiss';

/** ⋯ 菜单里的一项 */
export interface RowAct {
  key: string;
  label: string;
  icon?: IconName;
  onSelect?: () => void;
  /** 选中后由行内编辑框接管焦点。 */
  opensInlineEditor?: boolean;
  disabled?: boolean;
  title?: string;
  /** 菜单项后面的灰色小字（禁用原因等） */
  hint?: string;
  danger?: boolean;
  /** 传布尔值时渲染为 DropdownMenuCheckboxItem 开关项 */
  checked?: boolean;
  /** 子菜单项列表（渲染为 Radix DropdownMenu Sub） */
  sub?: RowAct[];
}
export type RowMenuItem = RowAct | 'sep';

/** 行右侧的大号额度：剩余百分比 / 金额 / 读取中 / 读取失败 / 没有额度数据 */
export type RowSummary =
  | { kind: 'pct'; left: number; tone: QuotaRemainTone; reset?: string }
  | { kind: 'money'; text: string; low?: boolean }
  | { kind: 'loading' }
  | { kind: 'fail' }
  | { kind: 'none' };

export interface RowBadge {
  text: string;
  tone?: 'danger' | 'delegate';
  title?: string;
}

export interface RowModel {
  /** 行的唯一 key（也是展开 / 改名 / 移除确认的标识） */
  key: string;
  title: string;
  plan?: string | null;
  /** 次要信息一行：备注名 · 主机 · 邮箱 · N 个委派执行中 */
  sub?: string;
  /** 没有额度条时第二行显示的说明（按量计费、无额度接口…） */
  note?: string;
  /** 第二行末尾的醒目提示（kiro.rs 代理异常等） */
  flag?: { text: string; tone: 'warn' | 'danger' };
  active: boolean;
  disabled: boolean;
  /** 不能直接使用（没登录 / 登录已失效）：第二行只留一个主按钮 */
  problem?: { text: string; action?: { label: string; onClick: () => void } };
  badges: RowBadge[];
  summary: RowSummary;
  /** 眼睛按钮：该账号有没有额度数据可以进额度面板 */
  hasQuota: boolean;
  /** 在额度面板显示（读 entry.showInQuota，undefined = 显示） */
  shown: boolean;
  onToggleQuota?: (next: boolean) => void;
  /** 展开后的详情：说明行 + 各窗口额度 */
  detail: ReactNode;
  menu: RowMenuItem[];
  /** 只允许在确认无占用后软移除。 */
  remove: { confirmText: string; note: string; onConfirm: () => void };
  /** 正在改名 / 改类型：替换名字那一块 */
  editing?: ReactNode;
  /** 类型标签（API 分组用） */
  tag?: string | null;
  /** 名字旁的网络标签（统一配置页用） */
  route?: ReactNode;
  /** 行下方的附加内容，不随详情收起（统一配置页的线路图） */
  below?: ReactNode;
}

export const NO_QUOTA_TITLE = '这个账号没有额度数据，不能在额度面板显示';

function Big({ s }: { s: RowSummary }) {
  if (s.kind === 'pct') {
    return <span className="cz-am-pct" data-tone={s.tone} title={`剩余 ${s.left}%`}>{s.left}<small>%</small></span>;
  }
  if (s.kind === 'money') return <span className="cz-am-pct is-money" data-tone={s.low ? 'danger' : 'ok'}>{s.text}</span>;
  if (s.kind === 'loading') return <span className="cz-am-pct is-loading" aria-hidden="true"><span className="cz-am-skel" /></span>;
  return <span className="cz-am-pct is-fail" title={s.kind === 'fail' ? '额度读取失败' : '没有额度数据'}>—</span>;
}

function Meter({ s }: { s: RowSummary }) {
  if (s.kind === 'pct') {
    return (
      <span className="cz-am-bar" data-tone={s.tone} role="progressbar" aria-label="剩余额度" aria-valuenow={s.left} aria-valuemin={0} aria-valuemax={100}>
        <span className="cz-am-bar__fill" style={{ '--cz-am-w': `${s.left}%` } as CSSProperties} />
      </span>
    );
  }
  if (s.kind === 'money') return <span className="cz-am-bar" data-tone={s.low ? 'danger' : 'ok'}><span className="cz-am-bar__fill" style={{ '--cz-am-w': '100%' } as CSSProperties} /></span>;
  if (s.kind === 'loading') return <span className="cz-am-bar is-loading" data-testid="quota-skeleton" />;
  return null;
}

/** 移除确认的占用状态（由统一管理页预检后传入） */
export interface RemoveUsageState {
  loading: boolean;
  /** 格式化后的占用说明条；空数组表示无占用 */
  lines: string[];
  /** 正在执行的会话或委派任务必须由用户先手动停止。 */
  hasRunning: boolean;
}

/** 移除确认：居中卡片，Esc / ✕ / 取消只关本卡片，不关外层「管理账号」面板 */
export type RemovalCheck = RemoveUsageState & { blocked?: string };

function RemoveConfirm({ model, usage, onCancel }: { model: RowModel; usage?: RemovalCheck | null; onCancel: () => void }) {
  const confirmed = useRef(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // 行菜单退出时会迟一步归焦到「⋯」，不让它抢走确认卡的默认焦点。
    const keepFocus = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement && event.target.matches('.cz-am-more')
        && event.target.closest('[data-row]')?.getAttribute('data-row') === model.key) {
        cancelRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('focusin', keepFocus);
    return () => document.removeEventListener('focusin', keepFocus);
  }, [model.key]);
  const loading = !!usage?.loading;
  const lines = usage?.lines ?? [];
  const blocked = !usage ? '无法确认账号占用，请稍后重试。' : usage.blocked
    ?? (usage.hasRunning ? '请先手动停止任务，等待全部停止后再移除。' : null);
  return (
    <Dialog
      title={model.remove.confirmText}
      size="md"
      dismiss="form"
      alert
      onClose={onCancel}
      footer={({ close, leave }) => (
        <>
          <Button ref={cancelRef} data-autofocus onClick={close}>取消</Button>
          <Button
            variant="danger"
            className="is-solid"
            disabled={loading || !!blocked}
            onClick={() => {
              if (loading || blocked || confirmed.current) return;
              confirmed.current = true;
              model.remove.onConfirm();
              leave();
            }}
          >
            移除账号
          </Button>
        </>
      )}
    >
      {loading && <p className="ui-dialog__note" role="status">正在检查占用…检查通过后仍需确认移除。</p>}
      {!loading && lines.length > 0 && (
        <ul className="cz-am-confirm__usage">
          {lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
      {blocked && <p className="ui-dialog__note" role="alert">{blocked}</p>}
      <p className="ui-dialog__text">{model.remove.note}</p>
    </Dialog>
  );
}

/**
 * 「⋯」菜单：收纳该账号全部操作。菜单挂在 body 上，公共菜单已登记成一层，点菜单项 / Esc / 菜单外都只关菜单。
 */
function RowMenu({ title, items }: { title: string; items: RowMenuItem[] }) {
  const [open, setOpen] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const [submenu, setSubmenu] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const focusToEditor = useRef(false);
  const changeOpen = (next: boolean) => {
    if (next) focusToEditor.current = false;
    else setSubmenu(null);
    setOpen(next);
  };
  // 去掉首尾 / 连续的分隔线
  const list = open ? items.filter((it, i) => it !== 'sep' || (i > 0 && items[i - 1] !== 'sep' && i < items.length - 1)) : [];
  return (
    <DropdownMenu open={open} onOpenChange={changeOpen}>
      <DropdownMenuTrigger asChild>
        <IconButton
          ref={triggerRef}
          className={`cz-am-more${open ? ' is-on' : ''}`}
          aria-label={`「${title}」更多操作`}
          title="更多操作"
          onClick={(e) => e.stopPropagation()}
        >
          <Icon name="more" size={15} />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent ref={contentRef} align="end" className="cz-am-menu" aria-label={`「${title}」的操作`}
        onCloseAutoFocus={e => {
          // Radix 卸载时会延迟归焦触发器，不要覆盖编辑框或用户随后选择的焦点。
          if (!focusToEditor.current) return;
          focusToEditor.current = false;
          e.preventDefault();
          // 菜单的焦点陷阱可能拦下首次 focus；只在焦点落空时补到本行，不重选文本。
          if (document.activeElement === document.body) {
            triggerRef.current?.closest('.cz-am-row__head')?.querySelector<HTMLInputElement>('.cz-acct-card__input')?.focus();
          }
        }}
        onEscapeKeyDown={e => e.stopImmediatePropagation()}>
        {list.map((it, i) => it === 'sep' ? (
          <DropdownMenuSeparator key={`sep${i}`} />
        ) : it.sub ? (
          <DropdownMenuSub key={it.key} open={submenu === it.key}
            onOpenChange={next => setSubmenu(prev => next ? it.key : prev === it.key ? null : prev)}>
            <DropdownMenuSubTrigger disabled={it.disabled} title={it.title}>
              {it.icon && <Icon name={it.icon} size={13} />}
              <span className="ui-menu__label">{it.label}</span>
              {it.hint && <span className="cz-am-menu__hint">{it.hint}</span>}
              <Icon name="chevron-right" size={12} />
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="cz-am-menu" aria-label={it.label} onEscapeKeyDown={e => {
              // Radix 子菜单默认会关闭整个根菜单；这里仅退回上一级，并阻止同一次 Esc 传到管理面板。
              e.stopImmediatePropagation();
              e.preventDefault();
              contentRef.current?.querySelector<HTMLElement>('[aria-haspopup="menu"][aria-expanded="true"]')?.focus();
              setSubmenu(null);
            }}>
              {it.sub.map((sub) => sub.checked !== undefined ? (
                <DropdownMenuCheckboxItem
                  key={sub.key}
                  checked={sub.checked}
                  disabled={sub.disabled}
                  title={sub.title}
                  onCheckedChange={() => sub.onSelect?.()}
                >
                  <span className="ui-menu__label">{sub.label}</span>
                  {sub.hint && <span className="cz-am-menu__hint">{sub.hint}</span>}
                </DropdownMenuCheckboxItem>
              ) : (
                <DropdownMenuItem
                  key={sub.key}
                  disabled={sub.disabled}
                  title={sub.title}
                  onSelect={() => sub.onSelect?.()}
                >
                  <span className="ui-menu__label">{sub.label}</span>
                  {sub.hint && <span className="cz-am-menu__hint">{sub.hint}</span>}
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ) : it.checked !== undefined ? (
          <DropdownMenuCheckboxItem
            key={it.key}
            className={it.danger ? 'is-danger' : undefined}
            checked={it.checked}
            disabled={it.disabled}
            title={it.title}
            onCheckedChange={() => it.onSelect?.()}
          >
            {it.icon && <Icon name={it.icon} size={13} />}
            <span className="ui-menu__label">{it.label}</span>
            {it.hint && <span className="cz-am-menu__hint">{it.hint}</span>}
          </DropdownMenuCheckboxItem>
        ) : (
          <DropdownMenuItem
            key={it.key}
            className={it.danger ? 'is-danger' : undefined}
            disabled={it.disabled}
            title={it.title}
            onSelect={() => {
              if (it.opensInlineEditor) focusToEditor.current = true;
              it.onSelect?.();
            }}
          >
            {it.icon && <Icon name={it.icon} size={13} />}
            <span className="ui-menu__label">{it.label}</span>
            {it.hint && <span className="cz-am-menu__hint">{it.hint}</span>}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function AccountRow({ model: m, open, onToggle, removing, removeUsage, onCancelRemove }: {
  model: RowModel;
  open: boolean;
  onToggle: () => void;
  removing: boolean;
  removeUsage?: RemovalCheck | null;
  onCancelRemove: () => void;
}) {
  const eyeOn = m.shown && m.hasQuota;
  const onHeadClick = (e: MouseEvent<HTMLDivElement>) => {
    // 菜单 / 确认气泡是 portal 出去的，React 事件仍会冒泡到这里：只处理行自己范围内、不在按钮和输入框上的点击
    if (!e.currentTarget.contains(e.target as Node)) return;
    if ((e.target as HTMLElement).closest('button, input, a')) return;
    onToggle();
  };
  const onHeadKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onToggle();
    }
  };
  const planText = planChip(m.plan);
  // 展开且详情里有各窗口额度时，汇总（细条 + 大号剩余 + 倒计时）和详情重复，只留详情
  const lined = open && !m.editing && !!m.detail && (m.summary.kind === 'pct' || m.summary.kind === 'loading' || m.summary.kind === 'fail');
  return (
    <div
      className={`cz-am-row${open ? ' is-open' : ''}${m.disabled ? ' is-disabled' : ''}${m.active ? ' is-active' : ''}${m.problem ? ' is-off' : ''}`}
      role="listitem"
      data-row={m.key}
      data-quota={m.hasQuota ? undefined : 'none'}
    >
      <div className="cz-am-row__head" tabIndex={0} aria-expanded={open} onClick={onHeadClick} onKeyDown={onHeadKey}>
        {m.editing ?? (
          <div className="cz-am-row__main">
            <div className="cz-am-row__top">
              <span className="cz-am-name" title={m.title}>{m.title}</span>
              {planText && <span className="cz-am-plan" title={m.plan ?? undefined}>{planText}</span>}
              {m.active && <Badge variant="accent">当前</Badge>}
              {m.tag && <Badge title="类型：用于账号分组和共享模型映射">{m.tag}</Badge>}
              {m.route}
              {m.badges.filter((b) => !m.disabled || b.tone === 'danger').map((b) => (
                <Badge key={b.text} variant={b.tone === 'delegate' ? 'accent' : b.tone === 'danger' ? 'danger' : 'neutral'} data-tone={b.tone} title={b.title}>{b.text}</Badge>
              ))}
              {m.disabled && <Badge data-off="">已停用</Badge>}
              <span className="cz-am-reset">{m.summary.kind === 'pct' && !lined ? m.summary.reset ?? '' : ''}</span>
            </div>
            {m.problem ? (
              <div className="cz-am-problem">
                <span><i />{m.problem.text}</span>
                {m.problem.action && (
                  <Button size="sm" className="cz-am-fix" onClick={m.problem.action.onClick}>{m.problem.action.label}</Button>
                )}
              </div>
            ) : lined && !m.sub && !m.flag ? null : (
              <div className="cz-am-row__line2">
                {!lined && <Meter s={m.summary} />}
                {(m.sub || m.note || m.flag) && (
                  <span className="cz-am-sub" title={m.sub ?? m.note}>
                    {m.sub || (m.summary.kind === 'pct' || m.summary.kind === 'money' ? '' : m.note) || ''}
                    {m.flag && <span className={`cz-am-flag is-${m.flag.tone}`} role="status">{m.flag.text}</span>}
                  </span>
                )}
              </div>
            )}
          </div>
        )}
        {!m.editing && !m.problem && !lined && <Big s={m.summary} />}
        <span className="cz-am-actions">
          <IconButton
            className={`cz-am-eye${eyeOn ? ' is-on' : ''}`}
            aria-pressed={eyeOn}
            aria-label="在额度面板显示"
            disabled={!m.hasQuota}
            title={!m.hasQuota ? NO_QUOTA_TITLE : eyeOn ? '在额度面板显示中，点击隐藏' : '点击在额度面板显示'}
            onClick={(e) => {
              e.stopPropagation();
              m.onToggleQuota?.(!m.shown);
            }}
          >
            <Icon name={eyeOn ? 'eye' : 'eye-off'} size={16} />
          </IconButton>
          <RowMenu title={m.title} items={m.menu} />
        </span>
      </div>
      {removing && <RemoveConfirm model={m} usage={removeUsage} onCancel={onCancelRemove} />}
      {open && !m.editing && (
        <div className="cz-am-detail">
          {m.detail}
        </div>
      )}
      {m.below}
    </div>
  );
}

/** 行内备注：框内 Esc 和显式结束才归焦，外点仍由 useDismiss 分层处理。 */
export function RenameField({ initial, onSave, onCancel }: {
  initial: string;
  onSave: (v: string) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const restoreAfterBusy = useRef(false);
  useDismiss(true, boxRef, onCancel);
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);
  useLayoutEffect(() => {
    if (busy || !restoreAfterBusy.current) return;
    restoreAfterBusy.current = false;
    if (document.activeElement === document.body && !boxRef.current?.closest('[inert]')) {
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [busy]);
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!busy || !restoreAfterBusy.current || !box) return;
    const panel = box.closest('.cz-am');
    if (!panel) return;
    // disabled 可能使焦点落到 BODY；若用户已转到别处，即使随后失焦也不再归焦。
    const moved = (event: Event) => {
      if (event.target instanceof Node && !box.contains(event.target)) restoreAfterBusy.current = false;
    };
    panel.addEventListener('focusin', moved);
    return () => panel.removeEventListener('focusin', moved);
  }, [busy]);
  const finish = () => {
    const box = boxRef.current;
    if (!box?.isConnected) return;
    const active = document.activeElement;
    const restore = box.contains(active) || (restoreAfterBusy.current && active === document.body);
    if (restore) {
      const more = box.closest('[data-row]')?.querySelector<HTMLButtonElement>('.cz-am-more');
      if (more?.isConnected && more.tabIndex >= 0 && !more.matches(':disabled') && !more.closest('[inert]')) {
        more.focus({ preventScroll: true });
      }
    }
    onCancel();
  };
  const save = async () => {
    const box = boxRef.current;
    if (busy || !box?.isConnected) return;
    restoreAfterBusy.current = box.contains(document.activeElement);
    setBusy(true);
    setFailed(false);
    const value = draft.trim();
    const ok = await onSave(value);
    // 外点、切族或重开后，旧请求只能更新数据，不能结束新的编辑器。
    if (boxRef.current !== box || !box.isConnected) return;
    if (ok) finish();
    else {
      setFailed(true);
      setBusy(false);
    }
  };
  return (
    <div ref={boxRef} className="cz-acct-card__edit" onKeyDown={e => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
      e.preventDefault();
      finish();
    }}>
      <input
        ref={inputRef}
        className="cz-acct-card__input"
        aria-label="修改备注名"
        value={draft}
        maxLength={40}
        disabled={busy}
        placeholder="输入备注名"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            e.preventDefault();
            void save();
          }
        }}
      />
      {failed && <span role="alert">改名失败，请重试</span>}
      <button type="button" className="cz-acct-mgr__btn" aria-label="保存备注名" disabled={busy} onClick={() => void save()}>保存</button>
      <button type="button" className="cz-acct-mgr__btn" aria-label="取消修改" disabled={busy} onClick={() => finish()}>取消</button>
    </div>
  );
}
