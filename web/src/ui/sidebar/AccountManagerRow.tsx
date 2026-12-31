import { useEffect, useRef, useState, type ReactNode } from 'react';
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
import { copyText } from '../../core/browser';

/** ⋯ 菜单里的一项 */
interface RowAct {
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
  editor?: (close: () => void) => ReactNode;
}
export type RowMenuItem = RowAct | 'sep';

/** 行右侧的大号额度：剩余百分比 / 金额 / 读取中 / 读取失败 / 没有额度数据 */
export type RowSummary =
  | { kind: 'pct'; left: number; tone: QuotaRemainTone; reset?: string }
  | { kind: 'money'; text: string; low?: boolean }
  | { kind: 'loading' }
  | { kind: 'fail' }
  | { kind: 'none' };

interface RowBadge {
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

  onRename?: () => void;
  onRefresh?: () => Promise<void>;
}

const NO_QUOTA_TITLE = '这个账号没有额度数据，不能在额度面板显示';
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
      dismiss="outside"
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
  const backToMenu = () => {
    const trigger = contentRef.current?.querySelector<HTMLElement>('[aria-haspopup="menu"][aria-expanded="true"]');
    setSubmenu(null);
    trigger?.focus();
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) trigger?.focus();
    });
  };
  // 去掉首尾 / 连续的分隔线
  const list = open ? items.filter((it, i) => it !== 'sep' || (i > 0 && items[i - 1] !== 'sep' && i < items.length - 1)) : [];
  return (
    <DropdownMenu open={open} onOpenChange={changeOpen}>
      <DropdownMenuTrigger asChild onPointerDown={e => {
        // 底部面板会覆盖触发点。等 click 再展开，避免同一次抬手选中刚出现的菜单项。
        if (e.button === 0 && window.matchMedia?.('(max-width: 719px), (pointer: coarse)').matches) e.preventDefault();
      }}>
        <IconButton
          ref={triggerRef}
          className={`cz-am-more${open ? ' is-on' : ''}`}
          aria-label={`「${title}」更多操作`}
          title="更多操作"
          onClick={e => {
            e.stopPropagation();
            if (!e.ctrlKey && !open) changeOpen(true);
          }}
        >
          <Icon name="more" size={15} />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent ref={contentRef} align="end" className="cz-am-menu" aria-label={`「${title}」的操作`}
        onPointerDownOutside={e => {
          if (!submenu) return;
          e.preventDefault();
          backToMenu();
        }}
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
        <div className="cz-am-menu__title">{title}</div>
        {list.map((it, i) => it === 'sep' ? (
          <DropdownMenuSeparator key={`sep${i}`} />
        ) : it.sub || it.editor ? (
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
              backToMenu();
            }}>
              {it.editor?.(() => changeOpen(false))}
              {it.sub?.map((sub) => sub.checked !== undefined ? (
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

export function AccountRow({ model: m, removing, removeUsage, onCancelRemove }: {
  model: RowModel;
  removing: boolean;
  removeUsage?: RemovalCheck | null;
  onCancelRemove: () => void;
}) {
  const eyeOn = m.shown && m.hasQuota;
  const [copyResult, setCopyResult] = useState('');
  useEffect(() => {
    if (!copyResult) return;
    const timer = window.setTimeout(() => setCopyResult(''), 1800);
    return () => window.clearTimeout(timer);
  }, [copyResult]);
  const [refreshing, setRefreshing] = useState(false);
  const planText = planChip(m.plan);
  return <div className="cz-am-row" role="listitem" data-row={m.key} data-quota={m.hasQuota ? undefined : 'none'}>
    <div className="cz-am-row__head" tabIndex={-1}>
      <div className="mc-name-slot">
        {m.editing ?? <button type="button" className="cz-am-name" title={m.title} disabled={!m.onRename}
          onDoubleClick={m.onRename} onPointerUp={e => { if (e.pointerType === 'touch') m.onRename?.(); }}
          onKeyDown={e => {
            if (e.key === 'Enter' || e.key === 'F2') { e.preventDefault(); m.onRename?.(); }
          }}>{m.title}</button>}
        <IconButton aria-label={copyResult || '复制账号全名'} title={copyResult || '复制账号全名'} className="mc-copy"
          onClick={async () => setCopyResult(await copyText(m.title) ? '已复制' : '请手动复制')}>
          <Icon name={copyResult === '已复制' ? 'check' : 'copy'} size={13} />
        </IconButton>
      </div>
      {planText && <span className="cz-am-plan" title={m.plan ?? undefined}>{planText}</span>}
      {m.disabled && <Badge>已停用</Badge>}
      <span className="cz-am-actions">
        <IconButton aria-label="刷新账号" title="刷新账号" disabled={refreshing} onClick={async () => {
          setRefreshing(true);
          try { await m.onRefresh?.(); } finally { setRefreshing(false); }
        }}><Icon name="refresh" size={15} /></IconButton>
        <RowMenu title={m.title} items={[{
          key: 'quota', label: '在额度面板显示', icon: eyeOn ? 'eye' : 'eye-off', checked: eyeOn,
          disabled: !m.hasQuota, title: m.hasQuota ? undefined : NO_QUOTA_TITLE,
          onSelect: () => m.onToggleQuota?.(!m.shown),
        }, ...m.menu]} />
      </span>
    </div>
    {m.sub && <div className="cz-am-sub">{m.sub}</div>}
    {m.badges.map(b => <Badge key={b.text} variant="danger" title={b.title}>{b.text}</Badge>)}
    {m.problem ? <div className="cz-am-problem"><span>{m.problem.text}</span>
      {m.problem.action && <Button size="sm" onClick={m.problem.action.onClick}>{m.problem.action.label}</Button>}
    </div> : m.flag && <span className="cz-am-flag" role="status">{m.flag.text}</span>}
    {m.detail ?? (m.summary.kind === 'money' ? <strong>{m.summary.text}</strong> : m.summary.kind === 'pct'
      ? <span className="mc-left">剩余 {m.summary.left}%</span> : m.summary.kind === 'loading' ? <span role="status">正在读取额度…</span> : null)}
    {removing && <RemoveConfirm model={m} usage={removeUsage} onCancel={onCancelRemove} />}
  </div>;
}
