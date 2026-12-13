import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { topNoticeHost } from '../app/topNotices';
import type { KeepLoginItem, ServerMsg } from '@cosyee/shared';
import { socket } from '../../core/api';
import { Icon } from '../icons/Icon';
import { Button } from '../kit';
import './KeepLoginNotice.css';

export interface KeepLoginNoticeClient {
  subscribe(l: (m: ServerMsg) => void): () => void;
}

const defaultClient: KeepLoginNoticeClient = {
  subscribe: (l) => socket.on(l),
};

export interface KeepLoginNoticeProps {
  client?: KeepLoginNoticeClient;
}

function noticeTitle(item: KeepLoginItem) {
  return item.renewState === 'unchanged'
    ? `${item.name} 续期未生效，到期前可能掉线`
    : `${item.name} 登录已失效`;
}

export function KeepLoginNotice({ client = defaultClient }: KeepLoginNoticeProps) {
  const [items, setItems] = useState<KeepLoginItem[]>([]);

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

  const goLogin = (id: string) => {
    window.dispatchEvent(new CustomEvent('cosyee:login', { detail: { id } }));
    dismiss(id);
  };

  return createPortal(
    <div className="cz-klnotice" role="region" aria-label="登录态提醒">
      {items.map((item) => (
        <div key={item.id} className="cz-klnotice__bar" role="status" aria-live="polite">
          <span className="cz-klnotice__ic" aria-hidden="true">
            <Icon name="alert" size={14} />
          </span>
          <span className="cz-klnotice__text">
            <span className="cz-klnotice__title" title={noticeTitle(item)}>
              {noticeTitle(item)}
            </span>
            <span className="cz-klnotice__sub" title={item.url}>
              {item.expectHost || item.url}
            </span>
          </span>
          <span className="cz-klnotice__ops">
            <Button
              size="sm"
              variant="primary"
              onClick={() => goLogin(item.id)}
            >
              查看登录态
            </Button>
            <Button
              size="sm"
              variant="ghost"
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
