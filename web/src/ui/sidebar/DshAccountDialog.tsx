// 添加 DeepSeek Harness 账号 / 重新登录：两种方式。
// - DeepSeek 账号（account）：Cosyee 在本机起一个临时回调，给出 DeepSeek 开放平台的授权链接，在浏览器里登录授权后自动完成；
//   余额从开放平台账户读取。授权完成后浏览器会跳回 127.0.0.1，所以要在运行 Cosyee 的这台电脑上打开链接。
// - API Key（apiKey）：填 DeepSeek 开放平台的 API Key，可选自定义 Base URL（兼容 Anthropic 接口的代理）；提交时用官方接口校验，立即完成。
// 远程访问时默认选 API Key。网页登录轮询进度，瞬时错误继续重试，404 停止并转失败态。
// 只有用户确认放弃（onDiscard）才会终止登录；重新打开可接续进行中的登录。
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { AccountLogin, DshLoginMethod } from '@cosyee/shared';
import { api, ApiError } from '../../core/api';
import { Icon } from '../icons/Icon';
import { Button, Dialog, TextField, type DialogHandle } from '../kit';
import { DialogError, KEEP_FORM, KEEP_LOGIN, LoginLead } from './accountDialogParts';
import { Field } from './Field';
import { LoginLinkActions } from './LoginLinkActions';
import { MethodList, type MethodItem } from './MethodList';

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

export function DshAccountDialog({
  relogin, resume, method: initialMethod, remote = false, onClose, onDone, onSwitch, targetSeg, enter,
}: DshAccountDialogProps) {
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
  const [pollTick, setPollTick] = useState(0);
  /** 提交时用的方式（成功页的文案按它来，不跟着表单变） */
  const [submitted, setSubmitted] = useState<DshLoginMethod | null>(null);

  const doneFired = useRef(false);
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

  const onDiscard = () => {
    if (login && pending(login)) void api.cancelDshLogin(login.loginId).catch(() => {});
  };

  const methods: readonly MethodItem<DshLoginMethod>[] = [
    {
      value: 'account',
      label: 'DeepSeek 账号',
      desc: remote
        ? '在运行 Cosyee 的电脑上用浏览器登录授权（会跳回 127.0.0.1）'
        : '在浏览器登录 DeepSeek 开放平台并授权，余额从账户读取',
    },
    { value: 'apiKey', label: 'API Key', desc: '填开放平台的 API Key，可选自定义 Base URL' },
  ];

  const onEnter = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && canSubmit) void start();
  };

  const title = reloginTitle ? `重新登录 DeepSeek：${reloginTitle}` : '添加 DeepSeek 账号';
  const guard = pending(login)
    ? KEEP_LOGIN
    : !login && (label.trim() !== '' || apiKey !== '' || baseUrl.trim() !== '')
      ? KEEP_FORM
      : null;

  let body: ReactNode;
  let renderFooter: (d: DialogHandle) => ReactNode;

  if (!login) {
    body = (
      <>
        {!reloginId && targetSeg}
        <div className={`cz-adlg__pane${enter === false ? ' cz-adlg__swap' : ''}`}>
          <MethodList
            items={methods}
            value={method}
            onChange={(m) => {
              setMethod(m);
              if (error) setError(null);
            }}
          />

          {method === 'account' && (
            <p className="cz-adlg__note">
              DeepSeek 按量计费，委派用量从这个账号的余额里扣。
              {remote ? '远程访问时授权页跳回的 127.0.0.1 在你这台设备上打不开，建议改用 API Key。' : ''}
            </p>
          )}

          <div className="cz-adlg__fields">
            {method === 'apiKey' && (
              <>
                <Field label="DeepSeek API Key">
                  <TextField
                    data-autofocus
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
                </Field>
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
                  <Field
                    label="Base URL"
                    className="cz-dsh-adv__body"
                    hint={
                      <span className={`cz-dsh-adv__hint${baseError ? ' is-error' : ''}`}>
                        {baseError ?? '兼容 Anthropic 接口的代理地址；自定义地址不校验 Key、不查询余额'}
                      </span>
                    }
                  >
                    <TextField
                      invalid={!!baseError}
                      value={baseUrl}
                      maxLength={300}
                      placeholder="留空 = DeepSeek 官方地址"
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(e) => {
                        setBaseUrl(e.target.value);
                        if (error) setError(null);
                      }}
                      onKeyDown={onEnter}
                    />
                  </Field>
                )}
              </>
            )}

            {!reloginId && (
              <Field label="备注名（可选）">
                <TextField
                  data-autofocus={method !== 'apiKey' ? true : undefined}
                  value={label}
                  maxLength={40}
                  placeholder="例如：工作 / 个人"
                  onChange={(e) => setLabel(e.target.value)}
                  onKeyDown={onEnter}
                />
              </Field>
            )}
          </div>
        </div>
      </>
    );
    renderFooter = ({ close }) => (
      <>
        <Button disabled={busy} onClick={close}>取消</Button>
        <Button variant="primary" disabled={!canSubmit} onClick={() => void start()}>
          {busy
            ? method === 'apiKey' ? '正在验证…' : '正在提交…'
            : method === 'apiKey' ? (reloginId ? '更换 Key' : '添加账号') : '打开浏览器登录'}
        </Button>
      </>
    );
  } else if (pending(login)) {
    body = login.status === 'starting' || !login.url ? (
      <LoginLead>正在获取授权链接…</LoginLead>
    ) : (
      <div className="cz-adlg__steps">
        <LoginLead>等你在浏览器里完成 DeepSeek 授权</LoginLead>
        <div className="cz-adlg__step">
          <p className="cz-adlg__text">
            打开下方链接登录 DeepSeek 开放平台并点「授权」，完成后此窗口会自动更新。想登录另一个账号可把链接复制到无痕窗口。
          </p>
          <LoginLinkActions url={login.url} />
        </div>
      </div>
    );
    renderFooter = ({ close }) => <Button disabled={busy} onClick={close}>取消登录</Button>;
  } else if (login.status === 'done') {
    const how = submitted ?? (login.method === 'apiKey' ? 'apiKey' : 'account');
    body = <p className="cz-adlg__text">{how === 'apiKey' ? (reloginId ? '已更换 API Key。' : '已添加 API Key。') : '登录成功。'}</p>;
    const id = login.accountId;
    renderFooter = ({ leave }) => (
      relogin?.active || !id ? (
        <Button variant="primary" data-autofocus onClick={() => leave()}>完成</Button>
      ) : (
        <>
          <Button onClick={() => leave()}>完成</Button>
          <Button variant="primary" data-autofocus onClick={() => leave(() => onSwitch(id))}>
            用于新的委派任务
          </Button>
        </>
      )
    );
  } else {
    body = <DialogError>登录失败：{login.error ?? '未知原因'}</DialogError>;
    renderFooter = ({ leave }) => (
      <>
        <Button onClick={() => leave()}>关闭</Button>
        <Button
          variant="primary"
          data-autofocus
          disabled={busy}
          onClick={() => {
            setError(null);
            setPollError(null);
            setLogin(null);
          }}
        >
          重试
        </Button>
      </>
    );
  }

  return (
    <Dialog
      title={title}
      size="lg"
      dismiss="form"
      guard={guard}
      onDiscard={onDiscard}
      busy={busy}
      enter={enter}
      onClose={onClose}
      footer={renderFooter}
    >
      {body}
      {error && <DialogError>{error}</DialogError>}
      {pollError && <DialogError role="status">读取登录进度失败：{pollError}</DialogError>}
    </Dialog>
  );
}
