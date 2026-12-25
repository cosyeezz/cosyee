// 添加 Antigravity（agy）账号 / 重新登录：后端运行 agy acp --login，不打开本机浏览器，只给登录链接。
// 第 1 步打开或复制链接（可粘贴到无痕窗口登录另一个 Google 账号）；第 2 步粘贴授权码或回调后的完整网址。
// 授权码错误时 agy 会直接退出（status='failed'），提示旧链接已失效，可点「重新获取登录链接」保留已填备注名 / relogin 目标重新发起。
// 轮询遇到瞬时网络错误会继续按间隔重试，恢复后自动清除该提示；只有 404（登录不存在 / 已结束）才停止并转失败态。
// 只有用户确认放弃（onDiscard）才会终止登录；重新打开能接续进行中的登录。
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { AccountLogin } from '@cosyee/shared';
import { api, ApiError } from '../../core/api';
import { Button, Dialog, TextField, type DialogHandle } from '../kit';
import { useVmMode } from '../../core/features';
import { needsNetwork } from '../network/open';
import { DialogError, KEEP_FORM, KEEP_LOGIN, LoginLead, NeedNetworkFooter, NeedNetworkText } from './accountDialogParts';
import { Field } from './Field';
import { LoginLinkActions, vmLoginProfile } from './LoginLinkActions';

export interface AgyAccountDialogProps {
  /** 重新登录的账号；不传 = 添加新账号 */
  relogin?: { id: string; title: string; active: boolean };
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
const VERIFY_POLL_MS = 350;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const pending = (l: AccountLogin | null) => !!l && (l.status === 'starting' || l.status === 'waiting');

export function AgyAccountDialog({ relogin, resume, onClose, onDone, onSwitch, targetSeg, enter }: AgyAccountDialogProps) {
  // 接续某个账号的重新登录时，即使未显式传 relogin 也保留其 accountId，确保标题与失败重试都指向原账号
  const [reloginId, setReloginId] = useState(relogin?.id ?? (resume && pending(resume) && resume.accountId ? resume.accountId : null));
  /** 虚拟机模式先登记账号、选好网络再登录：刚登记的账号重试时不能再建一个 */
  const [added, setAdded] = useState(false);
  const vmMode = useVmMode();

  const [label, setLabel] = useState('');
  const reloginTitle = relogin?.title ?? (added ? label.trim() || '新账号' : reloginId);
  const [login, setLogin] = useState<AccountLogin | null>(resume ?? null);
  /** 启动登录或提交授权码产生的错误（不会被轮询恢复清掉） */
  const [error, setError] = useState<string | null>(null);
  /** 轮询瞬时网络错误（下次轮询成功时自动清除） */
  const [pollError, setPollError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [pollTick, setPollTick] = useState(0);
  const started = useRef(false);
  const doneFired = useRef(false);

  const start = async () => {
    setBusy(true);
    setError(null);
    setPollError(null);
    setVerifying(false);
    setCode('');
    doneFired.current = false;
    try {
      const l = await api.startAgyLogin(reloginId ? { accountId: reloginId } : { label: label.trim() });
      if (!reloginId && l.status === 'failed' && l.accountId) {
        setReloginId(l.accountId);
        setAdded(true);
        onDone(l.accountId);
      }
      setLogin(l);
    } catch (e) {
      setLogin(null);
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };

  // 重新登录不需要填备注名：打开就开始（StrictMode 下 effect 会跑两次，用 ref 只启动一次）
  useEffect(() => {
    if (started.current || resume) return;
    started.current = true;
    if (reloginId) void start();
  }, []);

  // 轮询进度：瞬时网络错误后继续按间隔重试，恢复后清掉 pollError；只有 404（登录不存在 / 已结束）才停止并进入失败态
  useEffect(() => {
    if (!login || !pending(login)) return;
    let alive = true;
    const waitMs = verifying && !pollError ? VERIFY_POLL_MS : POLL_MS;
    const t = window.setTimeout(() => {
      api.agyLogin(login.loginId).then(
        (next) => {
          if (!alive) return;
          setPollError(null);
          setLogin(next);
          if (!pending(next)) setVerifying(false);
        },
        (e) => {
          if (!alive) return;
          if (e instanceof ApiError && e.status === 404) {
            setPollError(null);
            setVerifying(false);
            setLogin((cur) => (cur ? { ...cur, status: 'failed', error: msg(e) || '登录不存在或已结束' } : cur));
          } else {
            setPollError(msg(e));
            setPollTick((n) => n + 1);
          }
        },
      );
    }, waitMs);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [login, verifying, pollError, pollTick]);

  useEffect(() => {
    if (login?.status === 'done' && !doneFired.current) {
      doneFired.current = true;
      onDone(login.accountId);
    }
  }, [login, onDone]);

  const onDiscard = () => {
    if (login && pending(login)) void api.cancelAgyLogin(login.loginId).catch(() => {});
  };

  const sendCode = async () => {
    if (!login || verifying || !code.trim()) return;
    setVerifying(true);
    setError(null);
    try {
      await api.submitAgyCode(login.loginId, code.trim());
      setPollTick((n) => n + 1);
    } catch (e) {
      setError(msg(e));
      setVerifying(false);
    }
  };

  const title = reloginTitle ? `重新登录：${reloginTitle}` : '添加 Antigravity 账号';
  const guard = pending(login) ? KEEP_LOGIN : !login && !reloginId && label.trim() !== '' ? KEEP_FORM : null;

  let body: ReactNode;
  let renderFooter: (d: DialogHandle) => ReactNode;

  const networkFor = needsNetwork(login?.status === 'failed' ? login.error : error) ? reloginId : null;

  if (networkFor) {
    body = <NeedNetworkText added={added} />;
    renderFooter = ({ leave }) => (
      <NeedNetworkFooter account={{ type: 'agy', accountId: networkFor }} busy={busy} leave={leave} onRetry={() => void start()} />
    );
  } else if (!login) {
    body = reloginId ? (
      busy ? <LoginLead>正在启动登录…</LoginLead> : <p className="cz-adlg__text">登录没有启动。</p>
    ) : (
      <>
        {targetSeg}
        <div className={`cz-adlg__pane${enter === false ? ' cz-adlg__swap' : ''}`}>
          <p className="cz-adlg__text">
            {vmMode
              ? '添加后先给账号选择网络，再登录 Google 账号。'
              : '会生成登录链接，可在无痕窗口中登录另一个 Google 账号，再把页面上的授权码粘贴回来。'}
          </p>
          <div className="cz-adlg__fields">
            <Field label="备注名（建议填写，用来区分账号）">
              <TextField
                data-autofocus
                value={label}
                maxLength={40}
                placeholder="例如：工作 / 个人"
                onChange={(e) => setLabel(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !busy) void start();
                }}
              />
            </Field>
          </div>
        </div>
      </>
    );
    renderFooter = ({ close }) => (
      <>
        <Button disabled={busy} onClick={close}>取消</Button>
        <Button variant="primary" disabled={busy} onClick={() => void start()}>
          {busy ? '正在启动…' : reloginId ? '重试' : vmMode ? '添加账号' : '获取登录链接'}
        </Button>
      </>
    );
  } else if (pending(login)) {
    body = login.status === 'starting' ? (
      <LoginLead>正在启动登录…</LoginLead>
    ) : (
      <div className="cz-adlg__steps">
        <LoginLead>等你在浏览器里完成 Google 授权</LoginLead>
        <div className="cz-adlg__step">
          <div className="cz-adlg__step-head">第 1 步：打开登录页完成 Google 授权</div>
          {login.url && <LoginLinkActions url={login.url} />}
          {login.url && !vmLoginProfile(login.url) && (
            <p className="cz-adlg__note">
              可复制链接粘贴到无痕窗口，以登录另一个 Google 账号。
            </p>
          )}
        </div>

        <div className="cz-adlg__step">
          <Field label="第 2 步：粘贴授权码或完整网址">
            <span className="cz-adlg__row">
              <TextField
                value={code}
                placeholder="授权码或回调后的完整网址"
                autoComplete="off"
                spellCheck={false}
                disabled={verifying}
                onChange={(e) => {
                  setCode(e.target.value);
                  if (error) setError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !verifying && code.trim()) void sendCode();
                }}
              />
              <Button disabled={verifying || !code.trim()} onClick={() => void sendCode()}>
                {verifying ? '正在验证…' : '提交'}
              </Button>
            </span>
          </Field>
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
    body = (
      <>
        <DialogError>登录失败：{login.error ?? '未知原因'}</DialogError>
        <p className="cz-adlg__note">
          旧的登录链接已失效，请重新获取登录链接后再授权。
        </p>
      </>
    );
    renderFooter = ({ leave }) => (
      <>
        <Button onClick={() => leave()}>关闭</Button>
        <Button variant="primary" data-autofocus disabled={busy} onClick={() => void start()}>
          重新获取登录链接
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
      {error && !networkFor && <DialogError>{error}</DialogError>}
      {pollError && <DialogError role="status">读取登录进度失败：{pollError}</DialogError>}
    </Dialog>
  );
}
