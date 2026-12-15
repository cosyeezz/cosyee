import { useEffect, useRef, useState } from 'react';
import type { BrowserProfileTabs } from '@cosyee/shared';
import { api } from '../../core/api';
import { useDismiss } from '../sidebar/useDismiss';
import { Icon } from '../icons/Icon';
import './ProfileMenu.css';

export function ProfileMenu({ onClose, onSelect }: {
  onClose: () => void;
  onSelect: (id: string, targetId?: string) => Promise<void>;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [profiles, setProfiles] = useState<BrowserProfileTabs[]>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  useDismiss(true, ref, onClose, { ignore: '[data-browser-trigger]' });
  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    const load = async () => {
      try {
        const result = await api.browserProfileTabs();
        if (disposed) return;
        setProfiles(result.profiles);
        timer = window.setTimeout(load, 3000);
      } catch {
        if (disposed) return;
        setProfiles(undefined);
        setError('无法读取页签，请确认隐私面板已解锁');
        try {
          const status = await api.browserStatus();
          if (!disposed) setProfiles(status.profiles.map(({ id, name, running }) => ({ id, name, running, tabs: [] })));
        } catch { /* 保留重试入口 */ }
      }
    };
    void load();
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [retry]);
  useEffect(() => { ref.current?.focus(); }, []);
  const choose = async (id: string, target?: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await onSelect(id, target);
      onClose();
    } catch {
      setBusy(false);
      setError(target ? '无法打开该页签，请刷新列表后重新选择' : '无法打开该身份，请重新选择');
      setRetry(n => n + 1);
    }
  };
  const anchor = document.querySelector('[data-browser-trigger]')?.getBoundingClientRect();
  const top = anchor?.height && anchor.bottom < window.innerHeight / 2 ? anchor.bottom + 6 : 48;
  return <div ref={ref} tabIndex={-1} role="dialog" aria-label="选择浏览器身份" className="cz-profile-menu"
    style={{ top, maxHeight: `min(72vh, calc(100vh - ${top + 8}px))`, right: Math.max(8, Math.min(window.innerWidth - 340, anchor?.width ? window.innerWidth - anchor.right : 12)) }}>
    <header>浏览器身份<button aria-label="关闭身份菜单" onClick={onClose}><Icon name="close" size={14} /></button></header>
    {error && <p role="alert">{error} <button onClick={() => { setError(''); setRetry(n => n + 1); }}>刷新列表</button></p>}
    {!profiles && !error && <p>正在读取页签…</p>}
    {profiles?.map(p => <section key={p.id}>
      <button className="cz-profile-choice" disabled={busy} onClick={() => void choose(p.id)}>
        <i data-running={p.running} /><strong>{p.name}</strong><small>{p.running ? (error ? '运行中' : p.tabs.length + ' 个页签') : '已关闭'}</small>
      </button>
      {p.tabs.map(t => <button className="cz-profile-tab" key={t.targetId} title={t.title || t.url}
        aria-current={t.active} disabled={busy} onClick={() => void choose(p.id, t.targetId)}>
        <Icon name="globe" size={13} /><span>{t.title || (t.url === 'about:blank' ? '新标签页' : t.url)}</span>
        {t.active && <small>当前</small>}
      </button>)}
    </section>)}
  </div>;
}
