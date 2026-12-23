import { useCallback, useRef, useState } from 'react';

/**
 * 会话面板 MCP 列表的刷新标量：只在本会话的运行状态、MCP 状态变化，或 touch 报告配置更新、手动刷新时改变。
 * 普通渲染和流式输出得到同一个值，不会触发请求。
 */
export function useMcpRefreshKey(sessionId: string | null | undefined, running: boolean,
  servers?: readonly { name: string; status: string }[]) {
  const [touched, setTouched] = useState<{ id: string; n: number }>();
  const current = useRef(sessionId);
  current.current = sessionId;
  /** 传发起操作时的会话 id；期间切走了就忽略，切回时会重新读取 */
  const touch = useCallback((id: string) => {
    if (id === current.current) setTouched((old) => ({ id, n: old?.id === id ? old.n + 1 : 1 }));
  }, []);
  const key = JSON.stringify([running, touched && touched.id === sessionId ? touched.n : 0,
    servers?.map((s) => [s.name, s.status]) ?? []]);
  return { key, touch };
}
