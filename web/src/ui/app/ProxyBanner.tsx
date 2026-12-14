// 代理未就绪横幅：代理开启但网关或上游还没就绪时，服务端所有出网请求都在等待，输入框同时锁住。
// 连接中只提示会自动恢复；失败时写明原因并给出「网络 › 代理」页入口。与断线、重启横幅同位，hidden 时让位给它们。
import type { ProxyReadiness, ProxyStatus } from '@cosyee/shared';
import { Button } from '../kit';

/** /api/proxy/status 的返回的形状校验：老服务端或测试桩可能返回别的东西 */
export function isProxyStatus(v: unknown): v is ProxyStatus {
  const o = v as ProxyStatus | null;
  return !!o && typeof o === 'object' && typeof o.mode === 'string' && !!o.health && typeof o.health === 'object';
}

export function proxyDown(st: ProxyStatus | null): boolean {
  return !!st && st.mode !== 'off' && (!!st.gatewayError || st.health.reachable === false);
}

export function ProxyBanner({ readiness, hidden = false, onOpen }: {
  readiness: ProxyReadiness | null;
  hidden?: boolean;
  /** 打开「网络 › 代理」页 */
  onOpen?: () => void;
}) {
  if (hidden || !readiness || (readiness.state !== 'connecting' && readiness.state !== 'failed')) return null;
  const failed = readiness.state === 'failed';
  return (
    <div className="cz-app__notice cz-app__notice--warn cz-app__notice--row" role="status">
      <span>{failed ? `代理未就绪${readiness.error ? `：${readiness.error}` : ''}` : '代理连接中，就绪后自动恢复'}</span>
      {failed && onOpen && <Button size="sm" variant="ghost" onClick={onOpen}>打开代理设置</Button>}
    </div>
  );
}
