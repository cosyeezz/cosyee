// 代理就绪状态：首次拉 /api/proxy/status，之后以 WS proxy.state 推送为准（新连接时服务端会先下发一次）。
// 代理开启但未就绪时，服务端所有出网请求都在等待，主界面据此锁住输入框。
import { useEffect, useState } from 'react';
import type { ProxyReadiness, ServerMsg } from '@cosyee/shared';
import { api, socket } from '../../core/api';

export interface ProxyReadinessClient {
  status(): Promise<unknown>;
  subscribe(l: (m: ServerMsg) => void): () => void;
}

const defaultClient: ProxyReadinessClient = {
  status: () => api.proxyStatus(),
  subscribe: (l) => socket.on(l),
};

export function isProxyReadiness(v: unknown): v is ProxyReadiness {
  const o = v as ProxyReadiness | null;
  return !!o && typeof o === 'object' && ['off', 'connecting', 'ready', 'failed'].includes(o.state);
}

/** 返回 null 表示还不知道（老服务端或尚未拿到）：按可用处理，不锁界面 */
export function useProxyReadiness(client: ProxyReadinessClient = defaultClient): ProxyReadiness | null {
  const [r, setR] = useState<ProxyReadiness | null>(null);
  useEffect(() => {
    let alive = true;
    let pushed = false;
    const off = client.subscribe((m) => {
      if (m.t !== 'proxy.state' || !isProxyReadiness(m.readiness)) return;
      pushed = true;
      setR(m.readiness);
    });
    client.status().then((s) => {
      const v = (s as { readiness?: unknown } | null)?.readiness;
      if (alive && !pushed && isProxyReadiness(v)) setR(v);
    }, () => { /* 服务端不可达由断线横幅提示 */ });
    return () => { alive = false; off(); };
  }, [client]);
  return r;
}

/** 输入框锁定文案；不需要锁时返回 undefined */
export function proxyLockText(r: ProxyReadiness | null): string | undefined {
  if (r?.state === 'connecting') return '代理连接中…';
  if (r?.state === 'failed') return '代理未就绪，输入已暂停';
  return undefined;
}
