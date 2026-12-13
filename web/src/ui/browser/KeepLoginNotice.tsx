// 浏览器登录态失效全局横幅：收到 WS browser.login 时顶部居中弹出，提示「X 登录已失效」，
// 提供「去登录」（调用 browserOpen 并打开浏览器面板）与「忽略」（收起）。
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { topNoticeHost } from '../app/topNotices';
import type { KeepLoginItem, ServerMsg } from '@cosyee/shared';
import { api, socket } from '../../core/api';
import { Icon } from '../icons/Icon';
import { Button } from '../kit';
import { openInPanel } from './links';
import './KeepLoginNotice.css';

export interface KeepLoginNoticeClient {
  openBrowser(profile: string, url: string): Promise<unknown>;
  subscribe(l: (m: ServerMsg) => void): () => void;
}

const defaultClient: KeepLoginNoticeClient = {
  openBrowser: (profile, url) => api.browserOpen(profile, url),
  subscribe: (l) => socket.on(l),
};

export interface KeepLoginNoticeProps {
  /** 可选自定义打开浏览器面板回调；未传时派发 openInPanel */
  onOpenBrowser?: (url: string) => void;
  client?: KeepLoginNoticeClient;
}

export function KeepLoginNotice({ onOpenBrowser, client = defaultClient }: KeepLoginNoticeProps) {
  const [items, setItems] = useState<KeepLoginItem[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(
    () =>
      client.subscribe((m) => {
        if (m.t === 'browser.login' && m.item) {
          setItems((prev) => [m.item, ...prev.filter((x) => x.id !== m.item.id)].slice(0, 5));
        }
      }),
    [client],
  );

  if (items.length === 0) return null;

  const dismiss = (id: string) => {
    setItems((prev) => prev.filter((x) => x.id !== id));
  };

  const goLogin = async (item: KeepLoginItem) => {
    setBusyId(item.id);
    try {
      await client.openBrowser(item.profile || 'default', item.url).catch(() => {});
      if (onOpenBrowser) onOpenBrowser(item.url);
      else openInPanel(item.url);
      dismiss(item.id);
    } finally {
      setBusyId(null);
    }
  };

  return createPortal(
    <div className="cz-klnotice" role="region" aria-label="登录态提醒">
      {items.map((item) => (
        <div key={item.id} className="cz-klnotice__bar" role="status" aria-live="polite">
          <span className="cz-klnotice__ic" aria-hidden="true">
            <Icon name="alert" size={14} />
          </span>
          <span className="cz-klnotice__text">
            <span className="cz-klnotice__title" title={`${item.name} 登录已失效`}>
              {item.name} 登录已失效
            </span>
            <span className="cz-klnotice__sub" title={item.url}>
              {item.expectHost || item.url}
            </span>
          </span>
          <span className="cz-klnotice__ops">
            <Button
              size="sm"
              variant="primary"
              loading={busyId === item.id}
              onClick={() => void goLogin(item)}
            >
              去登录
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busyId === item.id}
              onClick={() => dismiss(item.id)}
            >
              忽略
            </Button>
          </span>
        </div>
      ))}
    </div>,
    topNoticeHost(),
  );
}
