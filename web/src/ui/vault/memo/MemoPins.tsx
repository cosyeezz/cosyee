// 备忘固定片段：正文选中文字后浮出「固定到行」，以及详情里的已固定片段（点按复制、编辑、取消）
// 片段存在条目的 ui 桶：u['pins.<id>'] = { label, text, at }，取消写 null；随条目加密同步
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { Button, Dialog, SegmentedControl, Switch } from '../../kit';
import { defaultVaultMemoClient, type VaultMemoClient } from '../../../core/vault/memoClient';
import { PinCode } from './PinCode';
import { copyPinOtp } from './usePinOtp';
import { Icon } from '../../icons/Icon';
import { copyText } from '../../../core/browser';
import type { VaultPin } from '../../../core/vault/memoTypes';
import { PIN_MAX_COUNT, PIN_MAX_TEXT, newPinId, pinKey, pinLabel } from './memoFormat';

export type PatchUi = (u: Record<string, unknown>) => Promise<void>;

const LABEL_MAX = 80;
const SELECTION_SETTLE_MS = 120;

interface SelectionAnchor {
  text: string;
  /** 相对容器的选区中点 x、上沿 y、下沿 y */
  x: number;
  top: number;
  bottom: number;
  /** 选区上沿到最近滚动容器顶部的距离 */
  roomAbove: number;
}

function scrollParentTop(el: HTMLElement): number {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY;
    if (oy === 'auto' || oy === 'scroll' || oy === 'hidden') return p.getBoundingClientRect().top;
  }
  return 0;
}

/** 监听容器内的文字选区；拖选过程中不显示，选区稳定后给出位置 */
function useContainerSelection(ref: RefObject<HTMLElement | null>): [SelectionAnchor | null, () => void] {
  const [anchor, setAnchor] = useState<SelectionAnchor | null>(null);
  const timer = useRef<number>();

  const read = useCallback(() => {
    const root = ref.current;
    const sel = window.getSelection();
    if (!root || !sel || sel.isCollapsed || sel.rangeCount === 0) return setAnchor(null);
    const range = sel.getRangeAt(0);
    if (!root.contains(range.commonAncestorContainer)) return setAnchor(null);
    const text = sel.toString().trim();
    if (!text) return setAnchor(null);
    const rect = range.getBoundingClientRect();
    const box = root.getBoundingClientRect();
    const half = 52;
    const x = Math.min(Math.max(rect.left + rect.width / 2 - box.left, half), Math.max(box.width - half, half));
    setAnchor({ text, x, top: rect.top - box.top, bottom: rect.bottom - box.top, roomAbove: rect.top - scrollParentTop(root) });
  }, [ref]);

  useEffect(() => {
    const onChange = () => {
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(read, SELECTION_SETTLE_MS);
    };
    document.addEventListener('selectionchange', onChange);
    return () => {
      document.removeEventListener('selectionchange', onChange);
      window.clearTimeout(timer.current);
    };
  }, [read]);

  const clear = useCallback(() => {
    window.getSelection()?.removeAllRanges();
    setAnchor(null);
  }, []);
  return [anchor, clear];
}

/** 包住正文：选中一段后在选区上方浮出「固定到行」 */
export function PinnableNote({
  pins,
  onPatchUi,
  onToast,
  children,
}: {
  pins: VaultPin[];
  onPatchUi: PatchUi;
  onToast: (msg: string) => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [anchor, clear] = useContainerSelection(ref);
  const [busy, setBusy] = useState(false);

  const pin = async () => {
    if (!anchor || busy) return;
    const text = anchor.text;
    if (text.length > PIN_MAX_TEXT) return onToast('选中的内容太长，最多 8 KB');
    if (pins.length >= PIN_MAX_COUNT) return onToast(`每条最多固定 ${PIN_MAX_COUNT} 段`);
    if (pins.some((p) => p.text === text)) {
      clear();
      return onToast('这段已经固定过了');
    }
    setBusy(true);
    try {
      await onPatchUi({ [pinKey(newPinId())]: { label: '', text, at: Date.now() } });
      clear();
      onToast('已固定到行，折叠时可直接复制');
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  // 上方空间不够（贴着滚动区顶部）才放到选区下方
  const below = anchor ? anchor.roomAbove < 40 : false;
  return (
    <div ref={ref} className="cz-vault-pinnable">
      {children}
      {anchor && (
        <button
          type="button"
          className="cz-vault-pinfloat"
          data-below={below || undefined}
          style={{ left: anchor.x, top: below ? anchor.bottom + 6 : anchor.top - 6 }}
          // 按下时保住选区
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void pin()}
          disabled={busy}
        >
          <Icon name="pin" size={12} />
          固定到行
        </button>
      )}
    </div>
  );
}

const emptyDraft = { label: '', text: '', input: '', otp: false, sync: false };

/** 详情里的已固定片段：点按复制；铅笔编辑；× 取消固定 */
export function MemoPinList({
  client = defaultVaultMemoClient,
  itemId = '',
  onUsed,
  pins,
  onPatchUi,
  onToast,
}: {
  client?: VaultMemoClient;
  itemId?: string;
  pins: VaultPin[];
  onPatchUi: PatchUi;
  onToast: (msg: string) => void;
  onUsed: () => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState(emptyDraft);
  const [removing, setRemoving] = useState<VaultPin | null>(null);
  const closeEditor = () => {
    setDraft(emptyDraft);
    setEditing(null);
  };
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  if (pins.length === 0) {
    return <p className="cz-vault-pins__hint">选中正文里的一段，可固定到行上，折叠时一键复制。</p>;
  }

  const canSave = draft.otp ? !!draft.input.trim() || !!pins.find(p => p.id === editing)?.otp : !!draft.text.trim();
  const save = async (p: VaultPin) => {
    if (saving || !canSave) return;
    const label = draft.label.trim();
    const text = draft.otp ? '' : draft.text;
    const input = draft.input.trim();
    const unchanged = draft.otp ? p.otp?.sync === draft.sync && !input : !p.otp && p.text === text;
    if (unchanged && label === p.label) return closeEditor();
    if (!draft.otp && text !== p.text && pins.some(other => other.id !== p.id && other.text === text)) {
      return setError('这段内容已经固定过了');
    }
    setSaving(true);
    try {
      const value = { label, text, at: p.at };
      await onPatchUi({ [pinKey(p.id)]: draft.otp
        ? { ...value, otp: { sync: draft.sync, ...(input && { input }) } }
        : value });
      closeEditor();
      onToast('已保存固定内容');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };
  const remove = async (p: VaultPin) => {
    setRemoving(null);
    try {
      await onPatchUi({ [pinKey(p.id)]: null });
      onToast('已取消固定');
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="cz-vault-pins" aria-label="已固定到行的片段">
      <h3><Icon name="pin" size={14} />已固定<span className="vh-dim">{pins.length}</span></h3>
      <div className="cz-vault-pins__rows">
        {pins.map((p) =>
          editing === p.id ? (
            <form
              key={p.id}
              className="cz-vault-pins__editor"
              onSubmit={e => { e.preventDefault(); void save(p); }}
              onKeyDown={e => {
                if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
                  e.stopPropagation();
                  if (!saving) closeEditor();
                }
              }}
            >
              <SegmentedControl aria-label="固定项类型" size="sm" disabled={saving}
                items={[{ value: 'text', label: '文本' }, { value: 'otp', label: '动态验证码' }]}
                value={draft.otp ? 'otp' : 'text'}
                onChange={mode => {
                  setError('');
                  setDraft({ ...draft, otp: mode === 'otp' });
                }} />
              <label>显示名称
                <input autoFocus placeholder={draft.otp ? '动态验证码' : '留空时显示内容'} maxLength={LABEL_MAX}
                  disabled={saving} value={draft.label}
                  onChange={e => setDraft({ ...draft, label: e.target.value })} />
              </label>
              {draft.otp ? <>
                <label>密钥或 otpauth 链接
                  <input type="password" autoComplete="new-password" spellCheck={false}
                    maxLength={PIN_MAX_TEXT} disabled={saving} value={draft.input}
                    placeholder={p.otp ? '留空保留原密钥' : '输入密钥或粘贴 otpauth 链接'}
                    onChange={e => { setError(''); setDraft({ ...draft, input: e.target.value }); }} />
                </label>
                <label className="cz-vault-pins__sync">同步到「动态验证码」
                  <Switch size="sm" checked={draft.sync} disabled={saving}
                    onCheckedChange={sync => setDraft({ ...draft, sync })} />
                </label>
              </> : <label>内容
                <textarea rows={3} maxLength={PIN_MAX_TEXT} spellCheck={false}
                  disabled={saving} value={draft.text}
                  onChange={e => { setError(''); setDraft({ ...draft, text: e.target.value }); }} />
                {p.otp && <span>保存为文本将移除此项的验证码配置。</span>}
              </label>}
              {error && <span role="alert">{error}</span>}
              <div className="cz-vault-pins__actions">
                <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={closeEditor}>取消</Button>
                <Button type="submit" variant="primary" size="sm" disabled={saving || !canSave}>{saving ? '保存中…' : '保存'}</Button>
              </div>
            </form>
          ) : (
            <span key={p.id} className="cz-vault-pin">
              <button
                type="button"
                className="cz-vault-pin__copy"
                title={p.otp ? '复制当前验证码' : p.text}
                aria-label={`复制「${pinLabel(p)}」${p.otp ? '当前验证码' : ''}`}
                onClick={async () => {
                  try {
                    if (p.otp ? !await copyPinOtp(client, itemId, p.id) : !await copyText(p.text)) return;
                    onUsed();
                    onToast(p.otp ? '已复制验证码' : '已复制固定内容');
                  } catch {
                    onToast('复制失败，请重试');
                  }
                }}
              >
                <Icon name={p.otp ? 'twofa' : 'copy'} size={15} />
                <span className="cz-vault-pin__text">{pinLabel(p)}</span>
                {p.otp && <PinCode client={client} itemId={itemId} id={p.id} period={p.otp.period} />}
              </button>
              <button
                type="button"
                className="vh-mini cz-vault-pin__act"
                aria-label={`编辑固定项「${pinLabel(p)}」`}
                title="编辑固定项" disabled={editing !== null}
                onClick={() => {
                  setDraft({ label: p.label, text: p.text, input: p.otp ? '' : p.text,
                    otp: !!p.otp, sync: p.otp?.sync ?? false });
                  setError('');
                  setEditing(p.id);
                }}
              >
                <Icon name="pencil" size={13} />
              </button>
              <button
                type="button"
                className="vh-mini cz-vault-pin__act"
                aria-label={`取消固定「${pinLabel(p)}」`}
                title="取消固定" disabled={editing !== null}
                onClick={() => p.otp ? setRemoving(p) : void remove(p)}
              >
                <Icon name="close" size={13} />
              </button>
            </span>
          ),
        )}
      </div>
      {removing && <Dialog title="取消固定并移除验证码？" size="sm" dismiss="outside" alert
        onClose={() => setRemoving(null)}
        footer={<>
          <Button variant="ghost" size="sm" onClick={() => setRemoving(null)}>保留</Button>
          <Button variant="danger" size="sm" onClick={() => void remove(removing)}>取消固定并移除</Button>
        </>}>
        <p className="cz-vault-settings__desc">
          将删除「{pinLabel(removing)}」的密钥{removing.otp?.sync ? '，并从动态验证码列表移除' : ''}。请先确认已备份密钥。
        </p>
      </Dialog>}
    </div>
  );
}
