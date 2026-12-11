import { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../icons/Icon';
import { useMorph } from '../motion/morph';
import { useDismiss } from '../sidebar/useDismiss';
import { useFocusTrap } from '../sidebar/useFocusTrap';
import { Button } from './Button';
import { IconButton } from './IconButton';
import { useScrollEdges } from './useScrollEdges';

export interface DialogGuard {
  text: string;
  keep: string;
  discard: string;
}

export interface DialogHandle {
  /** 走 guard */
  close(): void;
  /** 跳过 guard，播完收回动画后执行 after，默认 onClose */
  leave(after?: () => void): void;
}

export type DialogSize = 'sm' | 'md' | 'lg' | 'xl';

export interface DialogProps {
  title: ReactNode;
  label?: string;
  size?: DialogSize;
  /** outside = 点外面就关；form = 点外面不关，只认 ✕ / Esc / 取消 */
  dismiss: 'outside' | 'form';
  /** 有值时，关闭前先在底栏原地问一次 */
  guard?: DialogGuard | null;
  /** 用户确认放弃时触发，先于 onClose */
  onDiscard?: () => void;
  busy?: boolean;
  alert?: boolean;
  /** false = 同一个弹窗换了步骤，不重播入场 */
  enter?: boolean;
  onClose(): void;
  children: ReactNode;
  footer?: ReactNode | ((d: DialogHandle) => ReactNode);
  className?: string;
  scrimClassName?: string;
}

export const Dialog = forwardRef<DialogHandle, DialogProps>(function Dialog(
  {
    title,
    label,
    size = 'md',
    dismiss,
    guard,
    onDiscard,
    busy = false,
    alert = false,
    enter = true,
    onClose,
    children,
    footer,
    className,
    scrimClassName,
  },
  ref,
) {
  const scrimRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLElement | null>(null);
  const closedRef = useRef(false);
  const [asking, setAsking] = useState(false);

  const latestRef = useRef({ guard, onDiscard, busy, onClose, asking });
  latestRef.current = { guard, onDiscard, busy, onClose, asking };

  const { requestClose } = useMorph(panelRef, { scrimRef, restoreFocus: true, enter });
  const edges = useScrollEdges(bodyRef);
  useFocusTrap(panelRef);

  const leave = useCallback(
    (after?: () => void) => {
      if (closedRef.current) return;
      closedRef.current = true;
      requestClose(after ?? (() => latestRef.current.onClose()));
    },
    [requestClose],
  );

  const keep = useCallback(() => {
    setAsking(false);
    backRef.current?.focus({ preventScroll: true });
  }, []);

  const close = useCallback(() => {
    const cur = latestRef.current;
    if (cur.busy || closedRef.current) return;
    if (!cur.guard) return leave();
    // 已经在问了：再按一次 Esc / ✕ / 取消 = 回去继续，不误丢内容
    if (cur.asking) return keep();
    backRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setAsking(true);
  }, [leave, keep]);

  const discard = useCallback(() => {
    if (latestRef.current.busy || closedRef.current) return;
    latestRef.current.onDiscard?.();
    leave();
  }, [leave]);

  const handle = useMemo<DialogHandle>(() => ({ close, leave }), [close, leave]);
  useImperativeHandle(ref, () => handle, [handle]);

  useDismiss(true, panelRef, close, { escOnly: true });

  useEffect(() => {
    if (asking) keepRef.current?.focus({ preventScroll: true });
  }, [asking]);
  useEffect(() => {
    if (!guard) setAsking(false);
  }, [guard]);
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel || panel.contains(document.activeElement)) return;
    (panel.querySelector<HTMLElement>('[data-autofocus]') ?? panel).focus({ preventScroll: true });
  }, []);

  const titleId = useId();
  const ariaLabel = label ?? (typeof title === 'string' ? title : undefined);
  const foot = typeof footer === 'function' ? footer(handle) : footer;
  const scrimCls = ['ui-dialog__scrim', 'cz-modal-scrim', scrimClassName ?? ''].filter(Boolean).join(' ');
  const panelCls = ['ui-dialog', `ui-dialog--${size}`, 'cz-modal', className ?? ''].filter(Boolean).join(' ');

  return createPortal(
    <div
      ref={scrimRef}
      className={scrimCls}
      onMouseDown={(e) => {
        if (dismiss === 'outside' && e.target === e.currentTarget) close();
      }}
    >
      <div
        ref={panelRef}
        className={panelCls}
        role={alert ? 'alertdialog' : 'dialog'}
        aria-modal="true"
        aria-label={ariaLabel}
        aria-labelledby={ariaLabel ? undefined : titleId}
        tabIndex={-1}
      >
        <header className={`ui-dialog__head${edges.top ? ' is-scrolled' : ''}`}>
          <h2 className="ui-dialog__title" id={ariaLabel ? undefined : titleId}>{title}</h2>
          <IconButton className="ui-dialog__x" aria-label="关闭" title="关闭（Esc）" disabled={busy} onClick={close}>
            <Icon name="close" size={14} />
          </IconButton>
        </header>
        <div ref={bodyRef} className="ui-dialog__body">{children}</div>
        {asking && guard ? (
          <footer className={`ui-dialog__foot ui-dialog__foot--ask${edges.bottom ? ' is-scrolled' : ''}`} role="alert">
            <span className="ui-dialog__ask">{guard.text}</span>
            <Button variant="danger" disabled={busy} onClick={discard}>{guard.discard}</Button>
            <Button ref={keepRef} onClick={keep}>{guard.keep}</Button>
          </footer>
        ) : (
          foot && <footer className={`ui-dialog__foot${edges.bottom ? ' is-scrolled' : ''}`}>{foot}</footer>
        )}
      </div>
    </div>,
    document.body,
  );
});
