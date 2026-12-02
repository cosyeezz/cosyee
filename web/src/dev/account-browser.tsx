// 登录对话框 + 内置浏览器面板联调页：http://127.0.0.1:5173/?dev=account-browser&dlg=kiro
// 账号部分复用 account 调试页（含假 api）；面板按 MainApp 的方式接 cosyee:browser-open 事件打开。
import { useEffect, useState } from 'react';
import '../ui/browser/BrowserPanel.css';
import { BrowserPanel } from '../ui/browser/BrowserPanel';
import { BROWSER_OPEN_EVENT, type BrowserLink, type BrowserOpenDetail } from '../ui/browser/links';
import AccountDev from './account';

export default function AccountBrowserDev() {
  const [link, setLink] = useState<BrowserLink | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const on = (e: Event) => {
      const { url } = (e as CustomEvent<BrowserOpenDetail>).detail;
      e.preventDefault();
      setLink((l) => ({ url, seq: (l?.seq ?? 0) + 1 }));
      setOpen(true);
    };
    window.addEventListener(BROWSER_OPEN_EVENT, on);
    return () => window.removeEventListener(BROWSER_OPEN_EVENT, on);
  }, []);
  return (
    <>
      <AccountDev />
      {open && <BrowserPanel onClose={() => setOpen(false)} onPick={() => true} link={link} />}
    </>
  );
}
