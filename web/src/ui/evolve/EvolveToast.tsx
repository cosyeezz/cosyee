// 「某个内置对象该优化了」的轻提示：右下角一条小胶囊，「查看」打开面板并定位到该对象，「发起优化」预填不带对象的
// /cosyee:evolve（整理全部）；约 8 秒后自己收起。
// 项目没有全局 toast，这里自带一个（计时方式参考二步验证面板的 flashToast）。
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { EvolveTarget } from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import './EvolveToast.css';

const SHOW_MS = 8000;
const LEAVE_MS = 200;

export interface EvolveToastProps {
  /** 要提示的对象；null 不显示。序号变化（同一对象再次触发）会重新弹一次 */
  toast: { target: EvolveTarget; seq: number } | null;
  label: string;
  /** 面板正开着时不弹 */
  suppressed?: boolean;
  /** 查看：打开面板并定位到该对象 */
  onOpen: (target: EvolveTarget) => void;
  /** 发起优化：新建会话并预填不带对象的 /cosyee:evolve（调用方负责） */
  onLaunch: () => void;
  onDismiss: () => void;
}

export function EvolveToast({ toast, label, suppressed, onOpen, onLaunch, onDismiss }: EvolveToastProps) {
  const [leaving, setLeaving] = useState(false);
  const timer = useRef<number>(0);
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  const shown = !!toast && !suppressed;

  const leave = () => {
    window.clearTimeout(timer.current);
    setLeaving(true);
    timer.current = window.setTimeout(() => {
      setLeaving(false);
      dismissRef.current();
    }, LEAVE_MS);
  };

  useEffect(() => {
    if (!shown) return;
    setLeaving(false);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      setLeaving(true);
      timer.current = window.setTimeout(() => {
        setLeaving(false);
        dismissRef.current();
      }, LEAVE_MS);
    }, SHOW_MS);
    return () => window.clearTimeout(timer.current);
  }, [shown, toast?.seq]);

  // 面板打开时提示自然作废
  useEffect(() => {
    if (suppressed && toast) dismissRef.current();
  }, [suppressed, toast]);

  if (!shown || !toast) return null;
  return createPortal(
    <div className={`cz-evolve-toast${leaving ? ' is-leaving' : ''}`} role="status" key={toast.seq}>
      <span className="cz-evolve-toast__ico"><Icon name="wand" size={14} /></span>
      <span className="cz-evolve-toast__text">
        <strong title={label}>{label}</strong> 积累了较多问题，可以优化了
      </span>
      <button type="button" className="cz-evolve-toast__btn" onClick={() => onOpen(toast.target)}>查看</button>
      <button type="button" className="cz-evolve-toast__btn is-primary" onClick={() => { onLaunch(); leave(); }}>发起优化</button>
      <button type="button" className="cz-evolve-toast__x" aria-label="关闭提示" title="关闭" onClick={leave}>
        <Icon name="close" size={12} />
      </button>
    </div>,
    document.body,
  );
}
