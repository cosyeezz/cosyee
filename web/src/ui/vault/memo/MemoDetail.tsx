// 保险箱条目详情：标题、来源与标签、参数区（🔒 值由程序展示）、Markdown 正文、修改历史
import { useEffect, useState } from 'react';
import { Badge, Button, Chip, IconButton } from '../../kit';
import { SecretField } from '../../kit/SecretField';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../kit';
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
  paramRows,
  relativeTime,
} from './memoFormat';

export interface MemoDetailProps {
  item: VaultItemView;
  types: VaultTypeView[];
  client: VaultMemoClient;
  onEdit: () => void;
  onDelete: () => void;
  onBack: () => void;
  /** 补填待填的敏感值 */
  onFillSecret: (key: string) => void;
  onToast: (msg: string) => void;
  /** 敏感操作需要解锁时由宿主弹出解锁框，解锁后重试 */
  withUnlock: <T>(fn: () => Promise<T>) => Promise<T>;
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

export function MemoDetail({
  item,
  types,
  client,
  onEdit,
  onDelete,
  onBack,
  onFillSecret,
  onToast,
  withUnlock,
}: MemoDetailProps) {
  const rows = paramRows(item, types);
  const customs = Object.entries(item.custom ?? {});
  const source = itemSource(item);
  const updated = relativeTime(hlcToMs(item.updatedHlc));
  const [history, setHistory] = useState<VaultHistoryItem[] | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);

  useEffect(() => {
    setHistory(null);
    setHistoryOpen(false);
  }, [item.id]);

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
    <div className="cz-vault-main__scroll">
      <div className="cz-vault-detail__head">
        <IconButton
          className="cz-vault-detail__back"
          aria-label="返回列表"
          variant="ghost"
          size="sm"
          onClick={onBack}
        >
          <Icon name="chevron-left" size={15} />
        </IconButton>
        <h2 className="cz-vault-detail__title">{item.title || '未命名'}</h2>
        <Button variant="ghost" size="sm" onClick={onEdit}>
          <Icon name="pencil" size={13} />
          编辑
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton aria-label="更多操作" variant="ghost" size="sm">
              <Icon name="more" size={15} />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              onSelect={() => {
                void copyText(item.note || item.title).then((ok) => ok && onToast('已复制正文'));
              }}
            >
              <Icon name="copy" size={13} />
              复制正文
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setHistoryOpen((v) => !v)}>
              <Icon name="history" size={13} />
              {historyOpen ? '收起修改记录' : '查看修改记录'}
            </DropdownMenuItem>
            <DropdownMenuItem className="cz-vault-menu-danger" onSelect={onDelete}>
              <Icon name="trash" size={13} />
              删除这条
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <div className="cz-vault-detail__meta">
        {source && <Badge>{SOURCE_LABEL[source]}</Badge>}
        {item.tags.map((t) => (
          <Chip key={t} size="sm" tabIndex={-1}>
            {t}
          </Chip>
        ))}
        {updated && <span>{updated}更新</span>}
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
                  <SecretFieldWithClear
                    what={r.label}
                    onReveal={reveal(r.key)}
                    onToast={onToast}
                  />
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
                      void copyText(r.text ?? '').then((ok) => ok && onToast(`已复制${r.label}`));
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
                <SecretFieldWithClear
                  what={f.name}
                  onReveal={reveal(`x.${fid}`)}
                  onToast={onToast}
                />
              ) : (
                <span className="cz-vault-field__text" title={f.value ?? ''}>
                  {f.value}
                </span>
              )}
            </FieldRow>
          ))}
        </div>
      )}

      {itemPhoto(item) && <MemoPhoto client={client} attachmentId={itemPhoto(item)!.id} />}

      {item.note ? (
        <Markdown className="cz-vault-note" text={item.note} />
      ) : rows.length === 0 && customs.length === 0 ? (
        <p className="cz-vault-note cz-vault-note--empty">这条还没有内容，点「编辑」补充。</p>
      ) : null}

      {historyOpen && (
        <section className="cz-vault-history" aria-label="修改记录">
          <div className="cz-vault-history__title">修改记录（只记字段名，不留旧值）</div>
          {history === null ? (
            <div className="cz-vault-history__row">读取中…</div>
          ) : history.length === 0 ? (
            <div className="cz-vault-history__row">没有更早的版本</div>
          ) : (
            history.map((h) => (
              <div key={h.seq} className="cz-vault-history__row">
                <time>{relativeTime(Date.parse(h.at) || hlcToMs(h.at))}</time>
                <span>改了{h.fields.map((f) => FIELD_LABEL[f] ?? f).join('、') || '内容'}</span>
              </div>
            ))
          )}
        </section>
      )}
    </div>
  );
}

function FieldRow({ label, locked, children }: { label: string; locked: boolean; children: React.ReactNode }) {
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
function SecretFieldWithClear({
  what,
  onReveal,
  onToast,
}: {
  what: string;
  onReveal: () => Promise<string>;
  onToast: (msg: string) => void;
}) {
  return (
    <>
      <SecretField what={what} onReveal={onReveal} />
      <IconButton
        aria-label={`复制${what}，30 秒后清空剪贴板`}
        variant="ghost"
        size="sm"
        onClick={async () => {
          try {
            const v = await onReveal();
            if (v && (await copySecretWithClear(v))) onToast(`已复制${what}，30 秒后清空剪贴板`);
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
function MemoPhoto({ client, attachmentId }: { client: VaultMemoClient; attachmentId: string }) {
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
