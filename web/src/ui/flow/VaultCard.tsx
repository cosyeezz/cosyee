// 会话流里的保险箱卡片（见 shared VaultCard）。
// item：AI 保存 / 找到 / 更新了一条备忘，点开保险箱面板并定位到该条。
// secret：AI 请用户补填 🔒 字段；值直接写进保险箱，不经过模型，工具只拿到 ok / cancelled。
import { memo, useId, useState } from 'react';
import type { VaultCard } from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { Button, TextField } from '../kit';
import { VaultLockedError, type VaultMemoClient } from '../../core/vault/memoClient';
import { UnlockDialog } from '../vault/memo/UnlockDialog';
import './VaultCard.css';

export interface VaultCardActions {
  client: VaultMemoClient;
  sessionId?: string;
  onOpen: (card: VaultCard) => void;
}

export interface VaultCardProps extends VaultCardActions {
  card: VaultCard;
}

const ACTION_TEXT: Record<VaultCard['action'], string> = { saved: '已存入保险箱', found: '在保险箱找到', updated: '已更新保险箱' };
const TYPE_TEXT: Record<string, string> = { login: '账号', note: '备忘', otp: '验证码' };
const KEY_TEXT: Record<string, string> = {
  'login.password': '密码',
  'login.username': '用户名',
  'login.totp': '两步验证密钥',
};

export function secretKeyLabel(key: string): string {
  return KEY_TEXT[key] ?? (key.includes('.') ? key.slice(key.lastIndexOf('.') + 1) : key);
}

function errText(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

export const VaultCardView = memo(function VaultCardView({ card, ...actions }: VaultCardProps) {
  return card.kind === 'secret' ? <SecretCard card={card} {...actions} /> : <ItemCard card={card} {...actions} />;
});

function ItemCard({ card, onOpen }: VaultCardProps) {
  const kinds = card.types.map((t) => TYPE_TEXT[t]).filter(Boolean);
  const meta = [kinds.join('、'), ...card.tags.map((t) => '#' + t)].filter(Boolean).join(' · ');
  return (
    <button type="button" className="cz-vcard" onClick={() => onOpen(card)} title="在保险箱中打开">
      <span className="cz-vcard__icon"><Icon name="lock" size={15} /></span>
      <span className="cz-vcard__text">
        <span className="cz-vcard__eyebrow">{ACTION_TEXT[card.action]}{meta && <span className="cz-vcard__meta"> · {meta}</span>}</span>
        <span className="cz-vcard__title">{card.title.trim() || '未命名'}</span>
        {card.excerpt?.trim() && <span className="cz-vcard__excerpt">{card.excerpt.trim()}</span>}
      </span>
      <Icon name="chevron-right" size={14} className="cz-vcard__go" />
    </button>
  );
}

function SecretCard({ card, client, sessionId, onOpen }: VaultCardProps) {
  const keys = card.keys?.length ? card.keys : ['login.password'];
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<'save' | 'cancel' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unlockAsk, setUnlockAsk] = useState<{ resolve: () => void; reject: (e: Error) => void } | null>(null);
  const baseId = useId();
  const title = card.title.trim() || '未命名';
  const state = card.state ?? 'pending';

  if (state !== 'pending') {
    const text = state === 'done' ? '已补填' : state === 'cancelled' ? '已取消补填' : '补填已过期';
    return (
      <button type="button" className={`cz-vcard-done is-${state}`} onClick={() => onOpen(card)} title="在保险箱中打开">
        <Icon name={state === 'done' ? 'lock' : 'key'} size={13} />
        <span className="cz-vcard-done__label">{text}</span>
        <span className="cz-vcard-done__title">{title}</span>
        <span className="cz-vcard-done__keys">{keys.map(secretKeyLabel).join('、')}</span>
      </button>
    );
  }

  const send = async (kind: 'save' | 'cancel') => {
    if (busy || !sessionId) return;
    const payload = kind === 'save' ? Object.fromEntries(keys.map((k) => [k, values[k] ?? ''])) : null;
    setBusy(kind);
    setError(null);
    const run = () => client.replySecret(sessionId, card.id, payload);
    try {
      try {
        await run();
      } catch (e) {
        if (!(e instanceof VaultLockedError)) throw e;
        await new Promise<void>((resolve, reject) => setUnlockAsk({ resolve, reject }));
        await run();
      }
      setValues({});
    } catch (e) {
      if (!(e instanceof Error && e.name === 'UnlockCancelled')) setError(errText(e));
    } finally {
      setBusy(null);
    }
  };
  const filled = keys.some((k) => values[k]);

  return (
    <form
      className="cz-vcard-ask"
      onSubmit={(e) => {
        e.preventDefault();
        void send('save');
      }}
    >
      <div className="cz-vcard-ask__head">
        <span className="cz-vcard__icon"><Icon name="key" size={15} /></span>
        <span className="cz-vcard__text">
          <span className="cz-vcard__title">{keys.length === 1 && keys[0] === 'login.password' ? '补填密码' : '补填保密字段'} · {title}</span>
          <span className="cz-vcard__excerpt">直接存进保险箱，不会发给 AI</span>
        </span>
      </div>
      <div className="cz-vcard-ask__fields">
        {keys.map((key, i) => (
          <div className="cz-vcard-ask__row" key={key}>
            <label className="cz-vcard-ask__label" htmlFor={`${baseId}-${i}`}>{secretKeyLabel(key)}</label>
            <TextField
              id={`${baseId}-${i}`}
              size="sm"
              type="password"
              autoComplete="new-password"
              value={values[key] ?? ''}
              disabled={!!busy}
              onChange={(e) => setValues({ ...values, [key]: e.target.value })}
            />
          </div>
        ))}
      </div>
      {error && <div className="cz-vcard-ask__error" role="alert">{error}</div>}
      <div className="cz-vcard-ask__foot">
        <Button type="button" size="sm" variant="ghost" loading={busy === 'cancel'} disabled={!!busy} onClick={() => void send('cancel')}>
          不填了
        </Button>
        <Button type="submit" size="sm" variant="primary" loading={busy === 'save'} disabled={!!busy || !filled || !sessionId}>
          存入保险箱
        </Button>
      </div>
      {unlockAsk && (
        <UnlockDialog
          client={client}
          onUnlocked={() => {
            unlockAsk.resolve();
            setUnlockAsk(null);
          }}
          onCancel={() => {
            const err = new Error('已取消解锁');
            err.name = 'UnlockCancelled';
            unlockAsk.reject(err);
            setUnlockAsk(null);
          }}
        />
      )}
    </form>
  );
}
