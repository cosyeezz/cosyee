// 添加 Pi 账号 / 重新登录。一个 Pi 账号 = 一个模型提供方的凭据，三种方式：
// - 订阅登录（OAuth）：选提供方 → 服务端在后台跑 Pi 自己的登录流程，把登录链接 / 设备码 / 要用户回答的问题（选登录方式、粘贴授权码）交给这里；
// - API Key：选提供方 → 填 Key；
// - 自定义接口：OpenAI 兼容地址 + Key，模型列表不填就从 {地址}/models 读。
// Key 提交后立即清空本地 state；登录进度每秒轮询，瞬时错误继续重试，404 转失败态。只有点「取消」才终止登录，重新打开可接续。
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { PI_CUSTOM_PROVIDER, PI_PROVIDERS, type AccountLogin, type AccountLoginPrompt, type PiLoginMethod } from '@cosyee/shared';
import { api, ApiError } from '../../core/api';
import { Icon } from '../icons/Icon';
import { useMorph } from '../motion/morph';
import { useFocusTrap } from './useFocusTrap';

export interface PiReloginTarget {
  id: string;
  title: string;
  active: boolean;
  /** 原账号的提供方与凭据类型：重新登录沿用 */
  provider?: string;
  authType?: PiLoginMethod;
}

export interface PiAccountDialogProps {
  /** 重新登录的账号；不传 = 添加新账号 */
  relogin?: PiReloginTarget;
  /** 打开时已有进行中的登录：接着显示它 */
  resume?: AccountLogin | null;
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

const METHODS: { value: PiLoginMethod; label: string; desc: string }[] = [
  { value: 'oauth', label: '订阅登录', desc: '用 Claude / ChatGPT / Copilot 等订阅账号授权，不按量计费' },
  { value: 'apiKey', label: 'API Key', desc: '用模型提供方的 API Key 按量计费' },
  { value: 'custom', label: '自定义接口', desc: '任意 OpenAI 兼容接口（地址 + Key），如自建网关或中转' },
];

const providersFor = (method: PiLoginMethod) =>
  method === 'oauth' ? PI_PROVIDERS.filter((p) => p.oauth) : method === 'apiKey' ? PI_PROVIDERS.filter((p) => p.apiKey) : [];

const providerName = (id: string | null | undefined) =>
  id === PI_CUSTOM_PROVIDER ? '自定义接口' : PI_PROVIDERS.find((p) => p.id === id)?.name ?? id ?? '';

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

/** 登录流程里的一个提问：选项用按钮，文字 / 授权码用输入框 */
function PromptView({ prompt, busy, onAnswer }: { prompt: AccountLoginPrompt; busy: boolean; onAnswer: (value: string) => void }) {
  const [value, setValue] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    setValue('');
    if (prompt.kind !== 'select') inputRef.current?.focus();
  }, [prompt.id, prompt.kind]);

  if (prompt.kind === 'select') {
    return (
      <div className="cz-agy-step">
        <div className="cz-agy-step__head">{prompt.message}</div>
        <div className="cz-kiro-methods" role="group" aria-label={prompt.message}>
          {(prompt.options ?? []).map((o) => (
            <button key={o.id} type="button" className="cz-kiro-method" disabled={busy} onClick={() => onAnswer(o.id)}>
              <span className="cz-kiro-method__head"><span className="cz-kiro-method__label">{o.label}</span></span>
              {o.description && <span className="cz-kiro-method__desc">{o.description}</span>}
            </button>
          ))}
        </div>
      </div>
    );
  }
  const submit = () => {
    if (busy) return;
    const v = value;
    // 授权码 / 密码提交后马上清掉
    setValue('');
    onAnswer(v);
  };
  return (
    <div className="cz-agy-step">
      <label className="cz-acct-dlg__field">
        <span className="cz-pi-prompt__msg">{prompt.message}</span>
        <div className="cz-acct-dlg__row">
          <input
            ref={inputRef}
            className="cz-acct-dlg__input"
            type={prompt.kind === 'secret' ? 'password' : 'text'}
            value={value}
            maxLength={8000}
            placeholder={prompt.placeholder ?? (prompt.kind === 'code' ? '粘贴授权码或浏览器地址栏里的完整回调网址' : '')}
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                submit();
              }
            }}
          />
          <button type="button" className="cz-acct-dlg__btn cz-acct-dlg__btn--primary" disabled={busy || (prompt.kind === 'code' && !value.trim())} onClick={submit}>
            {busy ? '提交中…' : '提交'}
          </button>
        </div>
      </label>
    </div>
  );
}

export function PiAccountDialog({ relogin, resume, onClose, onDone, onSwitch, targetSeg, enter }: PiAccountDialogProps) {
  const scrimRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const { requestClose } = useMorph(panelRef, { scrimRef, restoreFocus: true, enter });
  useFocusTrap(panelRef);
  const close = (fn: () => void = onClose) => requestClose(fn);

  const reloginId = relogin?.id ?? (resume && pending(resume) && resume.accountId ? resume.accountId : null);
  const reloginTitle = relogin?.title ?? reloginId;
  /** 重新登录：提供方和方式固定为原账号的 */
  const fixedProvider = relogin?.provider ?? null;
  const fixedMethod: PiLoginMethod | null = relogin?.authType ?? (fixedProvider === PI_CUSTOM_PROVIDER ? 'custom' : null);

  const [method, setMethod] = useState<PiLoginMethod>(() => fixedMethod ?? (resume?.provider === PI_CUSTOM_PROVIDER ? 'custom' : 'oauth'));
  const [provider, setProvider] = useState<string>(() => fixedProvider ?? resume?.provider ?? providersFor('oauth')[0]!.id);
  const [label, setLabel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [models, setModels] = useState('');
  const [login, setLogin] = useState<AccountLogin | null>(resume ?? null);
  const [error, setError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [answering, setAnswering] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [pollTick, setPollTick] = useState(0);

  const doneFired = useRef(false);
  const codeCopyTimer = useRef<number | undefined>(undefined);
  const urlCopyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => {
    window.clearTimeout(codeCopyTimer.current);
    window.clearTimeout(urlCopyTimer.current);
  }, []);

  const choices = useMemo(() => providersFor(method), [method]);
  // 换了登录方式后当前提供方不支持：换成这个方式下的第一个
  useEffect(() => {
    if (fixedProvider || method === 'custom') return;
    if (!choices.some((p) => p.id === provider)) setProvider(choices[0]!.id);
  }, [choices, provider, method, fixedProvider]);

  useEffect(() => {
    if (!login || !pending(login)) return;
    let alive = true;
    const t = window.setTimeout(() => {
      api.piLogin(login.loginId).then(
        (next) => {
          if (!alive) return;
          setPollError(null);
          setLogin(next);
          // 服务端换了问题（或没有问题了）：解除「提交中」
          setAnswering((cur) => (cur && next.prompt?.id === cur ? cur : null));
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

  const canSubmit = !busy && (
    method === 'oauth' ? !!provider
      : method === 'apiKey' ? !!provider && !!apiKey.trim()
        : !!baseUrl.trim() && !!apiKey.trim()
  );

  const start = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    setPollError(null);
    doneFired.current = false;
    const key = method !== 'oauth' ? apiKey.trim() : undefined;
    // Key 提交后立即清空，避免留在内存 / 输入框里
    if (method !== 'oauth') setApiKey('');
    try {
      const l = await api.startPiLogin({
        method,
        provider: method === 'custom' ? PI_CUSTOM_PROVIDER : provider,
        ...(reloginId ? { accountId: reloginId } : { label: label.trim() }),
        ...(key ? { apiKey: key } : {}),
        ...(method === 'custom' ? { baseUrl: baseUrl.trim(), models: models.trim() } : {}),
      });
      setLogin(l);
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };

  const answer = (value: string) => {
    if (!login?.prompt) return;
    const pid = login.prompt.id;
    setAnswering(pid);
    setError(null);
    api.answerPiLogin(login.loginId, pid, value).catch((e) => {
      setAnswering(null);
      setError(msg(e));
    });
  };

  const cancel = () => {
    if (login && pending(login)) void api.cancelPiLogin(login.loginId).catch(() => {});
    close();
  };

  const onCopy = async (text: string | null | undefined, which: 'code' | 'url') => {
    if (!text || !(await copyText(text))) return;
    const timer = which === 'code' ? codeCopyTimer : urlCopyTimer;
    const set = which === 'code' ? setCopiedCode : setCopiedUrl;
    set(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => set(false), 1800);
  };

  const onMethodKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    const dir = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    const cur = METHODS.findIndex((m) => m.value === method);
    const next = METHODS[(cur + dir + METHODS.length) % METHODS.length]!;
    setMethod(next.value);
    e.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`[data-method="${next.value}"]`)?.focus();
  };

  const onEnter = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && canSubmit) void start();
  };

  const title = reloginTitle ? `重新登录 Pi：${reloginTitle}` : '添加 Pi 账号';
  let body: ReactNode;
  let buttons: ReactNode;

  if (!login) {
    const submitLabel = busy ? '正在提交…' : method === 'oauth' ? '登录' : reloginId ? '保存' : '添加';
    const keyField = method !== 'oauth' && (
      <label className="cz-acct-dlg__field">
        <span>{method === 'custom' ? 'API Key' : `${providerName(provider)} API Key`}</span>
        <input
          className="cz-acct-dlg__input"
          type="password"
          value={apiKey}
          maxLength={4000}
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
    );
    body = (
      <>
        {!reloginId && targetSeg}
        <div className={`cz-acct-dlg__pane${enter === false ? ' cz-acct-dlg__swap' : ''}`}>
          {!fixedMethod && (
            <div className="cz-acct-dlg__field">
              <span>登录方式</span>
              <div className="cz-kiro-methods" role="radiogroup" aria-label="登录方式">
                {METHODS.map((m) => {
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
                      <span className="cz-kiro-method__head"><span className="cz-kiro-method__label">{m.label}</span></span>
                      <span className="cz-kiro-method__desc">{m.desc}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {method !== 'custom' && (
            fixedProvider ? (
              <div className="cz-acct-dlg__field">
                <span>模型提供方</span>
                <div className="cz-pi-fixed">{providerName(fixedProvider)}</div>
              </div>
            ) : (
              <div className="cz-acct-dlg__field">
                <span>模型提供方</span>
                <div className="cz-pi-provs" role="radiogroup" aria-label="模型提供方">
                  {choices.map((p) => {
                    const on = provider === p.id;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        role="radio"
                        aria-checked={on}
                        className={`cz-pi-prov${on ? ' is-on' : ''}`}
                        title={method === 'oauth' && p.oauth ? `${p.name}：${p.oauth}` : p.name}
                        onClick={() => {
                          setProvider(p.id);
                          if (error) setError(null);
                        }}
                      >
                        <span className="cz-pi-prov__name">{p.name}</span>
                        {method === 'oauth' && p.oauth && <span className="cz-pi-prov__plan">{p.oauth}</span>}
                      </button>
                    );
                  })}
                </div>
              </div>
            )
          )}

          {method === 'custom' && (
            <>
              <label className="cz-acct-dlg__field">
                <span>接口地址</span>
                <input
                  className="cz-acct-dlg__input"
                  value={baseUrl}
                  maxLength={500}
                  placeholder="https://example.com/v1"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => {
                    setBaseUrl(e.target.value);
                    if (error) setError(null);
                  }}
                  onKeyDown={onEnter}
                />
              </label>
              {keyField}
              <label className="cz-acct-dlg__field">
                <span>模型（可选，逗号分隔；留空自动读取 /models）</span>
                <input
                  className="cz-acct-dlg__input"
                  value={models}
                  maxLength={4000}
                  placeholder="例如：deepseek-chat, qwen3-coder"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setModels(e.target.value)}
                  onKeyDown={onEnter}
                />
              </label>
            </>
          )}

          {method === 'apiKey' && keyField}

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
          <p className="cz-acct-dlg__text cz-acct-dlg__text--muted">
            凭据只保存在 Cosyee 为这个账号单独准备的 Pi 配置目录里，不影响本机 ~/.pi 的登录。Pi 没有额度接口，用量在账本里按请求记录。
          </p>
        </div>
      </>
    );
    buttons = (
      <>
        <button type="button" className="cz-acct-dlg__btn" onClick={cancel}>取消</button>
        <button type="button" className="cz-acct-dlg__btn cz-acct-dlg__btn--primary" disabled={!canSubmit} onClick={() => void start()}>
          {submitLabel}
        </button>
      </>
    );
  } else if (pending(login)) {
    const prov = providerName(login.provider);
    body = (
      <div className="cz-agy-steps">
        {login.status === 'starting' && !login.prompt && !login.url && (
          <p className="cz-acct-dlg__text">{login.progress ?? '正在启动登录…'}</p>
        )}
        {login.userCode && (
          <div className="cz-agy-step">
            <div className="cz-agy-step__head">验证码</div>
            <div className="cz-kiro-code">
              <code className="cz-kiro-code__val">{login.userCode}</code>
              <button type="button" className="cz-acct-dlg__btn cz-agy-step__copy" onClick={() => void onCopy(login.userCode, 'code')}>
                <Icon name={copiedCode ? 'check' : 'copy'} size={14} />
                <span>{copiedCode ? '已复制' : '复制验证码'}</span>
              </button>
            </div>
          </div>
        )}
        {login.url && (
          <div className="cz-agy-step">
            <div className="cz-agy-step__head">{login.userCode ? '打开验证页并输入上方验证码' : `在浏览器完成 ${prov} 授权`}</div>
            <p className="cz-acct-dlg__text">
              {login.userCode
                ? '可以在任意设备的浏览器打开，授权完成后此窗口会自动更新。'
                : '在浏览器打开下方链接完成登录。授权页跳回本机失败时，把浏览器地址栏里的完整网址粘贴到下面。'}
            </p>
            <div className="cz-agy-step__actions">
              <a href={login.url} target="_blank" rel="noreferrer noopener" className="cz-acct-dlg__btn cz-acct-dlg__btn--primary cz-agy-step__link">
                {login.userCode ? '打开验证页' : '打开登录页'}
              </a>
              <button type="button" className="cz-acct-dlg__btn cz-agy-step__copy" onClick={() => void onCopy(login.url, 'url')}>
                <Icon name={copiedUrl ? 'check' : 'copy'} size={14} />
                <span>{copiedUrl ? '已复制' : '复制链接'}</span>
              </button>
            </div>
          </div>
        )}
        {login.prompt && <PromptView prompt={login.prompt} busy={answering === login.prompt.id} onAnswer={answer} />}
        {login.status === 'waiting' && !login.prompt && login.progress && (
          <p className="cz-acct-dlg__text cz-acct-dlg__text--muted" role="status">{login.progress}</p>
        )}
      </div>
    );
    buttons = <button type="button" className="cz-acct-dlg__btn" onClick={cancel}>取消</button>;
  } else if (login.status === 'done') {
    body = <p className="cz-acct-dlg__text">登录成功。</p>;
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
            setAnswering(null);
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
