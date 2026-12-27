import { useEffect, useRef, useState } from 'react';
import { useDismiss } from '../sidebar/useDismiss';

export function AccountEdit({ initial, tags, save, close }: {
  initial: string;
  tags?: string[];
  save(value: string): Promise<void>;
  close(): void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const field = tags ? '类型' : '备注名';
  useDismiss(true, box, close);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  const finish = () => {
    const el = box.current;
    if (!el?.isConnected) return;
    if (el.contains(document.activeElement)) {
      const more = el.closest('[data-row]')?.querySelector<HTMLButtonElement>('.cz-am-more:not(:disabled)');
      if (more && more.tabIndex >= 0 && !more.closest('[inert]')) more.focus({ preventScroll: true });
    }
    close();
  };
  const submit = async () => {
    if (busy) return;
    if (tags && value.trim() && !/^[a-z0-9_-]{1,16}$/i.test(value.trim())) {
      setError('类型限 1–16 位字母、数字、下划线或短横线');
      input.current?.focus();
      return;
    }
    setBusy(true);
    setError('');
    const submitted = value;
    try {
      await save(submitted.trim());
      // 允许保存期间继续输入；旧回执不能收起新草稿或重开的编辑器。
      if (input.current?.value === submitted) finish();
    } catch {
      if (input.current?.value === submitted) {
        setError(`${field}保存失败`);
        if (box.current?.contains(document.activeElement)) input.current.focus();
      }
    } finally { setBusy(false); }
  };
  return <div className="cz-acct-card__edit" ref={box} onKeyDown={e => {
    if (e.key !== 'Escape' && e.key !== 'Enter') return;
    e.stopPropagation();
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === 'Escape') { e.preventDefault(); finish(); }
    else if (e.target === input.current) { e.preventDefault(); void submit(); }
  }}>
    <input ref={input} aria-label={`修改${field}`} className="cz-acct-card__input" value={value}
      maxLength={tags ? undefined : 40} list={tags ? 'cz-mg-tags' : undefined}
      onChange={e => { setValue(e.target.value); setError(''); }} />
    {tags && <datalist id="cz-mg-tags">{tags.map(tag => <option key={tag} value={tag} />)}</datalist>}
    <button type="button" className="cz-acct-mgr__btn" aria-label={`保存${field}`} aria-disabled={busy} onClick={submit}>{busy ? '保存中' : '保存'}</button>
    <button type="button" className="cz-acct-mgr__btn" aria-label="取消修改" onClick={finish}>取消</button>
    {error && <span role="alert">{error}</span>}
  </div>;
}
