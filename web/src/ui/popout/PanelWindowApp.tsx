// 通用面板独立窗口外壳（/?panel=<name>）：统一负责 socket.connect 只连一次守卫、窗口标题、
// BroadcastChannel 心跳 / open(payload) / dock / close，并按注册表渲染具体面板。
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { socket } from '../../core/api';
import { startVisibleInterval } from '../../core/visibility';
import { BROWSER_OPEN_EVENT, type BrowserOpenDetail } from '../browser/links';
import {
  ALIVE_MS,
  HELLO_MS,
  openPanelWindowChannel,
  panelWindowUrl,
  parsePanelWindowMessage,
  requestPanelWindow,
  setPopoutPref,
} from './popout';
import { getPanelWindowEntry, type PanelWindowOpenEvent } from './registry';

let socketStarted = false;
function startSocket() {
  if (socketStarted) return;
  socketStarted = true;
  socket.connect();
}

export function PanelWindowApp({ name }: { name: string }) {
  const [initialSearch] = useState(() => location.search);
  const entry = getPanelWindowEntry(name);
  const [openEvent, setOpenEvent] = useState<PanelWindowOpenEvent | null>(null);
  const tabRef = useRef<string>();
  const onTabChange = useCallback((tab: string) => {
    tabRef.current = tab;
    chRef.current?.postMessage({ type: 'hello', tab });
  }, []);
  const chRef = useRef<BroadcastChannel | null>(null);
  const mainSeenRef = useRef(0);

  useEffect(() => {
    if (!entry) return;
    startSocket();
    document.title = entry.title;
    // 额外查询参数仅用于首次打开，清理后刷新窗口不会重复跳回旧目标
    const clean = panelWindowUrl(name);
    if (location.href !== clean) history.replaceState(history.state, '', clean);
  }, [entry, name]);

  useEffect(() => {
    if (!entry) return;
    const ch = openPanelWindowChannel(name);
    if (!ch) return;
    chRef.current = ch;
    mainSeenRef.current = 0;
    const hello = () => ch.postMessage({ type: 'hello', tab: tabRef.current });
    const onMessage = (e: MessageEvent) => {
      const m = parsePanelWindowMessage(e.data);
      if (!m) return;
      if (m.type === 'host-bye') {
        mainSeenRef.current = 0;
        return;
      }
      if (m.type === 'ping' || m.type === 'pong' || m.type === 'open' || m.type === 'ack') {
        mainSeenRef.current = Date.now();
      }
      if (m.type === 'ping') hello();
      else if (m.type === 'open') {
        setOpenEvent((prev) => ({ payload: m.payload, seq: (prev?.seq ?? 0) + 1 }));
      }
    };
    const onBrowserOpen = (e: Event) => {
      if (e.defaultPrevented) return;
      const { url, profile } = (e as CustomEvent<Partial<BrowserOpenDetail> | null>).detail ?? {};
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return;
      if (!mainSeenRef.current || Date.now() - mainSeenRef.current >= ALIVE_MS) return;
      e.preventDefault();
      ch.postMessage(typeof profile === 'string' && profile ? { type: 'open-browser', url, profile } : { type: 'open-browser', url });
    };
    const bye = () => ch.postMessage({ type: 'bye' });
    ch.addEventListener('message', onMessage);
    window.addEventListener(BROWSER_OPEN_EVENT, onBrowserOpen);
    window.addEventListener('pagehide', bye);
    hello();
    const stopHello = startVisibleInterval(hello, HELLO_MS);
    return () => {
      stopHello();
      window.removeEventListener('pagehide', bye);
      window.removeEventListener(BROWSER_OPEN_EVENT, onBrowserOpen);
      ch.removeEventListener('message', onMessage);
      bye();
      ch.close();
      if (chRef.current === ch) chRef.current = null;
      mainSeenRef.current = 0;
    };
  }, [entry, name]);

  const onDock = useCallback(() => {
    void (async () => {
      const ch = chRef.current;
      if (ch && (await requestPanelWindow(ch, { type: 'dock' }))) return;
      // 主窗口未响应：兜底恢复内嵌偏好并尝试关闭本窗口
      setPopoutPref(name, false);
      window.close();
    })();
  }, [name]);

  const onClose = useCallback(() => {
    void (async () => {
      const ch = chRef.current;
      if (ch && (await requestPanelWindow(ch, { type: 'close' }))) return;
      window.close();
    })();
  }, []);

  if (!entry) {
    return (
      <div className="ui-crash" role="alert">
        <p className="ui-crash__title">未知的独立窗口：{name}</p>
      </div>
    );
  }

  const Panel = entry.component;
  return (
    <Suspense fallback={null}>
      <Panel onTabChange={onTabChange} initialSearch={initialSearch} openEvent={openEvent} onDock={onDock} onClose={onClose} />
    </Suspense>
  );
}
