// 登录对话框里的登录链接操作：主按钮用系统浏览器打开，次按钮在内置浏览器打开（没有面板接收时回退系统浏览器），
// 末尾描边复制方钮；下方一行淡色小字显示链接本身，方便核对。
import { useEffect, useRef, useState } from 'react';
import { copyText } from '../../core/browser';
import { openExternal, openInPanel } from '../browser/links';
import { Icon } from '../icons/Icon';

/** 复制后对勾保持多久（ms） */
const COPIED_MS = 1500;

export function LoginLinkActions({ url }: { url: string }) {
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
    <div className="cz-loginlink">
      <div className="cz-loginlink__btns">
        <a
          href={url}
          target="_blank"
          rel="noreferrer noopener"
          className="cz-acct-dlg__btn cz-acct-dlg__btn--primary cz-loginlink__btn"
          onClick={(e) => {
            e.preventDefault();
            void openExternal(url);
          }}
        >
          <Icon name="open-external" size={14} />
          <span>用系统浏览器打开</span>
        </a>
        <button
          type="button"
          className="cz-acct-dlg__btn cz-loginlink__btn"
          onClick={() => {
            if (!openInPanel(url)) void openExternal(url);
          }}
        >
          <Icon name="globe" size={14} />
          <span>在内置浏览器打开</span>
        </button>
        <button
          type="button"
          className={`cz-acct-dlg__btn cz-loginlink__copy${copied ? ' is-copied' : ''}`}
          aria-label={copied ? '已复制' : '复制登录链接'}
          title={copied ? '已复制' : '复制登录链接'}
          onClick={() => void onCopy()}
        >
          <Icon name={copied ? 'check' : 'copy'} size={14} />
        </button>
      </div>
      <div className="cz-loginlink__url" title={url}>{url}</div>
    </div>
  );
}
