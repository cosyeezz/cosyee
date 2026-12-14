import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { defaultVaultMemoClient, type VaultMemoClient } from '../../../core/vault/memoClient';
import type { HubTabContext } from '../hub/VaultHub';
import { useDismiss } from '../../sidebar/useDismiss';
import { MemoDetail } from './MemoDetail';
import { MemoList } from './MemoList';
import { TwoFactorTab } from '../../twofa/TwoFactorTab';
import { openVaultDialog } from '../../../core/vault/store';
import { useMemoTab, useMemoPasswords, type MainView } from './useMemoTab';
import type { TwoFaClient } from '../../../core/twofa/store';
import type { TabsWebClient } from './TabsExtensionSection';
import './VaultPanel.css';

const TOAST_MS = 2400;

interface Options {
  client?: VaultMemoClient;
  initialView?: MainView;
  onOpenSync?: () => void;
  devComposeText?: string;
  tabsClient?: TabsWebClient;
}

function useMemoToast() {
  const [toast, setToast] = useState<string | null>(null);
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), TOAST_MS);
    return () => window.clearTimeout(timer);
  }, [toast]);
  return { setToast, notice: toast && <div className="cz-vault-toast" role="status">{toast}</div> };
}

export function MemoTab({ ctx, client = defaultVaultMemoClient, initialView, ...options }: Options & { ctx: HubTabContext }) {
  const { gate, target, consumeTarget, registerActions, closeDrawer } = ctx;
  const { setToast, notice } = useMemoToast();
  const data = useMemoTab({ active: true, type: ctx.tab === 'note' ? 'note' : 'login', client, gate,
    target, consumeTarget, onToast: setToast, initialView });
  const { view, setView } = data;
  const drawer = useRef(closeDrawer);
  drawer.current = closeDrawer;
  useLayoutEffect(() => registerActions({
    primary: () => { setView('compose'); drawer.current(); },
    settings: () => { setView(view === 'settings' ? 'detail' : 'settings'); drawer.current(); },
    settingsOpen: view === 'settings',
  }), [registerActions, view, setView]);
  useDismiss(view !== 'detail' && !(ctx.narrow && ctx.listShown), ctx.primaryRef, () => setView('detail'), { escOnly: true });

  return ctx.panes(
    <MemoList data={data} closeDrawer={closeDrawer} />,
    <>
      <MemoDetail data={data} gate={gate} onOpenSync={openVaultDialog} {...options} />
      {notice}
    </>,
  );
}

export function PreviewOtp({ ctx, client, twofaClient }: { ctx: HubTabContext; client: VaultMemoClient; twofaClient: TwoFaClient }) {
  const { setToast, notice } = useMemoToast();
  const passwords = useMemoPasswords(client, ctx.gate.withUnlock, setToast);
  return <>
    <TwoFactorTab ctx={ctx} client={twofaClient} {...passwords} />
    {notice}
  </>;
}
