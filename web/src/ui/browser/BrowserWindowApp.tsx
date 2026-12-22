// 内置浏览器的独立窗口页面（/?browser=1，由桌面壳打开，见 popout.ts）：只有浏览器面板，铺满窗口。
// 抓到的元素、「停靠回主窗口」都经 BroadcastChannel 交给主窗口；主窗口转来的链接在这里打开。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { BrowserPickResult } from '@cosyee/shared';
import { api } from '../../core/api';
import { startVisibleInterval } from '../../core/visibility';
import { BrowserPanel } from './BrowserPanel';
import type { BrowserLink } from './links';
import { type BrowserFocus, HELLO_MS, openChannel, parseMessage, popoutInitialLink, popoutUrl, request } from './popout';

export function BrowserWindowApp() {
  const [focus, setFocus] = useState<BrowserFocus>();
  const [link, setLink] = useState<BrowserLink | null>(() => {
    const u = popoutInitialLink();
    return u ? { url: u, profile: new URLSearchParams(location.search).get('profile') ?? undefined, seq: 1 } : null;
  });
  const chRef = useRef<BroadcastChannel | null>(null);
  // 远程状态未确认前为 null：独立窗口先走状态流，避免瞬时以 full 连接触发主机 screencast
  const [remote, setRemote] = useState<boolean | null>(null);
  useEffect(() => {
    api.bootstrap().then((b) => setRemote(!!b.remote), () => setRemote(false));
  }, []);

  useEffect(() => {
    document.title = '内置浏览器 · Cosyee';
    // 初始网址只打开一次：刷新窗口时不再跳回去
    if (popoutInitialLink()) history.replaceState(history.state, '', popoutUrl(null));
  }, []);

  useEffect(() => {
    const ch = openChannel();
    if (!ch) return;
    chRef.current = ch;
    const hello = () => ch.postMessage({ type: 'hello' });
    const onMessage = (e: MessageEvent) => {
      const m = parseMessage(e.data);
      if (m?.type === 'ping') hello();
      else if (m?.type === 'focus') setFocus((f) => ({ ...m, seq: (f?.seq ?? 0) + 1 }));
      else if (m?.type === 'link') setLink((l) => ({ url: m.url, profile: m.profile, seq: (l?.seq ?? 0) + 1 }));
    };
    const login = (e: Event) => ch.postMessage({ type: 'login', id: (e as CustomEvent).detail?.id });
    window.addEventListener('cosyee:login', login);
    const bye = () => ch.postMessage({ type: 'bye' });
    ch.addEventListener('message', onMessage);
    window.addEventListener('pagehide', bye);
    hello();
    const stopHello = startVisibleInterval(hello, HELLO_MS);
    return () => {
      stopHello();
      window.removeEventListener('cosyee:login', login);
      window.removeEventListener('pagehide', bye);
      ch.removeEventListener('message', onMessage);
      bye();
      ch.close();
      if (chRef.current === ch) chRef.current = null;
    };
  }, []);

  const onPick = useCallback((r: BrowserPickResult) => {
    const ch = chRef.current;
    return ch ? request(ch, { type: 'pick', text: r.text }) : false;
  }, []);
  const onDock = useCallback(async () => {
    const ch = chRef.current;
    return ch ? request(ch, { type: 'dock' }) : false;
  }, []);

  return <BrowserPanel mode="window" onPick={onPick} onDock={onDock} link={link} focus={focus} remote={remote} />;
}
