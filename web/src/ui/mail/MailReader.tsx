// 邮件正文：头部（主题、发件人、收件人、时间、账号）+ AI 整理（摘要、验证码复制、要点）+ 远程图片条 + 沙箱 iframe 正文 + 附件。
// 固定宽度的营销邮件：加载后测内容宽度，超出阅读区就整体等比缩放（zoom），不改邮件自身排版。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MailAccount, MailAttachment, MailMessage } from '@cosyee/shared';
import { copyText } from '../../core/browser';
import { formatTotpCode } from '../../core/twofa/totp';
import { Icon } from '../icons/Icon';
import { Badge, Button, IconButton } from '../kit';
import { CountdownRing } from '../twofa/CountdownRing';
import { CopyButton } from './MailCopy';
import { CATEGORY_META, addrText, buildMailDoc, formatSize, fullDate, hasRemoteContent, senderName } from './mailFormat';
import { useAccountOtp, type TwoFaCodeFetcher } from './useAccountOtp';

export interface MailReaderProps {
  message: MailMessage | null;
  loading: boolean;
  error: string | null;
  account: MailAccount | undefined;
  /** 设置里「默认加载远程图片」 */
  remoteDefault: boolean;
  attachment: import('./mailClient').MailClient['attachment'];
  /** 获取关联 2FA 条目当前动态码 */
  twoFaCode?: TwoFaCodeFetcher;
  /** 窄屏两级视图：显示返回按钮 */
  onBack?: () => void;
  onToggleSeen: (seen: boolean) => void;
  seenBusy: boolean;
  onRetry: () => void;
  /** 模型整理失败或缺失时「重新整理」 */
  onRetriage?: () => void;
  retriaging?: boolean;
  retriageError?: string | null;
}

const isImage = (a: MailAttachment) => /^image\//i.test(a.contentType);

/** 纯数字 6/8 位验证码分组显示（482 913），其余原样；复制始终用原值 */
const groupCode = (v: string) => (/^\d{6}$|^\d{8}$/.test(v) ? formatTotpCode(v) : v);

/** 验证码磁贴：整块可点复制，右侧是显眼的复制按钮样式；复制后整块转成功色并回弹 */
function CodeTile({ value, label, primary }: { value: string; label?: string; primary: boolean }) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = window.setTimeout(() => setDone(false), 1600);
    return () => window.clearTimeout(t);
  }, [done]);
  const what = label || '验证码';
  return (
    <button
      type="button"
      className={`cz-mail-code${done ? ' is-done' : ''}`}
      onClick={() => void copyText(value).then((ok) => setDone(ok))}
      title={done ? '已复制' : `点击复制${what}`}
      aria-label={`复制${what} ${value}`}
    >
      <span className="cz-mail-code__main">
        <span className="cz-mail-code__v">{groupCode(value)}</span>
        {label && <span className="cz-mail-code__l">{label}</span>}
      </span>
      <span className={`ui-btn ui-btn--sm ${done ? 'cz-mail-code__act is-done' : primary ? 'ui-btn--primary cz-mail-code__act' : 'cz-mail-code__act'}`} aria-hidden="true">
        <Icon name={done ? 'check' : 'copy'} size={14} />
        {done ? '已复制' : '复制'}
      </span>
      <span className="cz-mail-code__live" aria-live="polite">{done ? `已复制${what}` : ''}</span>
    </button>
  );
}

export function MailReader({ message, loading, error, account, remoteDefault, attachment, twoFaCode, onBack, onToggleSeen, seenBusy, onRetry, onRetriage, retriaging, retriageError }: MailReaderProps) {
  const [images, setImages] = useState<Record<number, string>>({});
  const [fileError, setFileError] = useState(false);
  const active = useRef<AbortController>();
  useEffect(() => {
    if (!message) return;
    const controller = new AbortController();
    active.current = controller;
    const urls = new Set<string>();
    setImages({});
    setFileError(false);
    message.attachments.forEach((file, i) => {
      if (!isImage(file)) return;
      void attachment(message.id, attIndex(file, i), false, controller.signal).then(blob => {
        if (controller.signal.aborted) return;
        const url = URL.createObjectURL(blob);
        urls.add(url);
        setImages(prev => ({ ...prev, [i]: url }));
      }).catch(() => { if (!controller.signal.aborted) setFileError(true); });
    });
    return () => {
      controller.abort();
      urls.forEach(url => URL.revokeObjectURL(url));
    };
  }, [message?.id, message?.attachments, attachment]);

  const download = async (file: MailAttachment, i: number) => {
    const signal = active.current?.signal;
    if (!message || !signal || signal.aborted) return;
    setFileError(false);
    try {
      const blob = await attachment(message.id, attIndex(file, i), true, signal);
      if (signal.aborted) return;
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = file.filename || '附件';
      try { link.click(); } finally { URL.revokeObjectURL(link.href); }
    } catch {
      if (!signal.aborted) setFileError(true);
    }
  };

  const [remoteFor, setRemoteFor] = useState<string | null>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const otp = useAccountOtp(message ? account?.otpItemId : undefined, twoFaCode);
  const remote = !!message && (remoteDefault || remoteFor === message.id);
  const blocked = useMemo(() => !!message?.html && hasRemoteContent(message.html), [message]);
  const doc = useMemo(() => (message?.html ? buildMailDoc(message.html, remote) : ''), [message, remote]);
  const frameRef = useRef<HTMLIFrameElement>(null);

  useEffect(() => setPreview(null), [message?.id]);

  // 内容比阅读区宽时整体缩放；阅读区尺寸变化（拖窗口、切断点）时重算
  const fit = useCallback(() => {
    const f = frameRef.current;
    const d = f?.contentDocument;
    if (!f || !d?.documentElement) return;
    const root = d.documentElement;
    root.style.zoom = '';
    const avail = f.clientWidth;
    const need = Math.max(root.scrollWidth, d.body?.scrollWidth ?? 0);
    if (avail > 0 && need > avail + 1) root.style.zoom = String(Math.max(0.3, avail / need));
  }, []);
  useEffect(() => {
    const f = frameRef.current;
    if (!f || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => fit());
    ro.observe(f);
    return () => ro.disconnect();
  }, [fit, doc]);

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
  const ai = message.ai;
  const cat = ai ? CATEGORY_META[ai.category] : null;
  // 模型没给出验证码时用本地规则识别到的兜底
  const codes = ai?.codes.length ? ai.codes : (message.localCodes ?? []);
  const hasAi = !!ai && (!!ai.summary || ai.facts.length > 0);
  const aiFailed = !ai && (!!message.aiError || !!retriaging || !!retriageError);
  const showAi = hasAi || codes.length > 0 || aiFailed;
  const shown = preview != null ? message.attachments[preview] : null;
  const attIndex = (a: MailAttachment, i: number) => a.index ?? i;

  return (
    <article className="cz-mail-reader" aria-label={message.subject || '（无主题）'}>
      <header className="cz-mail-reader__head">
        <div className="cz-mail-reader__top">
          {onBack && (
            <IconButton onClick={onBack} title="返回列表" aria-label="返回列表"><Icon name="arrow-left" size={16} /></IconButton>
          )}
          <h2 className="cz-mail-reader__subject">{message.subject || '（无主题）'}</h2>
          <Button size="sm" variant="ghost" loading={seenBusy} onClick={() => onToggleSeen(!message.seen)}>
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

      {showAi && (
        <section key={message.id} className="cz-mail-ai" aria-label="AI 整理">
          <div className="cz-mail-ai__eyebrow">
            <Icon name="wand" size={12} className="cz-mail-ai__ic" />
            <span>{ai ? 'AI 整理' : codes.length > 0 ? '本地识别' : 'AI 整理'}</span>
            {cat && <Badge variant={cat.tone}>{cat.name}</Badge>}
          </div>
          {ai?.summary && <p className="cz-mail-ai__sum">{ai.summary}</p>}
          {codes.map((c, i) => (
            <CodeTile key={c.value} value={c.value} label={c.label} primary={i === 0} />
          ))}
          {aiFailed && (
            <div className={`cz-mail-ai__fail${retriaging ? ' is-busy' : ''}`} role={retriaging ? 'status' : 'alert'}>
              <Icon name={retriaging ? 'wand' : 'alert'} size={13} className="cz-mail-ai__fail-ic" />
              <span className="cz-mail-ai__fail-msg">
                {retriaging ? '正在重新整理…' : `整理失败：${retriageError || message.aiError}`}
              </span>
              {onRetriage && (
                <Button size="sm" variant="ghost" loading={retriaging} onClick={onRetriage}>
                  <Icon name="refresh" size={13} />重新整理
                </Button>
              )}
            </div>
          )}
          {ai && ai.facts.length > 0 && (
            <dl className="cz-mail-ai__facts">
              {ai.facts.map((f) => (
                <div key={`${f.label}:${f.value}`} className="cz-mail-ai__fact">
                  <dt>{f.label}</dt>
                  <dd>{f.value}</dd>
                </div>
              ))}
            </dl>
          )}
        </section>
      )}

      {account?.otpItemId && (
        <section className="cz-mail-otp" aria-label="该邮箱动态码">
          <Icon name="key" size={13} className="cz-mail-otp__ic" />
          <span className="cz-mail-otp__label">该邮箱动态码</span>
          {otp.error ? (
            <span className="cz-mail-otp__err">{otp.error}</span>
          ) : (
            <>
              <span className="cz-mail-otp__code">{otp.data ? formatTotpCode(otp.data.code) : '------'}</span>
              {otp.data && <CountdownRing period={otp.data.period} size={20} />}
              <CopyButton value={otp.data?.code ?? ''} what="动态码" disabled={!otp.data} />
            </>
          )}
        </section>
      )}

      {blocked && !remote && (
        <div className="cz-mail-reader__note" role="note">
          <span>已拦截远程图片，防止发件人追踪是否已读</span>
          <Button size="sm" variant="ghost" onClick={() => setRemoteFor(message.id)}>显示图片</Button>
        </div>
      )}

      <div className="cz-mail-reader__body">
        {message.html ? (
          <iframe
            ref={frameRef}
            key={`${message.id}:${remote ? 1 : 0}`}
            className="cz-mail-frame"
            title="邮件正文"
            sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
            referrerPolicy="no-referrer"
            srcDoc={doc}
            onLoad={() => {
              fit();
              // 远程图片晚到会撑宽，图片加载完再量一次
              window.setTimeout(fit, 600);
            }}
          />
        ) : (
          <div className="cz-mail-text">{message.text || '（正文为空）'}</div>
        )}
      </div>

      {shown && preview != null && (
        <div className="cz-mail-preview" role="dialog" aria-label={shown.filename || '附件预览'}>
          <img src={images[preview]} alt={shown.filename} />
          <div className="cz-mail-preview__bar">
            <span className="cz-mail-preview__name">{shown.filename}</span>
            <Button size="sm" variant="neutral" onClick={() => void download(shown, preview)}>
              <Icon name="download" size={13} />下载
            </Button>
            <IconButton size="sm" onClick={() => setPreview(null)} title="关闭预览" aria-label="关闭预览"><Icon name="close" size={14} /></IconButton>
          </div>
        </div>
      )}

      {fileError && <div role="alert" className="cz-mail-err">附件读取失败，请重试</div>}
      {message.attachments.length > 0 && (
        <footer className="cz-mail-reader__files" aria-label="附件">
          {message.attachments.map((a, i) => {
            const label = `${a.filename || '未命名附件'}（${formatSize(a.size)}）`;
            return isImage(a) ? (
              <button key={`${a.filename}-${i}`} type="button" className="cz-mail-file" disabled={!images[i] && !fileError} onClick={() => images[i] ? setPreview(i) : void download(a, i)} title={`预览 ${label}`}>
                <img className="cz-mail-file__thumb" src={images[i]} alt="" loading="lazy" />
                <span className="cz-mail-file__name">{a.filename || '未命名图片'}</span>
                <span className="cz-mail-file__size">{formatSize(a.size)}</span>
              </button>
            ) : (
              <button type="button" key={`${a.filename}-${i}`} className="cz-mail-file" onClick={() => void download(a, i)} title={`下载 ${label}`}>
                <Icon name="paperclip" size={13} />
                <span className="cz-mail-file__name">{a.filename || '未命名附件'}</span>
                <span className="cz-mail-file__size">{formatSize(a.size)}</span>
              </button>
            );
          })}
        </footer>
      )}
    </article>
  );
}
