// 应用代理不可达横幅：代理开着而上游连不上时，服务端网关拒绝转发（断网保护），这里提示用户。
// 每 15 秒拉一次 /api/proxy/status（仅页面可见时）；与断线、重启横幅同位，hidden 时让位给它们。
import { useState } from 'react';
import type { ProxyStatus } from '@cosyee/shared';
import { api } from '../../core/api';
import { useVisibleInterval } from '../../core/visibility';

const POLL_MS = 15_000;

/** /api/proxy/status 的返回的形状校验：老服务端或测试桩可能返回别的东西 */
export function isProxyStatus(v: unknown): v is ProxyStatus {
  const o = v as ProxyStatus | null;
  return !!o && typeof o === 'object' && typeof o.mode === 'string' && !!o.health && typeof o.health === 'object';
}

export function proxyDown(st: ProxyStatus | null): boolean {
  return !!st && st.mode !== 'off' && (!!st.gatewayError || st.health.reachable === false);
}

export function ProxyBanner({ hidden = false }: { hidden?: boolean }) {
  const [st, setSt] = useState<ProxyStatus | null>(null);
  useVisibleInterval(() => {
    api.proxyStatus().then((r) => setSt(isProxyStatus(r) ? r : null), () => { /* 服务端不可达由断线横幅提示 */ });
  }, POLL_MS, true, { immediate: true });

  if (hidden || !proxyDown(st)) return null;
  const why = st!.health.error ? `：${st!.health.error}` : '';
  return (
    <div className="cz-app__notice cz-app__notice--warn" role="status" title={st!.health.upstream ?? undefined}>
      {st!.gatewayError ? '网关未启动，已阻断全部非直连列表请求' : '代理不可达，服务端已断网保护'}{why}
    </div>
  );
}
