// 邮件模块通用复制按钮：点了显示「已复制」1.5 秒。iconOnly 时用 IconButton（指引链接、通知行里）。
import { useEffect, useState } from 'react';
import { copyText } from '../../core/browser';
import { Icon } from '../icons/Icon';
import { Button, IconButton } from '../kit';

export function CopyButton({ value, what, iconOnly, disabled }: { value: string; what: string; iconOnly?: boolean; disabled?: boolean }) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = window.setTimeout(() => setDone(false), 1500);
    return () => window.clearTimeout(t);
  }, [done]);
  const copy = (e: React.MouseEvent) => {
    e.stopPropagation();
    void copyText(value).then((ok) => setDone(ok));
  };
  if (iconOnly) {
    return (
      <IconButton size="sm" onClick={copy} disabled={disabled} title={done ? '已复制' : `复制${what}`} aria-label={`复制${what}`}>
        <Icon name={done ? 'check' : 'copy'} size={13} />
      </IconButton>
    );
  }
  return (
    <Button size="sm" variant="neutral" onClick={copy} disabled={disabled} aria-label={`复制${what} ${value}`}>
      <Icon name={done ? 'check' : 'copy'} size={13} />
      {done ? '已复制' : '复制'}
    </Button>
  );
}
