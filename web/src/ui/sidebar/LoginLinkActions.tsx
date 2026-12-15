import { BrowserProfilePicker, useBrowserProfiles } from '../browser/useBrowserProfiles';
import { useAuthProfile } from './authProfile';
import { useEffect, useRef, useState } from 'react';
import { copyText } from '../../core/browser';
import { openExternal, openInPanel } from '../browser/links';
import { Icon } from '../icons/Icon';
import { Button, IconButton } from '../kit';
import './accountDialogParts.css';

/** 复制后对勾保持多久（ms） */
const COPIED_MS = 1500;

export function LoginLinkActions({ url }: { url: string }) {
  const browser = useBrowserProfiles();
  const auth = useAuthProfile();
  const selected = auth.profile || 'default';
  const valid = browser.profiles.some(p => p.id === selected);
  const [failed, setFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const onCopy = async () => {
    if (!(await copyText(url))) return;
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), COPIED_MS);
  };

  return (
    <div className="cz-adlg-link">
      <BrowserProfilePicker ariaLabel="授权浏览器身份" profiles={browser.profiles}
        value={selected} onCreateProfile={browser.createProfile}
        onChange={id => { auth.select(id); setFailed(false); }} />
      {browser.loaded && !valid && <span role="alert">请选择有效的浏览器身份</span>}
      {failed && <span role="alert">内置浏览器暂不可用，请重试</span>}
      <div className="cz-adlg-link__btns">
        <Button asChild className="cz-adlg-link__btn">
          <a
            href={url}
            target="_blank"
            rel="noreferrer noopener"
            onClick={(e) => {
              e.preventDefault();
              void openExternal(url);
            }}
          >
            <Icon name="open-external" size={14} />
            <span>用系统浏览器打开</span>
          </a>
        </Button>
        <Button
          variant="primary" disabled={!valid}
          className="cz-adlg-link__btn"
          onClick={() => {
            const ok = openInPanel(url, selected);
            setFailed(!ok);
            if (ok) auth.opened(selected);
          }}
        >
          <Icon name="globe" size={14} />
          <span>一键授权</span>
        </Button>
        <IconButton
          variant="neutral"
          className={`cz-adlg-link__copy${copied ? ' is-copied' : ''}`}
          aria-label={copied ? '已复制' : '复制登录链接'}
          title={copied ? '已复制' : '复制登录链接'}
          onClick={() => void onCopy()}
        >
          <Icon name={copied ? 'check' : 'copy'} size={14} />
        </IconButton>
      </div>
      <div className="cz-adlg-link__url" title={url}>{url}</div>
    </div>
  );
}
