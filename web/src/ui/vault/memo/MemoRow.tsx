// 保险箱列表行：折叠时显示关键信息并可直接复制（账号的用户名/密码、备忘的正文、固定到行的片段），点行原地展开详情
import type { KeyboardEvent, MouseEvent, ReactNode } from 'react';
import { IconButton } from '../../kit';
import { Icon } from '../../icons/Icon';
import type { VaultMemoClient } from '../../../core/vault/memoClient';
import type { VaultItemView, VaultTypeView } from '../../../core/vault/memoTypes';
import { copySecretWithClear } from '../../../core/vault/memoStore';
import { copyText } from '../../../core/browser';
import { itemPinnedAt } from './memoSort';
import { MemoDetailBody } from './MemoDetail';
import { hlcToMs, itemPins, noteExcerpt, pendingSecrets, relativeTime } from './memoFormat';
import type { PatchUi } from './MemoPins';

/** 折叠行最多直接露出的固定片段数，其余收进「+N」 */
const ROW_PIN_LIMIT = 2;

export interface MemoRowProps {
  item: VaultItemView;
  kind: 'login' | 'note';
  types: VaultTypeView[];
  client: VaultMemoClient;
  open: boolean;
  now: number;
  onToggle: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onToast: (msg: string) => void;
  withUnlock: <T>(fn: () => Promise<T>) => Promise<T>;
  onPatchUi: PatchUi;
  onUsed: () => void;
  onTogglePin: () => void;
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

function sealedHas(v: unknown): boolean {
  return !!(v && typeof v === 'object' && (v as { has?: boolean }).has);
}

/** 行内复制按钮：阻止冒泡，避免同时触发展开 */
function stop(e: MouseEvent | KeyboardEvent) {
  e.stopPropagation();
}

export function MemoRow({
  item,
  kind,
  types,
  client,
  open,
  now,
  onToggle,
  onEdit,
  onDelete,
  onToast,
  withUnlock,
  onPatchUi,
  onUsed,
  onTogglePin,
}: MemoRowProps) {
  const pinned = itemPinnedAt(item) !== null;
  const pinLabel = pinned ? '取消置顶' : '置顶';
  const copied = (message: string) => {
    onUsed();
    onToast(message);
  };
  const title = item.title || '未命名';
  const mark = (title.trim()[0] ?? '·').toUpperCase();
  const time = relativeTime(hlcToMs(item.updatedHlc), now);
  const pending = pendingSecrets(item);
  const bodyId = `vault-row-${item.id}`;
  const pins = itemPins(item);
  const hiddenPins = pins.length - ROW_PIN_LIMIT;
  const pinButtons =
    pins.length > 0 ? (
      <>
        {pins.slice(0, ROW_PIN_LIMIT).map((p) => (
          <button
            key={p.id}
            type="button"
            className="cz-vault-copy cz-vault-copy--pin"
            title={`复制「${p.label}」\n${p.text.length > 200 ? `${p.text.slice(0, 200)}…` : p.text}`}
            aria-label={`复制「${p.label}」`}
            onClick={() => void copyText(p.text).then((ok) => ok && copied(`已复制「${p.label}」`))}
          >
            <span className="cz-vault-copy__text">{p.label}</span>
            <Icon name="copy" size={12} />
          </button>
        ))}
        {hiddenPins > 0 && (
          <button
            type="button"
            className="cz-vault-copy cz-vault-copy--more"
            aria-label={`还有 ${hiddenPins} 个固定片段，展开查看`}
            title="展开查看全部固定片段"
            onClick={() => !open && onToggle()}
          >
            +{hiddenPins}
          </button>
        )}
      </>
    ) : null;

  let quick: ReactNode = null;
  let sub: ReactNode = null;
  if (kind === 'login') {
    const user = typeof item.params['login.username'] === 'string' ? (item.params['login.username'] as string) : '';
    const hasPwd = sealedHas(item.params['login.password']);
    const pwdPending = pending.includes('login.password') && !hasPwd;
    const host = itemHost(item);
    if (host) sub = <span className="cz-vault-item__host">{host}</span>;
    else if (!user && !hasPwd && item.note) sub = <span className="cz-vault-item__host">{noteExcerpt(item.note, 60)}</span>;
    if (user || hasPwd || pwdPending || pinButtons) {
      quick = (
        <div className="cz-vault-item__quick" onClick={stop} onKeyDown={stop}>
          {user && (
            <button
              type="button"
              className="cz-vault-copy"
              title={`复制用户名 ${user}`}
              aria-label={`复制用户名 ${user}`}
              onClick={() => void copyText(user).then((ok) => ok && copied('已复制用户名'))}
            >
              <span className="cz-vault-copy__text">{user}</span>
              <Icon name="copy" size={12} />
            </button>
          )}
          {hasPwd ? (
            <button
              type="button"
              className="cz-vault-copy cz-vault-copy--secret"
              aria-label="复制密码，30 秒后清空剪贴板"
              title="复制密码，30 秒后清空剪贴板"
              onClick={async () => {
                try {
                  const v = await withUnlock(async () => (await client.reveal(item.id, 'login.password')) ?? '');
                  if (v && (await copySecretWithClear(v))) copied('已复制密码，30 秒后清空剪贴板');
                } catch (e) {
                  onToast(e instanceof Error ? e.message : String(e));
                }
              }}
            >
              <span className="cz-vault-copy__text" aria-hidden>
                ••••••
              </span>
              <Icon name="key" size={12} />
            </button>
          ) : pwdPending ? (
            <button type="button" className="cz-vault-copy cz-vault-copy--pending" onClick={onEdit}>
              <span className="cz-vault-copy__dot" aria-hidden />
              <span className="cz-vault-copy__text">密码待补填</span>
            </button>
          ) : null}
          {pinButtons}
        </div>
      );
    }
  } else {
    const excerpt = noteExcerpt(item.note, 140);
    if (excerpt) sub = <span className="cz-vault-item__excerpt">{excerpt}</span>;
    if (item.note) {
      quick = (
        <div className="cz-vault-item__quick" onClick={stop} onKeyDown={stop}>
          {pinButtons}
          <IconButton
            aria-label="复制正文"
            title="复制正文"
            variant="ghost"
            size="md"
            className="cz-vault-item__icon-copy"
            onClick={() => void copyText(item.note).then((ok) => ok && copied('已复制正文'))}
          >
            <Icon name="copy" size={13} />
          </IconButton>
        </div>
      );
    }
  }

  return (
    <li className="cz-vault-item" data-id={item.id} data-open={open || undefined} data-pinned={pinned || undefined} data-kind={kind} onClick={onToggle}>
      <div className="cz-vault-item__row">
        <button
          type="button"
          className="cz-vault-item__toggle"
          aria-expanded={open}
          aria-controls={open ? bodyId : undefined}
        >
          <span className="cz-vault-item__mark" aria-hidden>
            {mark}
          </span>
          <span className="cz-vault-item__main">
            <span className="cz-vault-item__top">
              <span className="cz-vault-item__title">{title}</span>
              {pinned && <span className="cz-vault-item__pinmark" aria-hidden><Icon name={pinned ? 'bookmark-on' : 'bookmark'} size={13} /></span>}
              {time && <span className="cz-vault-item__time">{time}</span>}
            </span>
            {sub && <span className="cz-vault-item__sub">{sub}</span>}
          </span>
        </button>
        {quick}
        <IconButton
          className="cz-vault-item__pin"
          variant="ghost"
          size="md"
          data-on={pinned || undefined}
          aria-label={pinLabel}
          title={pinLabel}
          onClick={(e) => {
            stop(e);
            onTogglePin();
          }}
        >
          <Icon name={pinned ? 'bookmark-on' : 'bookmark'} size={13} />
        </IconButton>
        <span className="cz-vault-item__chev" aria-hidden>
          <Icon name="chevron-down" size={14} />
        </span>
      </div>
      {open && (
        <div id={bodyId} className="cz-vault-item__body" onClick={stop}>
          <MemoDetailBody
            item={item}
            types={types}
            client={client}
            onEdit={onEdit}
            onDelete={onDelete}
            onFillSecret={onEdit}
            onToast={onToast}
            withUnlock={withUnlock}
            onPatchUi={onPatchUi}
            onUsed={onUsed}
            onTogglePin={onTogglePin}
          />
        </div>
      )}
    </li>
  );
}
