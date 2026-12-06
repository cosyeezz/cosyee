// 顶栏工具箱右侧的外观按钮：图标随当前选择（跟随系统 = 半圆、浅色 = 太阳、深色 = 月亮），
// 点开三选一菜单。选择保存在本机浏览器（core/theme.ts），立即生效，不刷新页面。
import { useEffect, useState } from 'react';
import { getThemePref, onThemePref, setThemePref, type ThemePref } from '../../core/theme';
import { Icon, type IconName } from '../icons/Icon';
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuTrigger } from '../kit/DropdownMenu';

const OPTIONS: { value: ThemePref; label: string; icon: IconName }[] = [
  { value: 'system', label: '跟随系统', icon: 'theme-auto' },
  { value: 'light', label: '浅色', icon: 'sun' },
  { value: 'dark', label: '深色', icon: 'moon' },
];

export function ThemeButton({ className = 'cz-shell__expand' }: { className?: string }) {
  const [pref, setPref] = useState<ThemePref>(getThemePref);
  const [open, setOpen] = useState(false);
  useEffect(() => onThemePref(setPref), []);
  const cur = OPTIONS.find((o) => o.value === pref) ?? OPTIONS[0];
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button type="button" className={className} title={`外观：${cur.label}`} aria-label="外观" aria-pressed={open}>
          <Icon name={cur.icon} size={18} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="cz-theme-menu" aria-label="外观">
        {OPTIONS.map((o) => (
          <DropdownMenuCheckboxItem key={o.value} checked={pref === o.value} onSelect={() => setThemePref(o.value)}>
            <Icon name={o.icon} size={14} />
            <span className="ui-menu__label">{o.label}</span>
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
