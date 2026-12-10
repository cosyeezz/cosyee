// 保险箱常驻宿主：挂在主界面，负责
// 1) 同步连续失败满 24 小时（status.alert 由 false 变 true）时右下角提示「保险箱同步失败」，可「查看」；
// 2) 渲染保险箱对话框（账户菜单、提示、2FA 卡片通过 openVaultDialog() 打开）。
// 对话框分块按需加载，提示样式沿用 EvolveToast。
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { onOpenVaultDialog, useVaultStatus } from '../../core/vault/store';
import { Icon } from '../icons/Icon';
import '../evolve/EvolveToast.css';
import './VaultNotice.css';

const VaultDialog = lazy(() => import('./VaultDialog').then((m) => ({ default: m.VaultDialog })));

export function VaultHost() {
  const status = useVaultStatus();
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState(false);
  const prevAlert = useRef<boolean | null>(null);

  useEffect(() => onOpenVaultDialog(() => { setNotice(false); setOpen(true); }), []);

  // 只在告警从无到有时提示一次；首次加载就已告警也提示（头像红点常驻，提示可关）
  useEffect(() => {
    if (!status) return;
    const was = prevAlert.current;
    prevAlert.current = status.alert;
    if (status.alert && was !== true) setNotice(true);
    if (!status.alert) setNotice(false);
  }, [status]);

  return (
    <>
      {notice && !open && createPortal(
        <div className="cz-evolve-toast cz-vault-notice" role="alert">
          <span className="cz-evolve-toast__ico cz-vault-notice__ico"><Icon name="lock" size={13} /></span>
          <span className="cz-evolve-toast__text">
            <strong>保险箱同步已连续失败超过 24 小时</strong>
          </span>
          <button type="button" className="cz-evolve-toast__btn" onClick={() => { setNotice(false); setOpen(true); }}>查看</button>
          <button type="button" className="cz-evolve-toast__x" aria-label="关闭提示" title="关闭" onClick={() => setNotice(false)}>
            <Icon name="close" size={12} />
          </button>
        </div>,
        document.body,
      )}
      {open && (
        <Suspense fallback={null}>
          <VaultDialog onClose={() => setOpen(false)} />
        </Suspense>
      )}
    </>
  );
}
