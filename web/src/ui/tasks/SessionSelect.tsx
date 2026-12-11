// 会话下拉：提醒任务的目标会话、智能体任务的复用会话、「发回原会话」通知都用它。
// 选项按最近活动排序，标签是「会话名 · 目录末段」；当前值不在列表里（会话已删）时补一项「已不存在」，不悄悄改值。
import { useMemo } from 'react';
import { Select, type SelectOption } from '../kit';
import type { TaskSessionOption } from './types';

const tail = (p: string) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;

export function SessionSelect({
  id,
  value,
  sessions,
  onChange,
  placeholder = '选择会话',
  invalid,
}: {
  id?: string;
  value: string;
  sessions: readonly TaskSessionOption[];
  onChange: (id: string) => void;
  placeholder?: string;
  invalid?: boolean;
}) {
  const options = useMemo<SelectOption[]>(() => {
    const list = sessions.map((s) => ({ value: s.id, label: s.cwd ? `${s.title || '未命名会话'} · ${tail(s.cwd)}` : s.title || '未命名会话' }));
    if (value && !sessions.some((s) => s.id === value)) list.unshift({ value, label: '（会话已不存在）' });
    return list;
  }, [sessions, value]);
  return (
    <Select
      id={id}
      value={value}
      onValueChange={onChange}
      options={options}
      placeholder={placeholder}
      aria-label={placeholder}
      className={invalid ? 'is-invalid' : undefined}
    />
  );
}
