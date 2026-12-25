import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { Dialog as RadixDialog } from 'radix-ui';
import type { TopologyNode, TopologySubscription } from '@cosyee/shared';
import { Button, IconButton, Popover, PopoverAnchor, PopoverContent, PopoverTrigger, TextField } from '../../kit';
import { Icon } from '../../icons/Icon';
import { RadixLayer } from '../../sidebar/useDismiss';
import { Flag, placeKey } from './art';
import './config-page.css';

/** 有国旗画国旗，其他地区写代码，没测出地区的用地球。 */
export function NodeFlag({ node }: { node: TopologyNode }) {
  const region = (node.exit?.country ?? node.region)?.trim();
  const place = placeKey(region);
  if (place) return <span className="ntc-flag"><Flag place={place} /></span>;
  if (region && region.length <= 3) return <span className="ntc-flag ntc-flag--code" aria-hidden="true">{region.toUpperCase()}</span>;
  return <span className="ntc-flag ntc-flag--globe" aria-hidden="true"><Icon name="globe" size={15} /></span>;
}

export function Latency({ node, testing }: { node: TopologyNode; testing?: boolean }) {
  if (testing || node.state === 'testing') return <span className="ntc-ms is-busy">测速中</span>;
  if (node.state === 'failed') return <span className="ntc-ms is-bad">不通</span>;
  if (node.state !== 'ok' || node.latencyMs == null) return <span className="ntc-ms">未测</span>;
  return <span className="ntc-ms">{Math.round(node.latencyMs)}<i>ms</i></span>;
}

export function useCompact() {
  const query = () => (typeof matchMedia === 'function' ? matchMedia('(max-width: 599px)') : undefined);
  const [compact, setCompact] = useState(() => !!query()?.matches);
  useEffect(() => {
    const media = query();
    if (!media) return;
    const change = () => setCompact(media.matches);
    media.addEventListener('change', change);
    return () => media.removeEventListener('change', change);
  }, []);
  return compact;
}

/** 账号除了节点还可以选直连 */
export interface DirectOption {
  active: boolean;
  /** 只能选直连、不能选节点的原因 */
  only?: string;
  onPick: () => void;
}

const DIRECT_TEXT = '直连';
const DIRECT_DESC = '用这台电脑的网络';

export interface NodePickerProps {
  nodes: TopologyNode[];
  subscriptions: TopologySubscription[];
  /** undefined 是还没选，null 是明确选了 noneLabel */
  value: string | null | undefined;
  /** 每个节点有多少账号在用 */
  usage: Map<string, number>;
  /** 用于读屏和竖屏标题，如“工作号的节点” */
  label: string;
  placeholder?: string;
  disabled?: boolean;
  disabledReason?: string;
  allowNone?: boolean;
  noneLabel?: string;
  exclude?: (node: TopologyNode) => boolean;
  linkedHint?: string;
  /** 传了才在节点上面列出“直连” */
  direct?: DirectOption;
  /** 放在原生 dialog 里时必须传它，否则弹层会被盖住 */
  container?: RefObject<HTMLElement | null>;
  onPick: (id: string | null) => void;
  onAdd?: () => void;
}

type NodeListProps = Omit<NodePickerProps, 'label' | 'placeholder' | 'disabled' | 'disabledReason' | 'container'>;

export function NodeList(props: NodeListProps) {
  const { direct, linkedHint, allowNone, noneLabel = '不使用节点', onPick } = props;
  if (!direct?.only) return <NodeOptions {...props} />;
  return (
    <ChoiceList
      title="网络" hint={direct.only}
      choices={[{ key: 'direct', label: DIRECT_TEXT, desc: DIRECT_DESC, pressed: direct.active, onSelect: direct.onPick }]}
      foot={(linkedHint || allowNone) && <><span>{linkedHint}</span>{allowNone && <Button variant="ghost" onClick={() => onPick(null)}>{noneLabel}</Button>}</>}
    />
  );
}

function NodeOptions(props: NodeListProps) {
  const { nodes, subscriptions, value, usage, exclude, allowNone, noneLabel = '不使用节点', linkedHint, direct, onPick, onAdd } = props;
  const uid = useId();
  const [query, setQuery] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => {
    const key = query.trim().toLowerCase();
    const hit = nodes.filter(n => !exclude?.(n) &&
      (!key || [n.name, n.region, n.exit?.country, n.exit?.city, n.protocol].some(v => v?.toLowerCase().includes(key))));
    const rest = hit.filter(n => !usage.get(n.id));
    const known = new Set(subscriptions.map(s => s.id));
    return [
      { id: 'used', label: '正在使用', items: hit.filter(n => usage.get(n.id)) },
      { id: 'own', label: '手动添加', items: rest.filter(n => !n.subscriptionId || !known.has(n.subscriptionId)) },
      ...subscriptions.map(s => ({ id: s.id, label: s.name, items: rest.filter(n => n.subscriptionId === s.id) })),
    ].filter(g => g.items.length);
  }, [query, nodes, subscriptions, usage, exclude]);
  const withDirect = !!direct && (!query.trim() || `${DIRECT_TEXT}${DIRECT_DESC}`.includes(query.trim()));
  // null 是“直连”，不占用节点 id
  const flat = useMemo<(TopologyNode | null)[]>(() => [...(withDirect ? [null] : []), ...groups.flatMap(g => g.items)], [groups, withDirect]);
  const order = useMemo(() => new Map(flat.map((n, i) => [n?.id, i])), [flat]);
  // 还没选时停在第一个节点上，直接回车不会选成直连
  const home = withDirect && !direct.active && flat.length > 1 ? 1 : 0;
  const [at, setAt] = useState(() => Math.max(home, flat.findIndex(n => !!n && n.id === value)));
  const current = flat[Math.min(at, flat.length - 1)];
  // 只在键盘移动和搜索时滚动，指针划过不滚。
  const scrollTo = useRef(true);
  useEffect(() => {
    if (scrollTo.current) listRef.current?.querySelector('[data-at="true"]')?.scrollIntoView?.({ block: 'nearest' });
    scrollTo.current = false;
  }, [at, query]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (!(e.target instanceof HTMLInputElement)) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!flat.length) return;
      scrollTo.current = true;
      setAt((Math.min(at, flat.length - 1) + (e.key === 'ArrowDown' ? 1 : -1) + flat.length) % flat.length);
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (current) onPick(current.id);
      else if (current === null) direct?.onPick();
    }
  };

  return (
    <div className="ntc-pick" onKeyDown={onKeyDown}>
      <TextField
        className="ntc-pick__search" autoFocus value={query}
        onChange={e => { scrollTo.current = true; setQuery(e.target.value); setAt(e.target.value.trim() || !direct || direct.active || !nodes.length ? 0 : 1); }}
        prefix={<Icon name="search" size={14} />} placeholder="搜索节点或地区" aria-label="搜索节点"
        role="combobox" aria-expanded="true" aria-controls={`${uid}-list`}
        aria-activedescendant={current ? `${uid}-${current.id}` : current === null ? `${uid}-direct` : undefined}
      />
      <div className="ntc-pick__list" id={`${uid}-list`} ref={listRef} role="listbox" aria-label={direct ? '网络' : '节点'}>
        {withDirect && (
          <div
            id={`${uid}-direct`} role="option" aria-selected={direct.active} data-at={current === null} data-direct-option=""
            className="ntc-opt" onClick={direct.onPick} onPointerMove={() => setAt(0)}
          >
            <span className="ntc-flag ntc-flag--globe" aria-hidden="true"><Icon name="terminal" size={15} /></span>
            <span className="ntc-opt__name">{DIRECT_TEXT}</span>
            <span className="ntc-opt__use">{DIRECT_DESC}</span>
            <span className="ntc-opt__check">{direct.active && <Icon name="check" size={14} />}</span>
          </div>
        )}
        {groups.map(group => (
          <div key={group.id} role="group" aria-label={group.label}>
            <div className="ntc-pick__label" aria-hidden="true">{group.label}</div>
            {group.items.map(node => {
              const used = usage.get(node.id) ?? 0;
              return (
                <div
                  key={node.id} id={`${uid}-${node.id}`} role="option" aria-selected={node.id === value}
                  data-at={node === current} data-node-option={node.id} className="ntc-opt" title={node.name}
                  onClick={() => onPick(node.id)} onPointerMove={() => setAt(order.get(node.id)!)}
                >
                  <NodeFlag node={node} />
                  <span className="ntc-opt__name">{node.name}</span>
                  {used > 0 && <span className="ntc-opt__use">{used} 个在用</span>}
                  <Latency node={node} />
                  <span className="ntc-opt__check">{node.id === value && <Icon name="check" size={14} />}</span>
                </div>
              );
            })}
          </div>
        ))}
        {!groups.length && !(withDirect && query.trim()) && <p className="ntc-pick__none">{nodes.length ? '没有匹配的节点' : '还没有节点'}</p>}
      </div>
      {linkedHint && <p className="ntc-pick__hint"><Icon name="link" size={13} />{linkedHint}</p>}
      {(onAdd || allowNone) && (
        <div className="ntc-pick__foot">
          {onAdd ? <Button variant="ghost" onClick={onAdd}><Icon name="plus" size={14} />添加节点</Button> : <span />}
          {allowNone && <Button variant="ghost" onClick={() => onPick(null)}>{noneLabel}</Button>}
        </div>
      )}
    </div>
  );
}

/** 竖屏的底部抽屉 */
function Sheet({ label, container, onCloseAutoFocus, children }: {
  label: string; container?: HTMLElement | null; onCloseAutoFocus?: (e: Event) => void; children: ReactNode;
}) {
  return (
    <RadixDialog.Portal container={container}>
      <RadixDialog.Overlay className="ntc-sheet__scrim" />
      <RadixDialog.Content
        className="ntc-sheet" aria-describedby={undefined}
        onOpenAutoFocus={e => e.preventDefault()} onCloseAutoFocus={onCloseAutoFocus}
      >
        <RadixLayer />
        <span className="ntc-sheet__grab" aria-hidden="true" />
        <header className="ntc-sheet__head">
          <RadixDialog.Title className="ntc-sheet__title">{label}</RadixDialog.Title>
          <RadixDialog.Close asChild><IconButton aria-label="关闭"><Icon name="close" size={14} /></IconButton></RadixDialog.Close>
        </header>
        {children}
      </RadixDialog.Content>
    </RadixDialog.Portal>
  );
}

/** 弹在任意元素旁边的选择面板，位置规则和竖屏形态与 NodePicker 一致。 */
export function AnchorPanel({ anchor, label, onClose, children }: {
  anchor: HTMLElement; label: string; onClose: () => void; children: ReactNode;
}) {
  const compact = useCompact();
  const anchorRef = useRef(anchor);
  anchorRef.current = anchor;
  const change = (open: boolean) => { if (!open) onClose(); };
  const back = (e: Event) => {
    e.preventDefault();
    if (anchorRef.current.isConnected) anchorRef.current.focus({ preventScroll: true });
  };
  if (compact) {
    return <RadixDialog.Root open onOpenChange={change}><Sheet label={label} onCloseAutoFocus={back}>{children}</Sheet></RadixDialog.Root>;
  }
  return (
    <Popover open onOpenChange={change}>
      <PopoverAnchor virtualRef={anchorRef} />
      <PopoverContent className="ntc-pop" align="start" aria-label={label} onCloseAutoFocus={back}>{children}</PopoverContent>
    </Popover>
  );
}

export interface Choice {
  key: string;
  label: string;
  desc?: string;
  pressed?: boolean;
  onSelect: () => void;
}

export function ChoiceList({ title, choices, empty, hint, foot }: { title: string; choices: Choice[]; empty?: string; hint?: string; foot?: ReactNode }) {
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const list = listRef.current;
    (list?.querySelector<HTMLElement>('[aria-pressed="true"]') ?? list?.querySelector<HTMLElement>('button'))?.focus({ preventScroll: true });
  }, []);
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const all = [...listRef.current?.querySelectorAll<HTMLElement>('button') ?? []];
    if (!all.length) return;
    e.preventDefault();
    all[(all.indexOf(document.activeElement as HTMLElement) + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length]?.focus();
  };
  return (
    <div className="ntc-pick">
      <div className="ntc-pick__list" ref={listRef} role="group" aria-label={title} onKeyDown={onKeyDown}>
        <div className="ntc-pick__label ntc-pick__title" aria-hidden="true">{title}</div>
        {choices.map(choice => (
          <button type="button" key={choice.key} data-choice={choice.key} className="ntc-opt ntc-choice" aria-pressed={!!choice.pressed} onClick={choice.onSelect}>
            <span className="ntc-opt__name">{choice.label}</span>
            {choice.desc && <span className="ntc-opt__use">{choice.desc}</span>}
            <span className="ntc-opt__check">{choice.pressed && <Icon name="check" size={14} />}</span>
          </button>
        ))}
        {!choices.length && empty && <p className="ntc-pick__none">{empty}</p>}
      </div>
      {hint && <p className="ntc-pick__hint">{hint}</p>}
      {foot && <div className="ntc-pick__foot">{foot}</div>}
    </div>
  );
}

export function NodePicker(props: NodePickerProps) {
  const { nodes, value, label, placeholder = '选择节点', disabled, disabledReason, noneLabel, container, direct, onPick, onAdd } = props;
  const compact = useCompact();
  const [open, setOpen] = useState(false);
  const node = value ? nodes.find(n => n.id === value) : undefined;
  const triggerRef = useRef<HTMLButtonElement>(null);
  // 点空白关闭时 Radix 不还焦点，这里统一还给选择框
  const back = (e: Event) => {
    e.preventDefault();
    triggerRef.current?.focus({ preventScroll: true });
  };
  const text = node?.name ?? (direct?.active ? DIRECT_TEXT : value === null ? noneLabel : undefined) ?? placeholder;
  const trigger = (
    <button
      ref={triggerRef} type="button" className={`ntc-select${node || direct?.active || value === null ? '' : ' is-empty'}`} disabled={disabled}
      aria-label={`${label}：${text}`} title={disabled ? disabledReason : node?.name}
    >
      {node ? <NodeFlag node={node} />
        : direct?.active ? <span className="ntc-flag ntc-flag--globe" aria-hidden="true"><Icon name="terminal" size={15} /></span>
          : <span className="ntc-flag ntc-flag--none" aria-hidden="true" />}
      <span className="ntc-select__name">{text}</span>
      {node && <Latency node={node} />}
      <Icon name="chevron-down" size={14} />
    </button>
  );
  const list = (
    <NodeList
      {...props}
      onPick={id => { setOpen(false); onPick(id); }}
      direct={direct && { ...direct, onPick: () => { setOpen(false); direct.onPick(); } }}
      onAdd={onAdd && (() => { setOpen(false); onAdd(); })}
    />
  );
  if (compact) {
    return (
      <RadixDialog.Root open={open} onOpenChange={setOpen}>
        <RadixDialog.Trigger asChild>{trigger}</RadixDialog.Trigger>
        <Sheet label={label} container={container?.current} onCloseAutoFocus={back}>{list}</Sheet>
      </RadixDialog.Root>
    );
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent className="ntc-pop" align="start" container={container?.current} onCloseAutoFocus={back}>{list}</PopoverContent>
    </Popover>
  );
}
