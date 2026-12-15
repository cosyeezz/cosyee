import { useEffect, useRef, type CSSProperties } from 'react';
import { IconButton } from '../../kit';
import { Icon } from '../../icons/Icon';
import type { VaultMemoClient } from '../../../core/vault/memoClient';
import type { VaultItemView } from '../../../core/vault/memoTypes';
import { copyText } from '../../../core/browser';
import { itemPinnedAt } from './memoSort';
import { copyPinOtp } from './usePinOtp';
import { pinLabel, itemPins, noteExcerpt } from './memoFormat';

export interface MemoRowProps {
  item: VaultItemView;
  kind: 'login' | 'note';
  client: VaultMemoClient;
  open: boolean;
  onToggle: () => void;
  onEdit: () => void;
  onToast: (msg: string) => void;
  withUnlock: <T>(fn: () => Promise<T>) => Promise<T>;
  onUsed: () => void;
  onTogglePin: () => void;
  profileLabel?: (id?: string | null) => string;
}

/** login.url 可能是单值或数组：取第一个能解析的主机名 */
export function itemHost(item: VaultItemView): string {
  const raw = item.params['login.url'];
  const list = Array.isArray(raw) ? raw : [raw];
  for (const u of list) {
    if (typeof u !== 'string' || !u.trim()) continue;
    try {
      return new URL(/^[a-z]+:\/\//i.test(u) ? u : `https://${u}`).hostname.replace(/^www\./, '');
    } catch {
      /* 不是网址 */
    }
  }
  return '';
}

export function MemoTile({ title, large }: { title: string; large?: boolean }) {
  const hue = Array.from(title).reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 0);
  return <span className={`vh-tile vh-tile--${large ? 'lg' : 'md'}`} style={{ '--hue': hue } as CSSProperties} aria-hidden>
    {Array.from(title.trim())[0]?.toUpperCase() || '·'}
  </span>;
}

export function MemoRow({ item, kind, client, open, onToggle, onToast, withUnlock, onUsed, onTogglePin }: MemoRowProps) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [open]);
  const pinned = itemPinnedAt(item) !== null;
  const title = item.title || '未命名';
  const pins = itemPins(item).slice(0, 2);
  const login = kind === 'login';
  const text = login ? '' : item.note;
  const label = '正文';
  const copy = async (value: string, name: string) => {
    if (!await copyText(value)) return;
    onUsed();
    onToast(`已复制${name}`);
  };

  return (
    <div ref={ref} className={`vh-row vh-memo-row${open ? ' is-sel' : ''}`} data-id={item.id} data-pinned={pinned || undefined}>
      <button type="button" className="vh-memo-select" aria-pressed={open} onClick={onToggle}>
        <MemoTile title={title} />
        <span className="vh-row__main">
          <span className="vh-row__title">
            {pinned && <Icon name="bookmark-on" size={13} />}
            <span className="vh-ellip" title={title}>{title.replace(/（[^）]+）$/, '') || title}</span>
          </span>
          {!login && (
            <span className="vh-row__sub"><span className="vh-ellip">{noteExcerpt(item.note, pins.length ? 10 : 12) || '暂无内容'}</span></span>
          )}
        </span>
      </button>
      {!login && (
        <span className="vh-row__end">
          {pins.map(p => p.otp ?
            <IconButton key={p.id} size="sm" aria-label={`复制「${pinLabel(p)}」当前验证码`}
              onClick={async () => {
                try {
                  if (await withUnlock(() => copyPinOtp(client, item.id, p.id))) {
                    onUsed();
                    onToast('已复制验证码');
                  }
                } catch {
                  onToast('复制验证码失败，请重试');
                }
              }}><Icon name="twofa" size={13} /></IconButton> :
            <IconButton key={p.id} size="sm" aria-label={`复制「${pinLabel(p)}」`} onClick={() => void copy(p.text, p.label || '固定内容')}><Icon name="bookmark" size={13} /></IconButton>)}
          {text && <IconButton size="sm" aria-label="复制正文" onClick={() => void copy(text, label)}>
            <Icon name="copy" size={13} />
          </IconButton>}
          <IconButton size="sm" aria-label={pinned ? '取消置顶' : '置顶'} onClick={onTogglePin}>
            <Icon name={pinned ? 'bookmark-on' : 'bookmark'} size={13} />
          </IconButton>
        </span>
      )}
    </div>
  );
}
