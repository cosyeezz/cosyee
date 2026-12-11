// 保险箱常驻宿主：挂在主界面，负责
// 1) 同步连续失败满 24 小时时右下角提示「保险箱同步失败」，可「查看」——只响应服务端的一次性 notify 事件，刷新不重弹；
// 2) 渲染保险箱对话框（账户菜单、提示、2FA 卡片通过 openVaultDialog() 打开）。
// 对话框分块按需加载，提示样式沿用 EvolveToast。
import { lazy, Suspense, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { onOpenVaultDialog, onVaultAlertNotify, useVaultStatus } from '../../core/vault/store';
import { Icon } from '../icons/Icon';
import '../evolve/EvolveToast.css';
import './VaultNotice.css';

const VaultDialog = lazy(() => import('./VaultDialog').then((m) => ({ default: m.VaultDialog })));

export function VaultHost() {
  const status = useVaultStatus();
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState(false);

  useEffect(() => onOpenVaultDialog(() => { setNotice(false); setOpen(true); }), []);
  useEffect(() => onVaultAlertNotify(() => setNotice(true)), []);

  // 恢复同步后收起提示（头像红点按 status.alert 常驻，不依赖这条提示）
  useEffect(() => {
    if (status && !status.alert) setNotice(false);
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
