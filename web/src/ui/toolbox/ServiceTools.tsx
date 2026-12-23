import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useMemo, useState } from 'react';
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

/** init：初始化失败，没有数据可看；runtime：运行中出错，已有数据仍可查 */
type Failure = 'init' | 'runtime';
type UsageEntry = ((account?: string) => void) & { failure?: Failure; official?: boolean };
export const OpenUsage = createContext<UsageEntry | undefined>(undefined);

function useEnabled(path: string, ready: boolean) {
  const [status, setStatus] = useState<{ enabled: boolean; failure?: Failure; official: boolean }>();
  useEffect(() => {
    if (!ready) { setStatus(undefined); return; }
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    async function check() {
      try {
        const response = await fetch(`/api/${path}/status`, { signal, cache: 'no-store' });
        if (response.status >= 500) throw Error();
        const result = response.ok ? await response.json() : null;
        if (!signal.aborted) setStatus({
          enabled: result?.enabled === true,
          official: result?.official === true,
          failure: result?.failure ? result.failure === '初始化失败' ? 'init' : 'runtime' : undefined,
        });
      } catch {
        if (!signal.aborted) timer = window.setTimeout(check, 30000);
      }
    }
    void check();
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [path, ready]);
  return ready ? status : undefined;
}

export function useServiceTools(ready: boolean) {
  const { enabled: usage = false, failure, official } = useEnabled('usage-v2', ready) ?? {};
  const health = useEnabled('observability', ready)?.enabled ?? false;
  const [panel, setPanel] = useState<{ id: OptionalTool; account?: string }>();
  // 复用入口上下文传递失败标记，不缓存诊断文本或为弹窗重复探测。
  const openUsage = useMemo(() => Object.assign((account?: string) => setPanel({ id: 'usage', account }), { failure, official }), [failure, official]);
  const toggle = useCallback((id: OptionalTool) => setPanel(old => old?.id === id ? undefined : { id }), []);
  const close = useCallback(() => setPanel(undefined), []);
  return { usage, health, panel: (panel?.id === 'usage' ? usage : health) ? panel : undefined,
    openUsage: usage ? openUsage : undefined, toggle, close };
}

export function ServiceDialog({ id, account, session, close }: {
  id: OptionalTool; account?: string | null; session?: string | null; close(): void;
}) {
  const { failure, official } = useContext(OpenUsage) ?? {};
  return <Dialog title={id === 'usage' ? '新用量明细' : '系统健康'} size="xl" dismiss="outside"
    scrimClassName="cz-service-scrim" onClose={close}>
    <ErrorBoundary resetKey={id} fallback={() => <p role="alert">面板加载失败，请刷新后重试。</p>}>
    <Suspense fallback={<p role="status">正在加载…</p>}>
      {id === 'health' ? <Health /> : <>
        <p className="cz-service-note">{official ? '总用量和明细均以新账本为准' : '对账期间，金额按新估价计算，以旧用量为准'}</p>
        {failure === 'runtime' && <p className="cz-service-note" role="status">用量服务出现过异常，数据可能不完整</p>}
        {failure === 'init' ? <p role="alert">用量服务初始化失败</p> : account ? <Usage account={account} session={session || undefined} /> :
          <p role="status">没有可用账号，请先在总用量中选择账号，或打开已绑定账号的会话。</p>}
      </>}
    </Suspense>
    </ErrorBoundary>
  </Dialog>;
}
