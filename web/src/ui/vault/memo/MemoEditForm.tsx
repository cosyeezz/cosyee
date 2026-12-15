// 条目编辑表单：编辑已有条目与「整理预览」共用。🔒 值只在这里输入，不回显明文。
import { useMemo, useState, type KeyboardEvent } from 'react';
import type { BrowserProfileStatus, KeepLoginItem } from '@cosyee/shared';
import { BrowserProfilePicker } from '../../browser/useBrowserProfiles';
import { Button, Chip, IconButton, TextField } from '../../kit';
import { Icon } from '../../icons/Icon';
import { MdEditor } from '../../mdEditor/MdEditor';
import type { VaultDraft, VaultItemView, VaultTypeView } from '../../../core/vault/memoTypes';
import { itemHost } from './MemoRow';

export interface MemoFormValues {
  title: string;
  tags: string[];
  types: string[];
  note: string;
  /** 非敏感参数，键形如 "login.url" */
  params: Record<string, string>;
  /** 敏感参数的新值；未改的不出现 */
  secrets: Record<string, string>;
  /** 预览里新加的敏感自定义字段 */
  extraSecrets: { name: string; value: string }[];
}

export interface MemoEditFormProps {
  mode: 'edit' | 'create' | 'draft';
  initial: Pick<MemoFormValues, 'title' | 'tags' | 'types' | 'note'> & { params: Record<string, unknown> };
  types: VaultTypeView[];
  /** 编辑时：敏感参数是否已有值，key 为 "type.param" */
  sensitiveHas?: Record<string, boolean>;
  /** 整理预览：模型识别出的秘密槽位（只显示圆点） */
  secretSlots?: VaultDraft['secretSlots'];
  busy?: boolean;
  error?: string | null;
  submitLabel: string;
  onSubmit: (values: MemoFormValues) => void;
  onCancel: () => void;
  storageKey: string;
  editingId?: string;
  existingItems?: readonly VaultItemView[];
  keepLoginItems?: readonly KeepLoginItem[];
  browserProfiles?: readonly BrowserProfileStatus[];
  onCreateProfile?: (name: string) => Promise<BrowserProfileStatus>;
}

const SELECTABLE = (t: VaultTypeView) => t.key !== 'otp';

function extractHost(raw?: string): string {
  const s = raw?.trim();
  if (!s) return '';
  try {
    return new URL(/^[a-z]+:\/\//i.test(s) ? s : `https://${s}`).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
}

function stringParams(params: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(params ?? {})) {
    if (typeof v === 'string') out[k] = v;
    else if (typeof v === 'number') out[k] = String(v);
  }
  return out;
}

export function MemoEditForm({
  mode,
  initial,
  types,
  sensitiveHas = {},
  secretSlots = [],
  busy = false,
  error,
  submitLabel,
  onSubmit,
  onCancel,
  storageKey,
  editingId,
  existingItems = [],
  keepLoginItems = [],
  browserProfiles = [],
  onCreateProfile,
}: MemoEditFormProps) {
  const [title, setTitle] = useState(initial.title);
  const [tags, setTags] = useState<string[]>(initial.tags);
  const [tagInput, setTagInput] = useState('');
  const [selTypes, setSelTypes] = useState<string[]>(initial.types);
  const [note, setNote] = useState(initial.note);
  const [params, setParams] = useState<Record<string, string>>(() => stringParams(initial.params));
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [extras, setExtras] = useState<{ name: string; value: string }[]>([]);
  const [creatingDedicated, setCreatingDedicated] = useState(false);

  const curHost = useMemo(() => extractHost(params['login.url']), [params]);
  const curProfile = (params['login.profile'] ?? '').trim();
  const curUser = (params['login.username'] ?? '').trim();

  const suggestedProfileName = useMemo(() => {
    const site = curHost ? curHost.split('.')[0] : '';
    const who = curUser.split('@')[0] || title.trim() || '新账号';
    return [site, who].filter(Boolean).join('-').slice(0, 32);
  }, [curHost, curUser, title]);

  const conflictOwner = useMemo(() => {
    if (!selTypes.includes('login') || !curHost || !curProfile) return null;
    for (const it of existingItems) {
      if (it.id === editingId || !it.types.includes('login')) continue;
      if (itemHost(it).toLowerCase() !== curHost) continue;
      const otherProfile = (typeof it.params['login.profile'] === 'string' && it.params['login.profile'].trim()) || 'default';
      if (otherProfile === curProfile) {
        const u = typeof it.params['login.username'] === 'string' ? it.params['login.username'].trim() : '';
        return it.title?.trim() || u || curHost;
      }
    }
    for (const k of keepLoginItems) {
      if (k.source === 'social' || (editingId && k.vaultItemId === editingId)) continue;
      if (k.profile !== curProfile) continue;
      if (k.expectHost.replace(/^www\./, '').toLowerCase() !== curHost) continue;
      if (curUser && k.account && k.account.toLowerCase() === curUser.toLowerCase()) continue;
      return k.account || k.name || curHost;
    }
    return null;
  }, [selTypes, curHost, curProfile, curUser, existingItems, editingId, keepLoginItems]);

  const createDedicatedProfile = async () => {
    if (!onCreateProfile || creatingDedicated) return;
    setCreatingDedicated(true);
    try {
      const created = await onCreateProfile(suggestedProfileName || '独立身份');
      setParams((prev) => ({ ...prev, 'login.profile': created.id }));
    } catch {
      /* 错误可由外层或选择器重试处理 */
    } finally {
      setCreatingDedicated(false);
    }
  };

  const slotByKey = useMemo(() => new Map(secretSlots.filter((s) => s.key).map((s) => [s.key!, s])), [secretSlots]);
  const namedSlots = secretSlots.filter((s) => !s.key && s.name);
  const typeDefs = types.filter((t) => selTypes.includes(t.key));

  const addTag = () => {
    const v = tagInput.trim().replace(/^#/, '');
    if (v && !tags.includes(v)) setTags([...tags, v]);
    setTagInput('');
  };
  const onTagKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
      e.preventDefault();
      addTag();
    } else if (e.key === 'Backspace' && !tagInput && tags.length) {
      setTags(tags.slice(0, -1));
    }
  };

  const toggleType = (key: string) =>
    setSelTypes((cur) => (cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key]));

  const submit = () => {
    if (busy) return;
    const finalTags = tagInput.trim() ? [...tags, tagInput.trim().replace(/^#/, '')] : tags;
    onSubmit({
      title: title.trim(),
      tags: finalTags,
      types: selTypes,
      note,
      params,
      secrets: Object.fromEntries(Object.entries(secrets).filter(([, v]) => v !== '')),
      extraSecrets: extras.filter((x) => x.name.trim() && x.value),
    });
  };

  return (
    <form
      className="cz-vault-form"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="cz-vault-form__row">
        <label className="cz-vault-form__label" htmlFor="vault-form-title">标题</label>
        <TextField
          id="vault-form-title"
          size="sm"
          value={title}
          placeholder="比如：公司 VPN 账号"
          onChange={(e) => setTitle(e.target.value)}
          data-autofocus
        />
      </div>

      <div className="cz-vault-form__row">
        <span className="cz-vault-form__label">类型</span>
        <div className="cz-vault-form__chips">
          {types.filter(SELECTABLE).map((t) => (
            <Chip
              key={t.key}
              size="sm"
              variant={selTypes.includes(t.key) ? 'accent' : 'neutral'}
              aria-pressed={selTypes.includes(t.key)}
              onClick={() => toggleType(t.key)}
            >
              {t.label}
            </Chip>
          ))}
        </div>
      </div>

      <div className="cz-vault-form__row">
        <label className="cz-vault-form__label" htmlFor="vault-form-tag">标签</label>
        <div className="cz-vault-form__chips">
          {tags.map((t) => (
            <Chip key={t} size="sm" onClick={() => setTags(tags.filter((x) => x !== t))} aria-label={`移除标签 ${t}`}>
              {t}
              <Icon name="close" size={10} />
            </Chip>
          ))}
          <input
            id="vault-form-tag"
            className="cz-vault-form__tag-input"
            value={tagInput}
            placeholder={tags.length ? '' : '回车添加'}
            onChange={(e) => setTagInput(e.target.value)}
            onKeyDown={onTagKey}
            onBlur={addTag}
          />
        </div>
      </div>

      {typeDefs.flatMap((t) => {
        const paramList = t.key === 'login' && !t.params.some((p) => p.key === 'profile')
          ? [...t.params, { key: 'profile', label: '浏览器身份', kind: 'text' as const, sensitive: false }]
          : t.params;
        return paramList
          .filter((p) => p.kind !== 'otp-seed')
          .map((p) => {
            const key = `${t.key}.${p.key}`;
            const id = `vault-form-${key}`;
            if (key === 'login.profile') {
              return (
                <div className="cz-vault-form__row" key={key}>
                  <span className="cz-vault-form__label">{p.label}</span>
                  <BrowserProfilePicker
                    allowEmpty
                    ariaLabel={p.label}
                    value={params[key] ?? ''}
                    onChange={(v) => setParams({ ...params, [key]: v })}
                    profiles={browserProfiles}
                    onCreateProfile={onCreateProfile}
                    suggestedName={suggestedProfileName}
                    disabled={busy}
                  />
                  {conflictOwner && (
                    <div className="cz-vault-form__warn" role="status">
                      <span>同站点的「{conflictOwner}」也在该身份下，共用会互相顶号。</span>
                      {onCreateProfile && (
                        <Button
                          type="button"
                          size="sm"
                          variant="neutral"
                          loading={creatingDedicated}
                          disabled={busy || creatingDedicated}
                          onClick={() => void createDedicatedProfile()}
                        >
                          一键新建专属身份
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              );
            }
            if (p.sensitive) {
              const slot = slotByKey.get(key);
              if (slot) {
                return (
                  <div className="cz-vault-form__row" key={key}>
                    <span className="cz-vault-form__label">
                      <Icon name="lock" size={11} /> {p.label}
                    </span>
                    <span className="cz-vault-draft__secret" title="已在本地识别，模型看不到原值">
                      ••••••••
                      <span className="cz-vault-draft__secret-hint">已在本地识别</span>
                    </span>
                  </div>
                );
              }
              return (
                <div className="cz-vault-form__row" key={key}>
                  <label className="cz-vault-form__label" htmlFor={id}>
                    <Icon name="lock" size={11} /> {p.label}
                  </label>
                  <TextField
                    id={id}
                    size="sm"
                    type="password"
                    autoComplete="new-password"
                    value={secrets[key] ?? ''}
                    placeholder={sensitiveHas[key] ? '已保存，留空不修改' : '可留空，之后再补'}
                    onChange={(e) => setSecrets({ ...secrets, [key]: e.target.value })}
                  />
                </div>
              );
            }
            return (
              <div className="cz-vault-form__row" key={key}>
                <label className="cz-vault-form__label" htmlFor={id}>{p.label}</label>
                <TextField
                  id={id}
                  size="sm"
                  type={p.kind === 'url' ? 'url' : 'text'}
                  value={params[key] ?? ''}
                  onChange={(e) => setParams({ ...params, [key]: e.target.value })}
                />
              </div>
            );
          });
      })}

      {namedSlots.map((s) => (
        <div className="cz-vault-form__row" key={s.placeholder}>
          <span className="cz-vault-form__label">
            <Icon name="lock" size={11} /> {s.name}
          </span>
          <span className="cz-vault-draft__secret" title="已在本地识别，模型看不到原值">
            ••••••••
            <span className="cz-vault-draft__secret-hint">已在本地识别</span>
          </span>
        </div>
      ))}

      {extras.map((x, i) => (
        <div className="cz-vault-form__row" key={i}>
          <TextField
            size="sm"
            aria-label="秘密字段名"
            className="cz-vault-form__label-input"
            value={x.name}
            placeholder="字段名"
            onChange={(e) => setExtras(extras.map((y, j) => (j === i ? { ...y, name: e.target.value } : y)))}
          />
          <div className="cz-vault-form__inline">
            <TextField
              size="sm"
              type="password"
              autoComplete="new-password"
              aria-label="秘密值"
              value={x.value}
              placeholder="值"
              onChange={(e) => setExtras(extras.map((y, j) => (j === i ? { ...y, value: e.target.value } : y)))}
            />
            <IconButton
              aria-label="移除这个秘密字段"
              variant="ghost"
              size="sm"
              onClick={() => setExtras(extras.filter((_, j) => j !== i))}
            >
              <Icon name="trash" size={13} />
            </IconButton>
          </div>
        </div>
      ))}
      {mode !== 'edit' && (
        <div className="cz-vault-form__row">
          <span />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="cz-vault-form__add"
            onClick={() => setExtras([...extras, { name: '', value: '' }])}
          >
            <Icon name="plus" size={12} />
            添加秘密字段
          </Button>
        </div>
      )}

      <div className="cz-vault-form__md">
        <MdEditor value={note} onChange={setNote} storageKey={storageKey} initialMode="edit" variant="vault" />
      </div>

      {error && (
        <p className="cz-vault-compose__error" role="alert">
          {error}
        </p>
      )}

      <div className="cz-vault-main__foot">
        {mode === 'draft' && <span className="cz-vault-main__foot-note">秘密值只在本机替换，不会发给模型</span>}
        <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
          取消
        </Button>
        <Button type="submit" variant="primary" size="sm" disabled={busy}>
          {busy ? '保存中…' : submitLabel}
        </Button>
      </div>
    </form>
  );
}
