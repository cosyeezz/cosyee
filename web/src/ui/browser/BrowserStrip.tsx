import type { ReactNode } from 'react';
import type { BrowserDisplay, BrowserStateMsg } from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { Popover, PopoverTrigger, PopoverContent } from '../kit';

interface BrowserStripProps {
  state: Omit<BrowserStateMsg, 'type'> | null;
  display: BrowserDisplay | null;
  busy: boolean;
  notice?: ReactNode;
  onFront: () => void;
  onHide: () => void;
  onTogglePick: () => void;
  onClose: () => void;
}

export function BrowserStrip({ state, display, busy, notice, onFront, onHide, onTogglePick, onClose }: BrowserStripProps) {
  const shown = (state?.display ?? display) === 'front';
  const picking = !!state?.picking;
  const close = <button type="button" onClick={onClose} aria-label="关闭浏览器控制"><Icon name="close" size={15} />关闭控制</button>;
  if (notice) return <div className="cz-native-tools cz-native-notice">{notice}{close}</div>;
  return <Popover>
    <PopoverTrigger asChild>
      <button className="cz-native-trigger" type="button" aria-label="浏览器操作" title="浏览器操作">
        <Icon name={picking ? 'pick' : 'globe'} size={17} />
      </button>
    </PopoverTrigger>
    <PopoverContent className="cz-native-tools" align="end" side="top">
      <button type="button" disabled={busy} aria-pressed={picking} onClick={onTogglePick}>
        <Icon name="pick" size={15} />{picking ? '退出抓取' : '抓取元素'}
      </button>
      <button type="button" disabled={busy} onClick={shown ? onHide : () => onFront()}>
        <Icon name={shown ? 'window-restore' : 'maximize'} size={15} />{shown ? '收起' : '显示'}
      </button>
      {close}
    </PopoverContent>
  </Popover>;
}
