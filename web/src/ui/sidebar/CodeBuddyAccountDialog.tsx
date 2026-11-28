// 添加 CodeBuddy 账号 / 重新登录：两种方式。
// - 复制本机登录（importLocal）：本机 CodeBuddy 已登录时直接复制凭据，立即完成，不用再登录一次（两边共用同一个登录会话）；
// - 网页登录（browser）：后台起隔离的 codebuddy --acp，给出官方登录链接，在浏览器里登录完成后自动结束。
// 本机已登录时默认选「复制本机登录」，否则默认网页登录。网页登录轮询进度，瞬时错误继续重试，404 停止并转失败态。
// 只有点「取消」才会终止登录；重新打开可接续进行中的登录。所有关闭出口走 useMorph 的 requestClose。
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { AccountLogin, CodeBuddyAccountList, CodeBuddyLoginMethod } from '@cosyee/shared';
import { api, ApiError } from '../../core/api';
import { Icon } from '../icons/Icon';
import { useMorph } from '../motion/morph';
import { useFocusTrap } from './useFocusTrap';

export interface CodeBuddyAccountDialogProps {
  /** 重新登录的账号；不传 = 添加新账号 */
  relogin?: { id: string; title: string; active: boolean };
  /** 打开时已有进行中的登录：接着显示它 */
  resume?: AccountLogin | null;
  /** 本机 CodeBuddy 的登录情况（决定能否复制本机登录） */
  localImport?: CodeBuddyAccountList['localImport'] | null;
  onClose: () => void;
  /** 登录成功（列表需要刷新） */
  onDone: (accountId: string | null) => void;
  /** 成功后点「用于新的委派任务」 */
  onSwitch: (accountId: string) => void;
  /** 顶部的「添加到」分段选择（添加新账号且未开始登录时显示） */
  targetSeg?: ReactNode;
  /** false = 不播入场（在添加对话框里切换分组时） */
  enter?: boolean;
}

const POLL_MS = 1000;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const pending = (l: AccountLogin | null | undefined): boolean =>
  !!l && (l.status === 'starting' || l.status === 'waiting');

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* 降级 */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export function CodeBuddyAccountDialog({
  relogin, resume, localImport, onClose, onDone, onSwitch, targetSeg, enter,
}: CodeBuddyAccountDialogProps) {
  const scrimRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const { requestClose } = useMorph(panelRef, { scrimRef, restoreFocus: true, enter });
  useFocusTrap(panelRef);
  const close = (fn: () => void = onClose) => requestClose(fn);

  const reloginId = relogin?.id ?? (resume && pending(resume) && resume.accountId ? resume.accountId : null);
  const reloginTitle = relogin?.title ?? reloginId;

  const localOk = !!localImport?.available;
  // 添加新账号时本机这个账号已经加过了就不能再复制；重新登录时随时可以用本机登录覆盖
  const importBlock = !localOk
    ? '本机 CodeBuddy 没有登录'
    : !reloginId && localImport?.added
      ? '本机登录的账号已经添加过了'
      : null;

  const [method, setMethod] = useState<CodeBuddyLoginMethod>(() => (importBlock ? 'browser' : 'importLocal'));
  const [label, setLabel] = useState('');
  const [login, setLogin] = useState<AccountLogin | null>(resume ?? null);
  const [error, setError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [pollTick, setPollTick] = useState(0);

  const doneFired = useRef(false);
  const copyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  // 轮询进度：瞬时网络错误后继续按间隔重试，恢复后清掉 pollError；404 停止并进入失败态
  useEffect(() => {
    if (!login || !pending(login)) return;
    let alive = true;
    const t = window.setTimeout(() => {
      api.codebuddyLogin(login.loginId).then(
        (next) => {
          if (!alive) return;
          setPollError(null);
          setLogin(next);
        },
        (e) => {
          if (!alive) return;
          if (e instanceof ApiError && e.status === 404) {
            setPollError(null);
            setLogin((cur) => (cur ? { ...cur, status: 'failed', error: msg(e) || '登录不存在或已结束' } : cur));
          } else {
            setPollError(msg(e));
            setPollTick((n) => n + 1);
          }
        },
      );
    }, POLL_MS);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [login, pollTick]);

  useEffect(() => {
    if (login?.status === 'done' && !doneFired.current) {
      doneFired.current = true;
      onDone(login.accountId);
    }
  }, [login, onDone]);

  const canSubmit = !busy && !(method === 'importLocal' && importBlock);

  const start = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    setPollError(null);
    doneFired.current = false;
    try {
      const l = await api.startCodeBuddyLogin({
        method,
        ...(reloginId ? { accountId: reloginId } : { label: label.trim() }),
      });
      setLogin(l);
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };

  const cancel = () => {
    if (login && pending(login)) void api.cancelCodeBuddyLogin(login.loginId).catch(() => {});
    close();
  };

  const onCopyUrl = async () => {
    if (!login?.url) return;
    if (await copyText(login.url)) {
      setCopied(true);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1800);
    }
  };

  const methods: { value: CodeBuddyLoginMethod; label: string; desc: string; block: string | null }[] = [
    {
      value: 'importLocal',
      label: '复制本机登录',
      desc: localOk
        ? `直接使用本机 CodeBuddy 已有的登录${localImport?.nickname ? `（${localImport.nickname}）` : ''}，不用再登录一次`
        : '本机 CodeBuddy 登录后可直接复制，不用再登录一次',
      block: importBlock,
    },
    { value: 'browser', label: '网页登录', desc: '打开 CodeBuddy 官方登录页登录，可登录另一个账号', block: null },
  ];

  const onMethodKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    const dir = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1
      : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1
      : 0;
    if (!dir) return;
    e.preventDefault();
    const usable = methods.filter((m) => !m.block);
    if (usable.length < 2) return;
    const cur = usable.findIndex((m) => m.value === method);
    const next = usable[(cur + dir + usable.length) % usable.length]!;
    setMethod(next.value);
    e.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`[data-method="${next.value}"]`)?.focus();
  };

  const title = reloginTitle ? `重新登录 CodeBuddy：${reloginTitle}` : '添加 CodeBuddy 账号';
  let body: ReactNode;
  let buttons: ReactNode;

  if (!login) {
    body = (
      <>
        {!reloginId && targetSeg}
        <div className={`cz-acct-dlg__pane${enter === false ? ' cz-acct-dlg__swap' : ''}`}>
          <div className="cz-acct-dlg__field">
            <span>登录方式</span>
            <div className="cz-kiro-methods" role="radiogroup" aria-label="登录方式">
              {methods.map((m) => {
                const checked = method === m.value;
                return (
                  <button
                    key={m.value}
                    type="button"
                    role="radio"
                    data-method={m.value}
                    aria-checked={checked}
                    disabled={!!m.block}
                    title={m.block ?? undefined}
                    className={`cz-kiro-method${checked ? ' is-on' : ''}`}
                    onClick={() => {
                      if (m.block) return;
                      setMethod(m.value);
                      if (error) setError(null);
                    }}
                    onKeyDown={onMethodKeyDown}
                  >
                    <span className="cz-kiro-method__head">
                      <span className="cz-kiro-method__label">{m.label}</span>
                    </span>
                    <span className="cz-kiro-method__desc">{m.block && m.value === 'importLocal' && localOk ? m.block : m.desc}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {method === 'importLocal' && !importBlock && (
            <p className="cz-acct-dlg__text cz-acct-dlg__text--muted">
              复制后和本机 CodeBuddy 共用同一个登录会话：在本机退出登录，这里也会失效。
            </p>
          )}

          {!reloginId && (
            <label className="cz-acct-dlg__field">
              <span>备注名（可选）</span>
              <input
                className="cz-acct-dlg__input"
                value={label}
                maxLength={40}
                placeholder="例如：工作 / 个人"
                onChange={(e) => setLabel(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && canSubmit) void start();
                }}
              />
            </label>
          )}
        </div>
      </>
    );
    buttons = (
      <>
        <button type="button" className="cz-acct-dlg__btn" onClick={cancel}>取消</button>
        <button
          type="button"
          className="cz-acct-dlg__btn cz-acct-dlg__btn--primary"
          disabled={!canSubmit}
          onClick={() => void start()}
        >
          {busy ? '正在提交…' : method === 'importLocal' ? (reloginId ? '复制并覆盖' : '复制登录') : '登录'}
        </button>
      </>
    );
  } else if (pending(login)) {
    body = login.status === 'starting' || !login.url ? (
      <p className="cz-acct-dlg__text">正在获取登录链接…</p>
    ) : (
      <div className="cz-agy-steps">
        <div className="cz-agy-step">
          <div className="cz-agy-step__head">在浏览器完成 CodeBuddy 登录</div>
          <p className="cz-acct-dlg__text">
            打开下方链接登录，完成后此窗口会自动更新。想登录另一个账号可把链接复制到无痕窗口。
          </p>
          <div className="cz-agy-step__actions">
            <a
              href={login.url}
              target="_blank"
              rel="noreferrer noopener"
              className="cz-acct-dlg__btn cz-acct-dlg__btn--primary cz-agy-step__link"
            >
              打开登录页
            </a>
            <button type="button" className="cz-acct-dlg__btn cz-agy-step__copy" onClick={() => void onCopyUrl()}>
              <Icon name={copied ? 'check' : 'copy'} size={14} />
              <span>{copied ? '已复制' : '复制链接'}</span>
            </button>
          </div>
        </div>
      </div>
    );
    buttons = <button type="button" className="cz-acct-dlg__btn" onClick={cancel}>取消</button>;
  } else if (login.status === 'done') {
    body = <p className="cz-acct-dlg__text">{method === 'importLocal' && !resume ? '已复制本机登录。' : '登录成功。'}</p>;
    const id = login.accountId;
    buttons = relogin?.active || !id ? (
      <button type="button" className="cz-acct-dlg__btn cz-acct-dlg__btn--primary" onClick={() => close()}>完成</button>
    ) : (
      <>
        <button type="button" className="cz-acct-dlg__btn" onClick={() => close()}>完成</button>
        <button type="button" className="cz-acct-dlg__btn cz-acct-dlg__btn--primary" onClick={() => close(() => onSwitch(id))}>
          用于新的委派任务
        </button>
      </>
    );
  } else {
    body = (
      <p className="cz-acct-dlg__text cz-acct-dlg__text--error" role="alert">
        登录失败：{login.error ?? '未知原因'}
      </p>
    );
    buttons = (
      <>
        <button type="button" className="cz-acct-dlg__btn" onClick={() => close()}>关闭</button>
        <button
          type="button"
          className="cz-acct-dlg__btn cz-acct-dlg__btn--primary"
          disabled={busy}
          onClick={() => {
            setError(null);
            setPollError(null);
            setLogin(null);
          }}
        >
          重试
        </button>
      </>
    );
  }

  return createPortal(
    <div ref={scrimRef} className="cz-acct-dlg__scrim cz-modal-scrim">
      <div ref={panelRef} className="cz-acct-dlg cz-modal" role="dialog" aria-modal="true" aria-label={title}>
        <div className="cz-acct-dlg__title">{title}</div>
        {body}
        {error && <p className="cz-acct-dlg__text cz-acct-dlg__text--error" role="alert">{error}</p>}
        {pollError && <p className="cz-acct-dlg__text cz-acct-dlg__text--error" role="status">读取登录进度失败：{pollError}</p>}
        <div className="cz-acct-dlg__btns">{buttons}</div>
      </div>
    </div>,
    document.body,
  );
}
