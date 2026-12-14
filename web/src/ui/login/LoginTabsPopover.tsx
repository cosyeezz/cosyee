import { useEffect, useState } from 'react';
import type { BrowserProfileTabs } from '@cosyee/shared';
import { api } from '../../core/api';
import { TabIcon } from '../browser/BrowserTabs';
import { host } from '../browser/TabList';
import { Icon } from '../icons/Icon';
import { Button, IconButton, Popover, PopoverContent, PopoverTrigger } from '../kit';
import { errText } from './loginClient';

function ProfileTabs({ close }: { close: () => void }) {
  const [profiles, setProfiles] = useState<BrowserProfileTabs[]>();
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    void api.browserProfileTabs().then(result => {
      if (active) setProfiles(result.profiles);
    }, e => { if (active) setError(errText(e)); });
    return () => { active = false; };
  }, [attempt]);

  if (error) return <div role="alert">{error} <Button size="sm" onClick={() => { setError(''); retry(n => n + 1); }}>重试</Button></div>;
  if (!profiles) return <>正在读取标签页…</>;
  return profiles.map(({ id, name, running, tabs }) => (
    <section key={id}>
      <div className="vh-login-tabs__head">
        <span className="vh-ellip" title={name}>{name}</span>
        <span>{running ? `${tabs.length} 个标签页` : '未运行'}</span>
      </div>
      {tabs.map(({ targetId, title, url, favicon, owner }) => (
        <button type="button" className="vh-login-tab" key={targetId} title={url} onClick={() => {
          window.dispatchEvent(new CustomEvent('cosyee:browser-focus', { detail: { profile: id, targetId } }));
          close();
        }}>
          <TabIcon url={url} title={title} favicon={favicon} size={16} />
          <span className="vh-row__main">
            <span className="vh-ellip">{title || url}</span>
            <small className="vh-ellip">{host(url)}</small>
          </span>
          {owner.kind !== 'user' && <small>{owner.kind === 'session' ? '主会话' : '子代理'}</small>}
        </button>
      ))}
    </section>
  ));
}

export function LoginTabsPopover() {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <IconButton size="sm" aria-label="浏览器标签页" title="浏览器标签页"><Icon name="globe" size={16} /></IconButton>
      </PopoverTrigger>
      <PopoverContent className="vh-login-tabs" aria-label="浏览器标签页">
        {open && <ProfileTabs close={() => setOpen(false)} />}
      </PopoverContent>
    </Popover>
  );
}
