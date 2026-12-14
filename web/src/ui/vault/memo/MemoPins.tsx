// 备忘固定片段：正文选中文字后浮出「固定到行」，以及详情里的已固定片段（点按复制、改名、取消）
// 片段存在条目的 ui 桶：u['pins.<id>'] = { label, text, at }，取消写 null；随条目加密同步
import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode, RefObject } from 'react';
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
      await onPatchUi({ [pinKey(newPinId())]: { label: pinLabel(text), text, at: Date.now() } });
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

/** 详情里的已固定片段：点按复制；铅笔改名；× 取消固定 */
export function MemoPinList({
  onUsed,
  pins,
  onPatchUi,
  onToast,
}: {
  pins: VaultPin[];
  onPatchUi: PatchUi;
  onToast: (msg: string) => void;
  onUsed: () => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');

  if (pins.length === 0) {
    return <p className="cz-vault-pins__hint">选中正文里的一段，可固定到行上，折叠时一键复制。</p>;
  }

  const save = async (p: VaultPin) => {
    const label = draft.trim().slice(0, LABEL_MAX);
    setEditing(null);
    if (!label || label === p.label) return;
    try {
      await onPatchUi({ [pinKey(p.id)]: { label, text: p.text, at: p.at } });
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e));
    }
  };
  const remove = async (p: VaultPin) => {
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
            <input
              key={p.id}
              className="cz-vault-pins__input"
              autoFocus
              value={draft}
              maxLength={LABEL_MAX}
              aria-label="片段名称"
              onChange={(e) => setDraft(e.target.value)}
              onBlur={() => void save(p)}
              onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
                if (e.key === 'Enter') void save(p);
                else if (e.key === 'Escape') {
                  e.stopPropagation();
                  setEditing(null);
                }
              }}
            />
          ) : (
            <span key={p.id} className="cz-vault-pin">
              <button
                type="button"
                className="cz-vault-pin__copy"
                title={p.text}
                aria-label={`复制「${p.label}」`}
                onClick={async () => {
                  if (await copyText(p.text)) {
                    onUsed();
                    onToast(`已复制「${p.label}」`);
                  }
                }}
              >
                <Icon name="copy" size={15} />
                <span className="cz-vault-pin__text">{p.label}</span>
              </button>
              <button
                type="button"
                className="vh-mini cz-vault-pin__act"
                aria-label={`重命名「${p.label}」`}
                title="重命名"
                onClick={() => {
                  setDraft(p.label);
                  setEditing(p.id);
                }}
              >
                <Icon name="pencil" size={13} />
              </button>
              <button
                type="button"
                className="vh-mini cz-vault-pin__act"
                aria-label={`取消固定「${p.label}」`}
                title="取消固定"
                onClick={() => void remove(p)}
              >
                <Icon name="close" size={13} />
              </button>
            </span>
          ),
        )}
      </div>
    </div>
  );
}
