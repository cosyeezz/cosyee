// 收到 Taildrop 文件时的轻提示：服务端广播 { t: 'transfer.changed', received }，右下角弹「收到文件 xx」，
// 「查看」打开文件传输面板；约 8 秒后自己收起。面板开着时不弹（面板里的记录会直接刷新）。
// 常驻挂在主界面（不懒加载），样式沿用 EvolveToast。
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { TransferRecord } from '@cosyee/shared';
import { socket } from '../../core/api';
import { Icon } from '../icons/Icon';
import '../evolve/EvolveToast.css';
import './TransferNotice.css';

const SHOW_MS = 8000;

export interface TransferNoticeProps {
  /** 面板开着时不弹 */
  suppressed: boolean;
  onOpen: () => void;
}

export function TransferNotice({ suppressed, onOpen }: TransferNoticeProps) {
  const [got, setGot] = useState<{ names: string[]; seq: number } | null>(null);
  const suppressedRef = useRef(suppressed);
  suppressedRef.current = suppressed;

  useEffect(
    () =>
      socket.on((m) => {
        const msg = m as { t?: string; received?: TransferRecord };
        if (msg.t !== 'transfer.changed' || !msg.received || suppressedRef.current) return;
        const name = msg.received.name;
        // 短时间内连着收到几个文件时合并成一条
        setGot((g) => ({ names: g ? [...g.names, name] : [name], seq: (g?.seq ?? 0) + 1 }));
      }),
    [],
  );

  useEffect(() => {
    if (!got) return;
    const t = window.setTimeout(() => setGot(null), SHOW_MS);
    return () => window.clearTimeout(t);
  }, [got]);

  useEffect(() => {
    if (suppressed) setGot(null);
  }, [suppressed]);

  if (!got) return null;
  const label = got.names.length === 1 ? got.names[0]! : `${got.names[0]} 等 ${got.names.length} 个文件`;
  return createPortal(
    <div className="cz-evolve-toast cz-ft-notice" role="status">
      <span className="cz-evolve-toast__ico"><Icon name="download" size={14} /></span>
      <span className="cz-evolve-toast__text">
        收到文件 <strong title={got.names.join('\n')}>{label}</strong>
      </span>
      <button type="button" className="cz-evolve-toast__btn" onClick={() => { setGot(null); onOpen(); }}>查看</button>
      <button type="button" className="cz-evolve-toast__x" aria-label="关闭提示" title="关闭" onClick={() => setGot(null)}>
        <Icon name="close" size={12} />
      </button>
    </div>,
    document.body,
  );
}
