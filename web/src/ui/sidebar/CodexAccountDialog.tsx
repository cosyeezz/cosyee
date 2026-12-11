// 添加 OpenAI Codex 账号 / 重新登录：支持三种方式（设备码登录 / 浏览器登录 / API Key）。
// 默认方式根据是否远程访问（bootstrap.remote）决定：远程默认设备码，本机默认浏览器登录。
// API Key 提交后立即清空本地 state；设备码与浏览器登录轮询进度，瞬时错误继续重试，404 停止并转失败态。
// 只有用户确认放弃（onDiscard）才会终止登录；重新打开可接续进行中的登录。
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { AccountLogin, CodexLoginMethod } from '@cosyee/shared';
import { api, ApiError } from '../../core/api';
import { Button, Dialog, TextField, type DialogHandle } from '../kit';
import { DeviceCodeBlock, DialogError, KEEP_FORM, KEEP_LOGIN, LoginLead } from './accountDialogParts';
import { Field } from './Field';
import { LoginLinkActions } from './LoginLinkActions';
import { MethodList, type MethodItem } from './MethodList';

export interface CodexAccountDialogProps {
  /** 重新登录的账号；不传 = 添加新账号 */
  relogin?: { id: string; title: string; active: boolean };
  /** 打开时已有进行中的登录：接着显示它 */
  resume?: AccountLogin | null;
  /** 是否远程访问（bootstrap.remote）：远程默认设备码登录，本机默认浏览器登录 */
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

const METHODS: readonly MethodItem<CodexLoginMethod>[] = [
  { value: 'deviceAuth', label: '设备码登录', desc: '在任意设备的浏览器打开链接并输入验证码，适合远程访问' },
  { value: 'chatgpt', label: '浏览器登录', desc: '在本机浏览器用 ChatGPT 账号完成 OAuth 授权' },
  { value: 'apiKey', label: 'API Key', desc: '使用 OpenAI API Key 按量计费' },
];

export function CodexAccountDialog({
  relogin, resume, remote = false, onClose, onDone, onSwitch, targetSeg, enter,
}: CodexAccountDialogProps) {
  const reloginId = relogin?.id ?? (resume && pending(resume) && resume.accountId ? resume.accountId : null);
  const reloginTitle = relogin?.title ?? reloginId;

  const [method, setMethod] = useState<CodexLoginMethod>(() => (resume?.method as CodexLoginMethod | undefined) ?? (remote ? 'deviceAuth' : 'chatgpt'));
  const [label, setLabel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [login, setLogin] = useState<AccountLogin | null>(resume ?? null);
  const [error, setError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pollTick, setPollTick] = useState(0);

  const doneFired = useRef(false);

  // 轮询进度：瞬时网络错误后继续按间隔重试，恢复后清掉 pollError；404 停止并进入失败态
  useEffect(() => {
    if (!login || !pending(login)) return;
    let alive = true;
    const t = window.setTimeout(() => {
      api.codexLogin(login.loginId).then(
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

  const canSubmit = !busy && (method !== 'apiKey' || !!apiKey.trim());

  const start = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    setPollError(null);
    doneFired.current = false;
    const key = method === 'apiKey' ? apiKey.trim() : undefined;
    // API Key 提交后立即清空 state，避免密钥留在内存 / 输入框里
    if (method === 'apiKey') setApiKey('');
    try {
      const payload: Parameters<typeof api.startCodexLogin>[0] = {
        method,
        ...(reloginId ? { accountId: reloginId } : { label: label.trim() }),
        ...(key ? { apiKey: key } : {}),
      };
      const l = await api.startCodexLogin(payload);
      setLogin(l);
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };

  const onDiscard = () => {
    if (login && pending(login)) void api.cancelCodexLogin(login.loginId).catch(() => {});
  };

  const onEnter = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && canSubmit) void start();
  };

  const title = reloginTitle ? `重新登录 Codex：${reloginTitle}` : '添加 Codex 账号';
  const guard = pending(login) ? KEEP_LOGIN : !login && (label.trim() !== '' || apiKey !== '') ? KEEP_FORM : null;

  let body: ReactNode;
  let renderFooter: (d: DialogHandle) => ReactNode;

  if (!login) {
    const submitLabel = busy
      ? '正在提交…'
      : method === 'apiKey'
        ? (reloginId ? '保存修改' : '添加账号')
        : method === 'deviceAuth'
          ? '获取设备码'
          : '打开浏览器登录';
    body = (
      <>
        {!reloginId && targetSeg}
        <div className={`cz-adlg__pane${enter === false ? ' cz-adlg__swap' : ''}`}>
          <MethodList
            items={METHODS}
            value={method}
            onChange={(m) => {
              setMethod(m);
              if (error) setError(null);
            }}
          />

          {method === 'chatgpt' && remote && (
            <div className="cz-adlg__warn" role="note">
              需在运行 Cosyee 的电脑上打开浏览器完成回调（127.0.0.1:1455）；远程设备建议改用「设备码登录」。
            </div>
          )}

          <div className="cz-adlg__fields">
            {method === 'apiKey' && (
              <Field label="OpenAI API Key">
                <TextField
                  data-autofocus
                  type="password"
                  value={apiKey}
                  maxLength={1000}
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
          {submitLabel}
        </Button>
      </>
    );
  } else if (pending(login)) {
    const isDevice = login.method === 'deviceAuth' || !!login.userCode;
    body = login.status === 'starting' ? (
      <LoginLead>正在启动登录…</LoginLead>
    ) : isDevice ? (
      <div className="cz-adlg__steps">
        <LoginLead>等你在浏览器里输入验证码完成授权</LoginLead>
        {login.userCode && <DeviceCodeBlock code={login.userCode} />}
        <div className="cz-adlg__step">
          <p className="cz-adlg__text">
            请在任意设备的浏览器打开验证页并输入上方验证码，授权完成后此窗口会自动更新。
          </p>
          {login.url && <LoginLinkActions url={login.url} />}
          <p className="cz-adlg__note">
            若提示未开启设备码登录，请在 ChatGPT 设置 → 安全 中开启。
          </p>
        </div>
      </div>
    ) : (
      <div className="cz-adlg__steps">
        <LoginLead>等你在浏览器里完成 ChatGPT 授权</LoginLead>
        <div className="cz-adlg__step">
          {remote && (
            <div className="cz-adlg__warn" role="note">
              需在运行 Cosyee 的电脑上打开下方链接（回调地址 127.0.0.1:1455）。
            </div>
          )}
          <p className="cz-adlg__text">
            {remote
              ? '请复制链接到运行 Cosyee 的电脑上打开并完成登录，授权完成后此窗口会自动更新。'
              : '请在浏览器中打开下方链接完成登录，授权完成后此窗口会自动更新。'}
          </p>
          {login.url && <LoginLinkActions url={login.url} />}
        </div>
      </div>
    );
    renderFooter = ({ close }) => <Button disabled={busy} onClick={close}>取消登录</Button>;
  } else if (login.status === 'done') {
    body = <p className="cz-adlg__text">登录成功。</p>;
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
