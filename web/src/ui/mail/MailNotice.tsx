// 重要邮件通知浮窗（类似手机通知）：顶部居中。
// 新通知到达（WS mail.notify）→ 下滑出一条横幅（发件人 + 摘要，验证码带复制），6 秒后收起成小胶囊（未读数）；
// 点胶囊展开最近 ≤10 条：点一条跳到邮件、验证码可复制（过期置灰）、全部已读。
// 初始数据 GET /api/mail/notices；mail.notices 推送时静默重读。邮件面板开着时整个隐藏。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { topNoticeHost } from '../app/topNotices';
import type { MailDigestEvent, MailNotice as Notice, MailNoticeKind, ServerMsg } from '@cosyee/shared';
import { api, socket } from '../../core/api';
import { Icon, type IconName } from '../icons/Icon';
import { Button, IconButton } from '../kit';
import { useDismiss } from '../sidebar/useDismiss';
import { CopyButton } from './MailCopy';
import { listDate } from './mailFormat';
import './MailNotice.css';

export interface MailNoticeClient {
  list(): Promise<Notice[]>;
  read(ids?: string[]): Promise<unknown>;
  subscribe(l: (m: ServerMsg) => void): () => void;
}

const defaultClient: MailNoticeClient = {
  list: () => api.mailNotices(),
  read: (ids) => api.mailNoticesRead(ids),
  subscribe: (l) => socket.on(l),
};

export interface MailNoticeProps {
  /** 邮件面板开着时不显示 */
  suppressed: boolean;
  onOpen: (messageId?: string) => void;
  onOpenDigest?: (digestId: string) => void;
  client?: MailNoticeClient;
}

const FLASH_MS = 6000;
const MAX = 10;

const KIND: Record<MailNoticeKind, { icon: IconName; name: string }> = {
  code: { icon: 'key', name: '验证码' },
  bill: { icon: 'file', name: '账单' },
  subscription: { icon: 'bookmark', name: '订阅' },
  important: { icon: 'star', name: '重要' },
};

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function NoticeCode({ n, now }: { n: Notice; now: number }) {
  if (!n.code) return null;
  const expired = !!n.expiresAt && n.expiresAt <= now;
  return (
    <span className={`cz-mnotice__code${expired ? ' is-expired' : ''}`}>
      <span className="cz-mnotice__codev" title={expired ? '验证码已过期' : undefined}>{n.code}</span>
      {expired ? <span className="cz-mnotice__codex">已过期</span> : <CopyButton value={n.code} what="验证码" iconOnly />}
    </span>
  );
}

export function MailNotice({ suppressed, onOpen, onOpenDigest, client = defaultClient }: MailNoticeProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [items, setItems] = useState<Notice[]>([]);
  const [flash, setFlash] = useState<Notice | null>(null);
  const [count, setCount] = useState(0);
  const [digestFlash, setDigestFlash] = useState<MailDigestEvent | null>(null);
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const reload = useCallback(async () => {
    try {
      setItems((await client.list()).slice(0, MAX));
      setErr(null);
    } catch (e) {
      setErr(errText(e));
    }
  }, [client]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(
    () =>
      client.subscribe((m) => {
        if (m.t === 'mail.notify' && !('notice' in m)) {
          setItems([]);
          setOpen(false);
          setFlash(null);
          setDigestFlash(null);
          setCount(m.count);
        } else if (m.t === 'mail.notify' && 'notice' in m) {
          setCount(0);
          setItems((l) => [m.notice, ...l.filter((x) => x.id !== m.notice.id)].slice(0, MAX));
          setDigestFlash(null);
          setFlash(m.notice);
        } else if (m.t === 'mail.notices') {
          void reload();
        } else if (m.t === 'mail.digest') {
          setCount(0);
          setFlash(null);
          setDigestFlash(m.digest);
        }
      }),
    [client, reload],
  );

  // 横幅 6 秒后收起；鼠标停在上面时不收
  const [hover, setHover] = useState(false);
  useEffect(() => {
    if ((!flash && !digestFlash && !count) || hover) return;
    const t = window.setTimeout(() => {
      setFlash(null);
      setDigestFlash(null);
      setCount(0);
    }, FLASH_MS);
    return () => window.clearTimeout(t);
  }, [flash, digestFlash, count, hover]);

  // 有验证码时每 15 秒刷新一次「是否过期」
  const hasCode = items.some((n) => n.code && n.expiresAt);
  useEffect(() => {
    if (!hasCode) return;
    const t = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(t);
  }, [hasCode]);

  useEffect(() => {
    if (suppressed) {
      setCount(0);
      setOpen(false);
      setFlash(null);
      setDigestFlash(null);
    }
  }, [suppressed]);

  useDismiss(open, rootRef, () => setOpen(false));

  const unread = useMemo(() => items.filter((n) => !n.read), [items]);

  const markRead = (ids?: string[]) => {
    setItems((l) => l.map((n) => (!ids || ids.includes(n.id) ? { ...n, read: true } : n)));
    void client.read(ids).catch((e) => setErr(errText(e)));
  };

  const go = (n: Notice) => {
    if (!n.read) markRead([n.id]);
    setOpen(false);
    setFlash(null);
    setDigestFlash(null);
    onOpen(n.messageId);
  };

  const goDigest = (d: MailDigestEvent) => {
    setOpen(false);
    setDigestFlash(null);
    onOpenDigest?.(d.id);
  };

  if (suppressed || (!flash && !digestFlash && !count && !open && unread.length === 0)) return null;

  const state = open ? 'open' : flash || digestFlash || count ? 'flash' : 'pill';

  return createPortal(
    <div ref={rootRef} className="cz-mnotice" data-state={state} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      {count > 0 ? (
        <div className="cz-mnotice__flash" role="status">
          <button type="button" className="cz-mnotice__main" onClick={() => { setCount(0); onOpen(); }}>
            {count} 封新邮件
          </button>
        </div>
      ) : digestFlash && !open ? (
        <div className="cz-mnotice__flash" role="status" aria-live="polite" key={`digest:${digestFlash.id}`}>
          <button
            type="button"
            className="cz-mnotice__main"
            onClick={() => goDigest(digestFlash)}
            aria-label={`打开邮件整理：${digestFlash.title}`}
          >
            <span className="cz-mnotice__ic" data-kind="digest" aria-hidden="true"><Icon name="note" size={14} /></span>
            <span className="cz-mnotice__text">
              <span className="cz-mnotice__from">{digestFlash.kind === 'weekly' ? '每周整理已生成' : '每日整理已生成'}</span>
              <span className="cz-mnotice__title">{digestFlash.title}</span>
            </span>
          </button>
          <IconButton size="sm" onClick={() => setDigestFlash(null)} title="收起" aria-label="收起通知"><Icon name="chevron-up" size={14} /></IconButton>
        </div>
      ) : flash && !open ? (
        <div className="cz-mnotice__flash" role="status" aria-live="polite" key={flash.id}>
          <button type="button" className="cz-mnotice__main" onClick={() => go(flash)} aria-label={`打开邮件：${flash.from} ${flash.title}`}>
            <span className="cz-mnotice__ic" data-kind={flash.kind} aria-hidden="true"><Icon name={KIND[flash.kind].icon} size={14} /></span>
            <span className="cz-mnotice__text">
              <span className="cz-mnotice__from">{flash.from}</span>
              <span className="cz-mnotice__title">{flash.title}</span>
            </span>
          </button>
          <NoticeCode n={flash} now={now} />
          <IconButton size="sm" onClick={() => setFlash(null)} title="收起" aria-label="收起通知"><Icon name="chevron-up" size={14} /></IconButton>
        </div>
      ) : (
        <button
          type="button"
          className="cz-mnotice__pill"
          aria-expanded={open}
          aria-haspopup="dialog"
          onClick={() => setOpen((o) => !o)}
          aria-label={unread.length ? `${unread.length} 条邮件提醒` : '邮件提醒'}
        >
          <Icon name="bell" size={13} />
          <span>{unread.length ? `${unread.length} 条邮件提醒` : '邮件提醒'}</span>
          <Icon name={open ? 'chevron-up' : 'chevron-down'} size={12} />
        </button>
      )}

      {open && (
        <div className="cz-mnotice__panel" role="dialog" aria-label="邮件提醒">
          <div className="cz-mnotice__head">
            <span className="cz-mnotice__htitle">邮件提醒</span>
            {unread.length > 0 && <Button size="sm" variant="ghost" onClick={() => markRead()}>全部已读</Button>}
          </div>
          {err && <div className="cz-mnotice__err" role="alert">{err}</div>}
          {items.length === 0 ? (
            <div className="cz-mnotice__empty">没有新的提醒</div>
          ) : (
            <ul className="cz-mnotice__list">
              {items.map((n) => (
                <li key={n.id} className={`cz-mnotice__row${n.read ? '' : ' is-unread'}`}>
                  <button type="button" className="cz-mnotice__main" onClick={() => go(n)} aria-label={`打开邮件：${n.from} ${n.title}`}>
                    <span className="cz-mnotice__ic" data-kind={n.kind} aria-hidden="true"><Icon name={KIND[n.kind].icon} size={14} /></span>
                    <span className="cz-mnotice__text">
                      <span className="cz-mnotice__meta">
                        <span className="cz-mnotice__from">{n.from}</span>
                        <span className="cz-mnotice__time">{listDate(n.createdAt, now)}</span>
                      </span>
                      <span className="cz-mnotice__title">{n.title}</span>
                    </span>
                  </button>
                  <NoticeCode n={n} now={now} />
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>,
    topNoticeHost(),
  );
}
