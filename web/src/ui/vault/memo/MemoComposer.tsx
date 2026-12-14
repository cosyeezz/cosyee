// 新建条目：粘贴原文或拍照 → 模型整理（秘密值先在本地换成占位符）→ 预览确认；也可不经模型直接保存。
import { useRef, useState } from 'react';
import { Button } from '../../kit';
import { Icon } from '../../icons/Icon';
import type { BrowserProfileStatus, KeepLoginItem } from '@cosyee/shared';
import type { VaultMemoClient } from '../../../core/vault/memoClient';
import type { VaultDraft, VaultItemPatch, VaultItemView, VaultTypeView } from '../../../core/vault/memoTypes';
import { MemoEditForm, type MemoFormValues } from './MemoEditForm';

/** 单张照片上限（原图） */
export const PHOTO_MAX_BYTES = 8 * 1024 * 1024;

export interface MemoComposerProps {
  client: VaultMemoClient;
  types: VaultTypeView[];
  /** 当前标签页对应的类型：login / note */
  defaultType: string;
  organizeEnabled: boolean;
  withUnlock: <T>(fn: () => Promise<T>) => Promise<T>;
  createItem: (patch: VaultItemPatch) => Promise<{ id: string }>;
  onDone: (id: string) => void;
  onCancel: () => void;
  /** 仅调试/截图：预填原文 */
  initialText?: string;
  existingItems?: readonly VaultItemView[];
  keepLoginItems?: readonly KeepLoginItem[];
  browserProfiles?: readonly BrowserProfileStatus[];
  onCreateProfile?: (name: string) => Promise<BrowserProfileStatus>;
}

type Photo = { name: string; mimeType: string; data: string; url: string; file: File };

function errText(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

function readPhoto(file: File): Promise<Photo> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const url = String(r.result);
      resolve({ name: file.name, mimeType: file.type || 'image/jpeg', data: url.slice(url.indexOf(',') + 1), url, file });
    };
    r.onerror = () => reject(r.error ?? new Error('读取图片失败'));
    r.readAsDataURL(file);
  });
}

export function MemoComposer({
  client,
  types,
  defaultType,
  organizeEnabled,
  withUnlock,
  createItem,
  onDone,
  onCancel,
  initialText = '',
  existingItems,
  keepLoginItems,
  browserProfiles,
  onCreateProfile,
}: MemoComposerProps) {
  const [text, setText] = useState(initialText);
  const [photo, setPhoto] = useState<Photo | null>(null);
  const [draft, setDraft] = useState<VaultDraft | null>(null);
  const [busy, setBusy] = useState<'organize' | 'save' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const hasInput = !!text.trim() || !!photo;

  const pickPhoto = async (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) return setError('只支持图片文件');
    if (file.size > PHOTO_MAX_BYTES) return setError('图片超过 8 MB，请压缩后再试');
    setError(null);
    try {
      setPhoto(await readPhoto(file));
    } catch (e) {
      setError(errText(e));
    }
  };

  const organize = async () => {
    if (!hasInput || busy) return;
    setBusy('organize');
    setError(null);
    try {
      const d = await withUnlock(() => client.organize(
        photo
          ? { image: { mimeType: photo.mimeType, data: photo.data }, text: text.trim() || undefined, source: 'photo' }
          : { text, source: 'manual' },
      ));
      setDraft(d);
    } catch (e) {
      const message = errText(e);
      setError(`整理失败：${message}${message.includes('直接保存') ? '' : '。可以改用「直接保存」。'}`);
    } finally {
      setBusy(null);
    }
  };

  const saveRaw = async () => {
    if (!text.trim() || busy) return;
    setBusy('save');
    setError(null);
    try {
      const firstLine = text.trim().split('\n')[0].slice(0, 40);
      const item = await withUnlock(() => createItem({
        title: firstLine,
        note: text,
        types: [defaultType],
        u: { source: 'manual' },
      }));
      onDone(item.id);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };

  const commit = async (v: MemoFormValues) => {
    if (!draft) return;
    setBusy('save');
    setError(null);
    try {
      const run = () =>
        client.commitDraft(draft.draftId, {
          title: v.title,
          tags: v.tags,
          types: v.types,
          note: v.note,
          params: v.params,
          extraSecrets: v.extraSecrets.length ? v.extraSecrets : undefined,
        });
      const res = await withUnlock(run);
      // 预览里手填的 🔒 参数（如未被识别的密码）按参数键写回，而不是变成自定义字段
      if (Object.keys(v.secrets).length) {
        await withUnlock(() => client.updateItem(res.id, { secrets: v.secrets }));
      }
      // 原图加密存为附件；失败不影响条目本身
      if (photo) {
        try {
          await withUnlock(() => client.uploadPhoto(res.id, photo.file));
        } catch (e) {
          setError(`条目已保存，但原图上传失败：${errText(e)}`);
        }
      }
      onDone(res.id);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };

  if (draft) {
    return (
      <div className="cz-vault-main__scroll">
        <div className="cz-vault-detail__head">
          <h2 className="cz-vault-detail__title">确认整理结果</h2>
        </div>
        <p className="cz-vault-compose__hint">
          {draft.secretSlots.length
            ? `识别出 ${draft.secretSlots.length} 个秘密值，已在本机替换，模型看不到原值。`
            : '没有识别到密码类内容；如有遗漏，可在下方「添加秘密字段」补上。'}
        </p>
        <MemoEditForm
          mode="draft"
          initial={draft}
          types={types}
          secretSlots={draft.secretSlots}
          busy={busy === 'save'}
          error={error}
          submitLabel="保存"
          storageKey="vault-memo-draft"
          existingItems={existingItems}
          keepLoginItems={keepLoginItems}
          browserProfiles={browserProfiles}
          onCreateProfile={onCreateProfile}
          onSubmit={(v) => void commit(v)}
          onCancel={() => setDraft(null)}
        />
      </div>
    );
  }

  return (
    <div className="cz-vault-main__scroll cz-vault-compose">
      <div className="cz-vault-detail__head">
        <h2 className="cz-vault-detail__title">新建</h2>
      </div>
      <textarea
        className="cz-vault-compose__input"
        aria-label="原文"
        placeholder={'粘贴或输入任意内容，比如：\n公司 VPN vpn.example.com 账号 zhangsan 密码 ******\n\n整理时会先把密码换成占位符，再交给模型。'}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void (organizeEnabled ? organize() : saveRaw());
          }
        }}
        data-autofocus
      />
      {photo ? (
        <div className="cz-vault-compose__photo">
          <img src={photo.url} alt={photo.name} />
          <span>{photo.name}</span>
          <Button variant="ghost" size="sm" onClick={() => setPhoto(null)}>
            移除
          </Button>
        </div>
      ) : null}
      {error && (
        <p className="cz-vault-compose__error" role="alert">
          {error}
        </p>
      )}
      <div className="cz-vault-main__foot">
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          capture="environment"
          hidden
          onChange={(e) => {
            void pickPhoto(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        <Button
          variant="ghost"
          size="sm"
          className="cz-vault-main__foot-note-btn"
          onClick={() => fileRef.current?.click()}
          disabled={!organizeEnabled || !!busy}
          title={organizeEnabled ? '拍照或选一张图，由模型识别整理' : '整理模型已关闭'}
        >
          <Icon name="image" size={13} />
          拍照整理
        </Button>
        <span className="cz-vault-main__foot-note" />
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={!!busy}>
          取消
        </Button>
        <Button variant="neutral" size="sm" onClick={() => void saveRaw()} disabled={!text.trim() || !!busy}>
          {busy === 'save' ? '保存中…' : '直接保存'}
        </Button>
        {organizeEnabled && (
          <Button variant="primary" size="sm" onClick={() => void organize()} disabled={!hasInput || !!busy}>
            <Icon name="wand" size={13} />
            {busy === 'organize' ? '整理中…' : '整理'}
          </Button>
        )}
      </div>
    </div>
  );
}
