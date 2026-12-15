// 主窗口侧的通用面板独立窗口协调 Hook：维护 BroadcastChannel 心跳存活态、响应 dock/close、封装打开/弹出/发消息。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVisibleInterval } from '../../core/visibility';
import { openInPanel } from '../browser/links';
import {
  ALIVE_MS,
  closePanelWindow,
  hasPanelWindowBridge,
  openPanelWindow,
  openPanelWindowChannel,
  parsePanelWindowMessage,
  setPopoutPref,
  type PanelWindowOptions,
} from './popout';
import { panelWindowDefaultOpts } from './registry';

export interface UsePanelWindowChannelOptions {
  /** 独立窗口点「放回应用内」时调用（调用方打开内嵌面板） */
  onDock: () => void;
  onTab?: (tab: string) => void;
}

export function usePanelWindowChannel(name: string, { onDock, onTab }: UsePanelWindowChannelOptions) {
  const hasBridge = useMemo(hasPanelWindowBridge, []);
  const [seen, setSeen] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const popped = seen > 0 && now - seen < ALIVE_MS;
  const poppedRef = useRef(false);
  poppedRef.current = popped;
  const chRef = useRef<BroadcastChannel | null>(null);
  const pending = useRef<unknown>(undefined);
  const onTabRef = useRef(onTab);
  onTabRef.current = onTab;
  const onDockRef = useRef(onDock);
  onDockRef.current = onDock;

  useVisibleInterval(() => setNow(Date.now()), 1000, popped);

  useEffect(() => {
    if (!hasBridge) return;
    const ch = openPanelWindowChannel(name);
    if (!ch) return;
    chRef.current = ch;
    const onMessage = (e: MessageEvent) => {
      const m = parsePanelWindowMessage(e.data);
      if (!m) return;
      if (m.type === 'hello') {
        ch.postMessage({ type: 'pong' });
        if (pending.current !== undefined) {
          ch.postMessage({ type: 'open', payload: pending.current });
          pending.current = undefined;
        } else if (typeof m.tab === 'string') {
          onTabRef.current?.(m.tab);
        }
        const t = Date.now();
        setNow(t);
        setSeen(t);
      } else if (m.type === 'bye') {
        setSeen(0);
      } else if (m.type === 'open-browser') {
        openInPanel(m.url, m.profile);
      } else if (m.type === 'dock') {
        ch.postMessage({ type: 'ack', id: m.id, ok: true });
        setPopoutPref(name, false);
        setSeen(0);
        onDockRef.current();
        closePanelWindow(name).catch((err: unknown) => console.warn(`关闭面板独立窗口(${name})失败`, err));
      } else if (m.type === 'close') {
        // 独立窗口点关闭不改偏好，下次仍按独立窗口打开
        ch.postMessage({ type: 'ack', id: m.id, ok: true });
        setSeen(0);
        closePanelWindow(name).catch((err: unknown) => console.warn(`关闭面板独立窗口(${name})失败`, err));
      }
    };
    const hostBye = () => ch.postMessage({ type: 'host-bye' });
    ch.addEventListener('message', onMessage);
    window.addEventListener('pagehide', hostBye);
    ch.postMessage({ type: 'ping' });
    return () => {
      window.removeEventListener('pagehide', hostBye);
      ch.removeEventListener('message', onMessage);
      hostBye();
      ch.close();
      if (chRef.current === ch) chRef.current = null;
    };
  }, [hasBridge, name]);

  const sendOpen = useCallback((payload?: unknown) => {
    chRef.current?.postMessage(payload === undefined ? { type: 'open' } : { type: 'open', payload });
  }, []);

  const open = useCallback(
    async (opts?: PanelWindowOptions, payload?: unknown): Promise<boolean> => {
      if (!hasBridge) return false;
      // 新窗口要等监听就绪，已存在的窗口收到 ping 后也会立即回复 hello。
      pending.current = payload;
      chRef.current?.postMessage({ type: 'ping' });
      const t = Date.now();
      setNow(t);
      setSeen(t);
      try {
        await openPanelWindow(name, panelWindowDefaultOpts(name, opts));
        return true;
      } catch (e: unknown) {
        pending.current = undefined;
        setSeen(0);
        console.warn(`打开面板独立窗口(${name})失败`, e);
        return false;
      }
    },
    [hasBridge, name],
  );

  const popout = useCallback(
    (opts?: PanelWindowOptions, payload?: unknown): Promise<boolean> => {
      if (!hasBridge) return Promise.resolve(false);
      setPopoutPref(name, true);
      return open(opts, payload);
    },
    [hasBridge, name, open],
  );

  const close = useCallback(() => {
    if (!hasBridge) return;
    pending.current = undefined;
    setSeen(0);
    closePanelWindow(name).catch((e: unknown) => console.warn(`关闭面板独立窗口(${name})失败`, e));
  }, [hasBridge, name]);

  return { hasBridge, popped, poppedRef, open, popout, sendOpen, close };
}
