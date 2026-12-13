// 保险箱条目详情（列表行展开区）：来源与标签、参数区（🔒 值由程序展示）、原图、Markdown 正文（可选中固定到行）、操作与修改历史
import { useEffect, useState } from 'react';
import { Badge, Button, Chip, IconButton } from '../../kit';
import { SecretField } from '../../kit/SecretField';
import { Icon } from '../../icons/Icon';
import { Markdown } from '../../flow/Markdown';
import type { VaultMemoClient } from '../../../core/vault/memoClient';
import type { VaultHistoryItem, VaultItemView, VaultTypeView } from '../../../core/vault/memoTypes';
import { copySecretWithClear } from '../../../core/vault/memoStore';
import { copyText } from '../../../core/browser';
import {
  SOURCE_LABEL,
  hlcToMs,
  isUrlLike,
  itemPhoto,
  itemSource,
  itemPins,
  paramRows,
  relativeTime,
} from './memoFormat';
import { itemPinnedAt, itemUses } from './memoSort';
import { MemoPinList, PinnableNote, type PatchUi } from './MemoPins';

export interface MemoDetailBodyProps {
  item: VaultItemView;
  types: VaultTypeView[];
  client: VaultMemoClient;
  onEdit: () => void;
  onDelete: () => void;
  /** 补填待填的敏感值 */
  onFillSecret: (key: string) => void;
  onToast: (msg: string) => void;
  /** 敏感操作需要解锁时由宿主弹出解锁框，解锁后重试 */
  withUnlock: <T>(fn: () => Promise<T>) => Promise<T>;
  /** 只改 ui 桶（固定片段等），不动正文 */
  onPatchUi: PatchUi;
  onUsed: () => void;
  onTogglePin: () => void;
}

const FIELD_LABEL: Record<string, string> = {
  title: '标题',
  note: '正文',
  types: '类型',
  tags: '标签',
  params: '参数',
  custom: '自定义字段',
  ui: '状态',
};

/** 修改记录字段名：未单独命名的 ui:* 归为状态 */
function fieldLabel(f: string): string {
  if (f === 'ui:pinnedAt') return '置顶';
  if (f === 'uses' || f === 'ui:lastUsedAt') return '使用次数';
  if (f.startsWith('ui:pins.')) return '固定片段';
  if (f.startsWith('ui:')) return FIELD_LABEL.ui;
  return FIELD_LABEL[f] ?? f;
}

/** 列表行展开后的详情：来源与标签、参数、原图、正文、操作、修改记录（标题由行头展示） */
export function MemoDetailBody({
  item,
  types,
  client,
  onEdit,
  onDelete,
  onFillSecret,
  onToast,
  withUnlock,
  onPatchUi,
  onUsed,
  onTogglePin,
}: MemoDetailBodyProps) {
  const pins = itemPins(item);
  const pinned = itemPinnedAt(item) !== null;
  const copy = async (text: string, label: string) => {
    if (await copyText(text)) {
      onUsed();
      onToast(`已复制${label}`);
    }
  };
  const rows = paramRows(item, types);
  const customs = Object.entries(item.custom ?? {});
  const source = itemSource(item);
  const photo = itemPhoto(item);
  const [history, setHistory] = useState<VaultHistoryItem[] | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);

  useEffect(() => {
    setHistory(null);
    setHistoryOpen(false);
  }, [item.id, item.rev]);

  useEffect(() => {
    if (!historyOpen || history) return;
    let alive = true;
    client.history(item.id).then(
      (h) => alive && setHistory(h),
      () => alive && setHistory([]),
    );
    return () => {
      alive = false;
    };
  }, [historyOpen, history, client, item.id]);

  const reveal = (key: string) => () =>
    withUnlock(async () => {
      const v = await client.reveal(item.id, key);
      return v ?? '';
    });

  return (
    <div className="cz-vault-detail">
      <div className="cz-vault-detail__meta">
        {source && <Badge>{SOURCE_LABEL[source]}</Badge>}
        {item.tags.map((t) => (
          <Chip key={t} size="sm" tabIndex={-1}>
            {t}
          </Chip>
        ))}
        <span className="cz-vault-detail__uses">用过 {itemUses(item)} 次</span>
      </div>

      {(rows.length > 0 || customs.length > 0) && (
        <div className="cz-vault-fields">
          {rows.map((r) => (
            <FieldRow key={r.key} label={r.label} locked={r.sensitive}>
              {r.sensitive ? (
                r.pending ? (
                  <>
                    <span className="cz-vault-field__pending">待填写</span>
                    <Button size="sm" variant="ghost" onClick={() => onFillSecret(r.key)}>
                      补填
                    </Button>
                  </>
                ) : (
                  <SecretFieldWithClear onUsed={onUsed} what={r.label} onReveal={reveal(r.key)} onToast={onToast} />
                )
              ) : (
                <>
                  <span className="cz-vault-field__text" title={r.text ?? ''}>
                    {r.text && isUrlLike(r.text) ? (
                      <a href={r.text} target="_blank" rel="noreferrer">
                        {r.text}
                      </a>
                    ) : (
                      r.text
                    )}
                  </span>
                  <IconButton
                    aria-label={`复制${r.label}`}
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      void copy(r.text ?? '', r.label);
                    }}
                  >
                    <Icon name="copy" size={13} />
                  </IconButton>
                </>
              )}
            </FieldRow>
          ))}
          {customs.map(([fid, f]) => (
            <FieldRow key={fid} label={f.name} locked={f.sensitive}>
              {f.sensitive ? (
                <SecretFieldWithClear onUsed={onUsed} what={f.name} onReveal={reveal(`x.${fid}`)} onToast={onToast} />
              ) : (
                <span className="cz-vault-field__text" title={f.value ?? ''}>
                  {f.value}
                </span>
              )}
            </FieldRow>
          ))}
        </div>
      )}

      {photo && <MemoPhoto client={client} attachmentId={photo.id} />}

      {item.note ? (
        <>
          <PinnableNote pins={pins} onPatchUi={onPatchUi} onToast={onToast}>
            <Markdown className="cz-vault-note" text={item.note} variant="vault" onCopy={onUsed} />
          </PinnableNote>
          <MemoPinList onUsed={onUsed} pins={pins} onPatchUi={onPatchUi} onToast={onToast} />
        </>
      ) : rows.length === 0 && customs.length === 0 ? (
        <p className="cz-vault-note cz-vault-note--empty">这条还没有内容，点「编辑」补充。</p>
      ) : null}

      <div className="cz-vault-detail__actions">
        <Button variant="ghost" size="sm" onClick={onTogglePin}>
          <Icon name={pinned ? 'bookmark-on' : 'bookmark'} size={13} />
          {pinned ? '取消置顶' : '置顶'}
        </Button>
        <Button variant="ghost" size="sm" onClick={onEdit}>
          <Icon name="pencil" size={13} />
          编辑
        </Button>
        {item.note && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              void copy(item.note, '正文');
            }}
          >
            <Icon name="copy" size={13} />
            复制正文
          </Button>
        )}
        <Button variant="ghost" size="sm" aria-expanded={historyOpen} onClick={() => setHistoryOpen((v) => !v)}>
          <Icon name="history" size={13} />
          修改记录
        </Button>
        <span className="cz-vault-detail__actions-spacer" />
        <Button variant="ghost" size="sm" className="cz-vault-menu-danger" onClick={onDelete}>
          <Icon name="trash" size={13} />
          删除
        </Button>
      </div>

      {historyOpen && (
        <section className="cz-vault-history" aria-label="修改记录">
          <div className="cz-vault-history__title">只记改了哪些字段，不留旧值</div>
          {history === null ? (
            <div className="cz-vault-history__row">读取中…</div>
          ) : history.length === 0 ? (
            <div className="cz-vault-history__row">没有更早的版本</div>
          ) : (
            history.map((h) => (
              <div key={h.seq} className="cz-vault-history__row">
                <time>{relativeTime(Date.parse(h.at) || hlcToMs(h.at))}</time>
                <span>改了{[...new Set(h.fields.map(fieldLabel))].join('、') || '内容'}</span>
              </div>
            ))
          )}
        </section>
      )}
    </div>
  );
}

export function FieldRow({ label, locked, children }: { label: string; locked: boolean; children: React.ReactNode }) {
  return (
    <>
      <span className="cz-vault-field__label">
        {locked && <Icon name="lock" size={11} />}
        {label}
      </span>
      <div className="cz-vault-field__value">{children}</div>
    </>
  );
}

/** SecretField 自带复制；这里额外提供「复制后 30 秒尽力清空剪贴板」的按钮 */
export function SecretFieldWithClear({
  what,
  onReveal,
  onUsed,
  onToast,
}: {
  what: string;
  onReveal: () => Promise<string>;
  onUsed?: () => void;
  onToast: (msg: string) => void;
}) {
  return (
    <>
      <SecretField onCopy={onUsed} what={what} onReveal={onReveal} />
      <IconButton
        aria-label={`复制${what}，30 秒后清空剪贴板`}
        variant="ghost"
        size="sm"
        onClick={async () => {
          try {
            const v = await onReveal();
            if (v && (await copySecretWithClear(v))) {
              onUsed?.();
              onToast(`已复制${what}，30 秒后清空剪贴板`);
            }
          } catch (e) {
            onToast(e instanceof Error ? e.message : String(e));
          }
        }}
      >
        <Icon name="key" size={13} />
      </IconButton>
    </>
  );
}

/** 拍照整理时保存的原图：按需取回解密后的字节，用 object URL 展示 */
export function MemoPhoto({ client, attachmentId }: { client: VaultMemoClient; attachmentId: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    let made: string | null = null;
    setUrl(null);
    setFailed(false);
    client.photoBlob(attachmentId).then(
      (b) => {
        if (!alive) return;
        made = URL.createObjectURL(b);
        setUrl(made);
      },
      () => alive && setFailed(true),
    );
    return () => {
      alive = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [client, attachmentId]);
  if (failed) return <p className="cz-vault-note cz-vault-note--empty">原图暂不可用（可能还在同步）。</p>;
  if (!url) return null;
  return (
    <a className="cz-vault-photo" href={url} target="_blank" rel="noreferrer">
      <img src={url} alt="拍照原图" />
    </a>
  );
}
