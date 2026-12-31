import { useEffect, useRef, useState } from 'react';
import { DELEGATE_MAX_RUNS_LIMIT } from '@cosyee/shared';
import { Button } from '../kit';
import { useDismiss } from '../sidebar/useDismiss';

export function AccountEdit({ initial, field = '名称', save, close }: {
  initial: string;
  field?: '名称' | '备注' | '并发上限';
  save(value: string): Promise<void>;
  close(): void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(initial);
  const [error, setError] = useState('');
  const lock = useRef(false);
  const inline = field === '名称';
  const finish = () => {
    lock.current = true;
    const row = box.current?.closest('[data-row]');
    const restore = inline && document.activeElement === input.current;
    close();
    if (restore) requestAnimationFrame(() => {
      if (row?.isConnected && !row.closest('[inert]') && document.activeElement === document.body) {
        row.querySelector<HTMLButtonElement>('.cz-am-name:not(:disabled)')?.focus();
      }
    });
  };
  useDismiss(inline, box, finish, { escOnly: true, modal: true });
  useEffect(() => { input.current?.focus(); input.current?.select(); }, []);
  useEffect(() => {
    if (!inline) return;
    // 已提交后外点可立即重开；未提交仍由 blur 保存，失败时保留草稿。
    const outside = (e: PointerEvent) => {
      if (lock.current && !box.current?.contains(e.target as Node)) close();
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [inline, close]);
  const submit = async () => {
    if (lock.current) return;
    const text = value.trim();
    if (text === initial) return finish();
    if (field === '并发上限' && text && (!/^\d+$/.test(text) || +text < 1 || +text > DELEGATE_MAX_RUNS_LIMIT)) return setError(`请输入 1 至 ${DELEGATE_MAX_RUNS_LIMIT} 的整数，或留空`);
    lock.current = true;
    try {
      await save(text);
      if (input.current?.value === value) finish(); else lock.current = false;
    } catch {
      lock.current = false;
      if (input.current?.value === value) setError(`${field}保存失败`);
    }
  };
  return <div className={inline ? 'mc-rename' : 'mc-editor'} ref={box} onKeyDown={e => {
    if (e.key === 'Escape' && !inline) return;
    e.stopPropagation();
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === 'Escape') { e.preventDefault(); finish(); }
    if (e.key === 'Enter') { e.preventDefault(); void submit(); }
  }}>
    {!inline && <strong>{field}</strong>}
    <input ref={input} aria-label={inline ? '修改名称' : field} value={value} maxLength={40}
      inputMode={field === '并发上限' ? 'numeric' : 'text'} placeholder={field === '并发上限' ? '留空使用默认值' : undefined}
      onBlur={inline ? submit : undefined} onChange={e => { setValue(e.target.value); setError(''); }} />
    {!inline && <Button size="sm" onClick={submit}>保存</Button>}
    {error && <span role="alert">{error}</span>}
  </div>;
}
