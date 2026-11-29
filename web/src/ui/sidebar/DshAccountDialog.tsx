// 添加 DeepSeek Harness 账号 / 重新登录：两种方式。
// - DeepSeek 账号（account）：Cosyee 在本机起一个临时回调，给出 DeepSeek 开放平台的授权链接，在浏览器里登录授权后自动完成；
//   余额从开放平台账户读取。授权完成后浏览器会跳回 127.0.0.1，所以要在运行 Cosyee 的这台电脑上打开链接。
// - API Key（apiKey）：填 DeepSeek 开放平台的 API Key，可选自定义 Base URL（兼容 Anthropic 接口的代理）；提交时用官方接口校验，立即完成。
// 远程访问时默认选 API Key。网页登录轮询进度，瞬时错误继续重试，404 停止并转失败态。
// 只有点「取消」才会终止登录；重新打开可接续进行中的登录。所有关闭出口走 useMorph 的 requestClose。
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { AccountLogin, DshLoginMethod } from '@cosyee/shared';
import { api, ApiError } from '../../core/api';
import { Icon } from '../icons/Icon';
import { useMorph } from '../motion/morph';
import { useFocusTrap } from './useFocusTrap';

export interface DshAccountDialogProps {
  /** 重新登录的账号；不传 = 添加新账号 */
  relogin?: { id: string; title: string; active: boolean };
  /** 打开时已有进行中的登录：接着显示它 */
  resume?: AccountLogin | null;
  /** 默认选中的登录方式（重新登录时跟原账号一致） */
  method?: DshLoginMethod;
  /** 远程访问：浏览器回调到不了这台电脑上的 127.0.0.1，默认用 API Key */
  remote?: boolean;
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

/** 前端先挡一下明显填错的 Base URL；服务端会再规范化一次 */
export function dshBaseUrlError(raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return 'Base URL 要写完整地址，例如 https://api.example.com/anthropic';
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return 'Base URL 只支持 http(s) 地址';
  if (u.username || u.password) return 'Base URL 不能带账号密码';
  if (u.search || u.hash) return 'Base URL 不能带查询参数';
  return null;
}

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

export function DshAccountDialog({
  relogin, resume, method: initialMethod, remote = false, onClose, onDone, onSwitch, targetSeg, enter,
}: DshAccountDialogProps) {
  const scrimRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const { requestClose } = useMorph(panelRef, { scrimRef, restoreFocus: true, enter });
  useFocusTrap(panelRef);
  const close = (fn: () => void = onClose) => requestClose(fn);

  const reloginId = relogin?.id ?? (resume && pending(resume) && resume.accountId ? resume.accountId : null);
  const reloginTitle = relogin?.title ?? reloginId;

  const [method, setMethod] = useState<DshLoginMethod>(() => {
    const m = resume?.method;
    if (m === 'account' || m === 'apiKey') return m;
    return initialMethod ?? (remote ? 'apiKey' : 'account');
  });
  const [label, setLabel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [login, setLogin] = useState<AccountLogin | null>(resume ?? null);
  const [error, setError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [pollTick, setPollTick] = useState(0);
  /** 提交时用的方式（成功页的文案按它来，不跟着表单变） */
  const [submitted, setSubmitted] = useState<DshLoginMethod | null>(null);

  const doneFired = useRef(false);
  const copyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  // 轮询进度：瞬时网络错误后继续按间隔重试，恢复后清掉 pollError；404 停止并进入失败态
  useEffect(() => {
    if (!login || !pending(login)) return;
    let alive = true;
    const t = window.setTimeout(() => {
      api.dshLogin(login.loginId).then(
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

  const baseError = method === 'apiKey' ? dshBaseUrlError(baseUrl) : null;
  const canSubmit = !busy && (method !== 'apiKey' || (!!apiKey.trim() && !baseError));

  const start = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    setPollError(null);
    doneFired.current = false;
    const key = method === 'apiKey' ? apiKey.trim() : undefined;
    const base = method === 'apiKey' && baseUrl.trim() ? baseUrl.trim() : undefined;
    try {
      const l = await api.startDshLogin({
        method,
        ...(reloginId ? { accountId: reloginId } : { label: label.trim() }),
        ...(key ? { apiKey: key } : {}),
        ...(base ? { baseUrl: base } : {}),
      });
      // API Key 只在提交成功后清掉，失败时留着方便改
      if (key) setApiKey('');
      setSubmitted(method);
      setLogin(l);
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };

  const cancel = () => {
    if (login && pending(login)) void api.cancelDshLogin(login.loginId).catch(() => {});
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

  const methods: { value: DshLoginMethod; label: string; desc: string }[] = [
    {
      value: 'account',
      label: 'DeepSeek 账号',
      desc: remote
        ? '在运行 Cosyee 的电脑上用浏览器登录授权（会跳回 127.0.0.1）'
        : '在浏览器登录 DeepSeek 开放平台并授权，余额从账户读取',
    },
    { value: 'apiKey', label: 'API Key', desc: '填开放平台的 API Key，可选自定义 Base URL' },
  ];

  const onMethodKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    const dir = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1
      : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1
      : 0;
    if (!dir) return;
    e.preventDefault();
    const cur = methods.findIndex((m) => m.value === method);
    const next = methods[(cur + dir + methods.length) % methods.length]!;
    setMethod(next.value);
    if (error) setError(null);
    e.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`[data-method="${next.value}"]`)?.focus();
  };

  const onEnter = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && canSubmit) void start();
  };

  const title = reloginTitle ? `重新登录 DeepSeek：${reloginTitle}` : '添加 DeepSeek 账号';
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
                    tabIndex={checked ? 0 : -1}
                    className={`cz-kiro-method${checked ? ' is-on' : ''}`}
                    onClick={() => {
                      setMethod(m.value);
                      if (error) setError(null);
                    }}
                    onKeyDown={onMethodKeyDown}
                  >
                    <span className="cz-kiro-method__head">
                      <span className="cz-kiro-method__label">{m.label}</span>
                    </span>
                    <span className="cz-kiro-method__desc">{m.desc}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {method === 'account' && (
            <p className="cz-acct-dlg__text cz-acct-dlg__text--muted">
              DeepSeek 按量计费，委派用量从这个账号的余额里扣。
              {remote ? '远程访问时授权页跳回的 127.0.0.1 在你这台设备上打不开，建议改用 API Key。' : ''}
            </p>
          )}

          {method === 'apiKey' && (
            <>
              <label className="cz-acct-dlg__field">
                <span>DeepSeek API Key</span>
                <input
                  className="cz-acct-dlg__input"
                  type="password"
                  value={apiKey}
                  maxLength={512}
                  placeholder="sk-…"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => {
                    setApiKey(e.target.value);
                    if (error) setError(null);
                  }}
                  onKeyDown={onEnter}
                />
              </label>
              <button
                type="button"
                className={`cz-dsh-adv${showAdvanced || baseUrl ? ' is-open' : ''}`}
                aria-expanded={showAdvanced || !!baseUrl}
                onClick={() => setShowAdvanced((v) => !v)}
              >
                <Icon name="chevron-right" size={12} />
                <span>自定义 Base URL（可选）</span>
              </button>
              {(showAdvanced || !!baseUrl) && (
                <label className="cz-acct-dlg__field cz-dsh-adv__body">
                  <span>Base URL</span>
                  <input
                    className={`cz-acct-dlg__input${baseError ? ' is-invalid' : ''}`}
                    value={baseUrl}
                    maxLength={300}
                    placeholder="留空 = DeepSeek 官方地址"
                    autoComplete="off"
                    spellCheck={false}
                    aria-invalid={!!baseError}
                    onChange={(e) => {
                      setBaseUrl(e.target.value);
                      if (error) setError(null);
                    }}
                    onKeyDown={onEnter}
                  />
                  <span className={`cz-dsh-adv__hint${baseError ? ' is-error' : ''}`}>
                    {baseError ?? '兼容 Anthropic 接口的代理地址；自定义地址不校验 Key、不查询余额'}
                  </span>
                </label>
              )}
            </>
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
                onKeyDown={onEnter}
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
          {busy
            ? method === 'apiKey' ? '正在验证…' : '正在提交…'
            : method === 'apiKey' ? (reloginId ? '更换 Key' : '添加') : '登录'}
        </button>
      </>
    );
  } else if (pending(login)) {
    body = login.status === 'starting' || !login.url ? (
      <p className="cz-acct-dlg__text">正在获取授权链接…</p>
    ) : (
      <div className="cz-agy-steps">
        <div className="cz-agy-step">
          <div className="cz-agy-step__head">在浏览器完成 DeepSeek 授权</div>
          <p className="cz-acct-dlg__text">
            打开下方链接登录 DeepSeek 开放平台并点「授权」，完成后此窗口会自动更新。想登录另一个账号可把链接复制到无痕窗口。
          </p>
          <div className="cz-agy-step__actions">
            <a
              href={login.url}
              target="_blank"
              rel="noreferrer noopener"
              className="cz-acct-dlg__btn cz-acct-dlg__btn--primary cz-agy-step__link"
            >
              打开授权页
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
    const how = submitted ?? (login.method === 'apiKey' ? 'apiKey' : 'account');
    body = <p className="cz-acct-dlg__text">{how === 'apiKey' ? (reloginId ? '已更换 API Key。' : '已添加 API Key。') : '登录成功。'}</p>;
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
