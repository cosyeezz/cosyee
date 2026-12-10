// 邮件正文：头部（主题、发件人、收件人、时间、账号）+ 远程图片拦截条 + 沙箱 iframe 正文 + 附件。
import { useMemo, useState } from 'react';
import type { MailAccount, MailMessage } from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { Button, IconButton } from '../kit';
import { addrText, buildMailDoc, formatSize, fullDate, hasRemoteContent, senderName } from './mailFormat';

export interface MailReaderProps {
  message: MailMessage | null;
  loading: boolean;
  error: string | null;
  account: MailAccount | undefined;
  /** 窄屏两级视图：显示返回按钮 */
  onBack?: () => void;
  onToggleSeen: (seen: boolean) => void;
  seenBusy: boolean;
  onRetry: () => void;
}

export function MailReader({ message, loading, error, account, onBack, onToggleSeen, seenBusy, onRetry }: MailReaderProps) {
  const [remoteFor, setRemoteFor] = useState<string | null>(null);
  const remote = !!message && remoteFor === message.id;
  const blocked = useMemo(() => !!message?.html && hasRemoteContent(message.html), [message]);
  const doc = useMemo(() => (message?.html ? buildMailDoc(message.html, remote) : ''), [message, remote]);

  if (!message) {
    return (
      <div className="cz-mail-reader is-empty">
        {onBack && (
          <div className="cz-mail-reader__bar">
            <IconButton onClick={onBack} title="返回列表" aria-label="返回列表"><Icon name="arrow-left" size={16} /></IconButton>
          </div>
        )}
        {loading ? (
          <div className="cz-mail-reader__skel" aria-busy="true" aria-label="正在读取邮件">
            <span className="ui-skeleton cz-mail-skel--title" />
            <span className="ui-skeleton cz-mail-skel--line" />
            <span className="ui-skeleton ui-skeleton--block cz-mail-skel--body" />
          </div>
        ) : error ? (
          <div className="cz-mail-blank" role="alert">
            <div className="cz-mail-blank__title">读取失败</div>
            <div className="cz-mail-err">{error}</div>
            <Button size="sm" variant="neutral" onClick={onRetry}>重试</Button>
          </div>
        ) : (
          <div className="cz-mail-blank">
            <span className="cz-mail-blank__ic"><Icon name="mail" size={22} /></span>
            <div className="cz-mail-blank__sub">选择一封邮件阅读</div>
          </div>
        )}
      </div>
    );
  }

  const recipients = [...message.to, ...message.cc];
  return (
    <article className="cz-mail-reader" aria-label={message.subject || '（无主题）'}>
      <header className="cz-mail-reader__head">
        <div className="cz-mail-reader__top">
          {onBack && (
            <IconButton onClick={onBack} title="返回列表" aria-label="返回列表"><Icon name="arrow-left" size={16} /></IconButton>
          )}
          <h2 className="cz-mail-reader__subject">{message.subject || '（无主题）'}</h2>
          <Button
            size="sm"
            variant="ghost"
            loading={seenBusy}
            onClick={() => onToggleSeen(!message.seen)}
          >
            {message.seen ? '标为未读' : '标为已读'}
          </Button>
        </div>
        <div className="cz-mail-reader__meta">
          <span className="cz-mail-reader__from" title={message.from ? addrText(message.from) : undefined}>
            <b>{senderName(message.from)}</b>
            {message.from?.address && message.from.name.trim() && <span className="cz-mail-reader__addr">{message.from.address}</span>}
          </span>
          <span className="cz-mail-reader__date">{fullDate(message.date)}</span>
        </div>
        <div className="cz-mail-reader__meta cz-mail-reader__meta--sub">
          {recipients.length > 0 && (
            <span className="cz-mail-reader__to" title={recipients.map(addrText).join('\n')}>
              发给 {recipients.map((a) => a.name.trim() || a.address).join('、')}
            </span>
          )}
          {account && (
            <span className="cz-mail-acct" style={{ '--acct': account.color } as React.CSSProperties}>
              <span className="cz-mail-acct__dot" aria-hidden="true" />
              {account.label || account.email}
            </span>
          )}
        </div>
      </header>

      {blocked && !remote && (
        <div className="cz-mail-reader__note" role="note">
          <span>已拦截远程图片，防止发件人追踪是否已读</span>
          <Button size="sm" variant="ghost" onClick={() => setRemoteFor(message.id)}>显示图片</Button>
        </div>
      )}

      <div className="cz-mail-reader__body">
        {message.html ? (
          <iframe
            key={`${message.id}:${remote ? 1 : 0}`}
            className="cz-mail-frame"
            title="邮件正文"
            sandbox="allow-popups allow-popups-to-escape-sandbox"
            referrerPolicy="no-referrer"
            srcDoc={doc}
          />
        ) : (
          <div className="cz-mail-text">{message.text || '（正文为空）'}</div>
        )}
      </div>

      {message.attachments.length > 0 && (
        <footer className="cz-mail-reader__files" aria-label="附件">
          {message.attachments.map((a, i) => (
            <span key={`${a.filename}-${i}`} className="cz-mail-file" title={`${a.filename}（${a.contentType}）`}>
              <Icon name="paperclip" size={13} />
              <span className="cz-mail-file__name">{a.filename || '未命名附件'}</span>
              <span className="cz-mail-file__size">{formatSize(a.size)}</span>
            </span>
          ))}
        </footer>
      )}
    </article>
  );
}
