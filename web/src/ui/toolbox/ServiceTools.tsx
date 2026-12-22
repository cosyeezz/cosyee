import { createContext, lazy, Suspense, useCallback, useEffect, useState } from 'react';
import type { OptionalTool } from '../../core/toolbox/prefs';
import { Dialog } from '../kit/Dialog';
import { ErrorBoundary } from '../kit/ErrorBoundary';
import './ServiceTools.css';

const Usage = lazy(async () => {
  const [{ UsageView }, { httpPort }] = await Promise.all([import('../../usageService/UsageView'), import('../../usageService/httpPort')]);
  return { default: ({ account, session }: { account: string; session?: string }) =>
    <UsageView port={httpPort} entry={{ machine: 'local', account, session }} /> };
});
const Health = lazy(() => import('../observability/HealthPanel'));

export const OpenUsage = createContext<((account?: string) => void) | undefined>(undefined);

function useEnabled(path: string, ready: boolean) {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    if (!ready) { setEnabled(false); return; }
    const controller = new AbortController();
    fetch(`/api/${path}/status`, { signal: controller.signal, cache: 'no-store' })
      .then(response => response.ok ? response.json() : null)
      .then(status => { if (!controller.signal.aborted) setEnabled(status?.enabled === true); })
      .catch(() => { if (!controller.signal.aborted) setEnabled(false); });
    return () => controller.abort();
  }, [path, ready]);
  return ready && enabled;
}

export function useServiceTools(ready: boolean) {
  const usage = useEnabled('usage-v2', ready);
  const health = useEnabled('observability', ready);
  const [panel, setPanel] = useState<{ id: OptionalTool; account?: string }>();
  const openUsage = useCallback((account?: string) => setPanel({ id: 'usage', account }), []);
  const toggle = useCallback((id: OptionalTool) => setPanel(old => old?.id === id ? undefined : { id }), []);
  const close = useCallback(() => setPanel(undefined), []);
  return { usage, health, panel: (panel?.id === 'usage' ? usage : health) ? panel : undefined,
    openUsage: usage ? openUsage : undefined, toggle, close };
}

export function ServiceDialog({ id, account, session, close }: {
  id: OptionalTool; account?: string | null; session?: string | null; close(): void;
}) {
  return <Dialog title={id === 'usage' ? '新用量明细' : '系统健康'} size="xl" dismiss="outside"
    scrimClassName="cz-service-scrim" onClose={close}>
    <ErrorBoundary resetKey={id} fallback={() => <p role="alert">面板加载失败，请刷新后重试。</p>}>
    <Suspense fallback={<p role="status">正在加载…</p>}>
      {id === 'health' ? <Health /> : <>
        <p className="cz-service-note">镜像数据，金额按新估价计算，以旧用量为准</p>
        {account ? <Usage account={account} session={session || undefined} /> :
          <p role="status">没有可用账号，请先在总用量中选择账号，或打开已绑定账号的会话。</p>}
      </>}
    </Suspense>
    </ErrorBoundary>
  </Dialog>;
}
