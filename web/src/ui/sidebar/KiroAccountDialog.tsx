// 添加 / 重新登录 Kiro 账号：通过本机 kiro.rs 服务（ZyphrZero/kiro.rs 预编译版本）把 Claude Code 接到 Kiro 订阅。
// 没有引擎时先下载 kiro.rs；已有引擎时选择登录方式：与 Kiro 官方登录页一致的 Google / GitHub / AWS Builder ID / 企业账号，其余收在「其他方式」。
// 浏览器登录给出登录页链接（设备码方式另有验证码，Google / GitHub 可粘贴回调链接）并轮询进度；只有用户确认放弃（onDiscard）才会终止登录。
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { AccountLogin, KiroBalance, KiroLoginMethod, KiroLoginStatus } from '@cosyee/shared';
import { api, ApiError } from '../../core/api';
import { Icon } from '../icons/Icon';
import { Button, Dialog, TextField, type DialogHandle } from '../kit';
import { needsNetwork } from '../network/open';
import { DeviceCodeBlock, DialogError, KEEP_FORM, KEEP_LOGIN, LoginLead, NeedNetworkFooter, NeedNetworkText } from './accountDialogParts';
import { AddKindSeg, type AddKind } from './ApiAccountDialog';
import { Field } from './Field';
import { LoginLinkActions, vmLoginProfile } from './LoginLinkActions';
import { MethodList, type MethodItem } from './MethodList';

export interface KiroAccountDialogProps {
  place?: 'host' | 'vm';
  /** 重新登录的账号；不传 = 添加新账号 */
  relogin?: { id: string; title: string; active: boolean };
  /** 指定续接目标；以打开时读到的登录进度为准。 */
  resume?: AccountLogin | null;
  onClose: () => void;
  /** 登录成功（列表需要刷新） */
  onDone: (accountId: string | null) => void;
  /** 成功后点「切换到该账号」；不传则没有这个按钮（账号绑定在会话上，不再有全局切换） */
  onSwitch?: (accountId: string) => void;
  /** 添加时切换 Claude 组内其它方式 */
  onChangeKind?: (kind: AddKind) => void;
  /** 顶部的「添加到」分组选择（添加新账号且未开始登录时显示） */
  targetSeg?: ReactNode;
  /** false = 不播入场（从其它方式或分组切换过来时） */
  enter?: boolean;
}

const POLL_MS = 1000;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const pending = (l: AccountLogin | null | undefined): boolean =>
  !!l && (l.status === 'starting' || l.status === 'waiting');

type LoginForm = Extract<KiroLoginStatus, { login: null }>;

function validLogin(l: AccountLogin, target: string | null, id?: string): boolean {
  if (!l || typeof l.loginId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(l.loginId)
    || (id !== undefined && l.loginId !== id)
    || (l.status !== 'failed' && l.error !== null)
    || (l.accountId !== null && (typeof l.accountId !== 'string' || !l.accountId.trim() || l.accountId !== l.accountId.trim()))) return false;
  if (l.status === 'done') return !!l.accountId && (!target || l.accountId === target);
  // 虚拟机模式添加账号时只登记，返回失败和新账号编号
  if (l.accountId !== target && !(l.status === 'failed' && !target)) return false;
  if (l.status === 'waiting') {
    if (typeof l.url !== 'string' || (l.userCode != null && typeof l.userCode !== 'string')) return false;
    if (vmLoginProfile(l.url)) return true;
    try {
      const url = new URL(l.url);
      return url.protocol === 'https:' && !url.username && !url.password;
    } catch { return false; }
  }
  return l.status === 'starting' || (l.status === 'failed' && (l.error === null || typeof l.error === 'string'));
}

type Method = { value: KiroLoginMethod; label: string; desc: string };
/** 与 Kiro 官方登录页的选项和顺序一致 */
const METHODS: Method[] = [
  { value: 'google', label: 'Google', desc: '在 Kiro 官方登录页用 Google 账号授权' },
  { value: 'github', label: 'GitHub', desc: '在 Kiro 官方登录页用 GitHub 账号授权' },
  { value: 'builderId', label: 'AWS Builder ID', desc: '在浏览器核对验证码，登录个人 AWS Builder ID' },
  { value: 'idc', label: '企业账号', desc: 'IAM Identity Center，需要 Start URL 与 Region' },
];
const OTHER_METHODS: Method[] = [
  { value: 'kiroIde', label: '从 Kiro IDE 导入', desc: '复用本机 Kiro IDE 已有的登录凭据' },
  { value: 'kiroCli', label: '从 Kiro CLI 导入', desc: '复用本机 kiro-cli 已有的登录凭据' },
  { value: 'apiKey', label: 'Kiro API Key', desc: '使用 ksk_… 格式的 API Key' },
];

/** 账号接口的报错原文不进界面，粘贴回调的失败原因按状态码说明 */
const callbackError = (e: unknown): string => {
  const status = e instanceof ApiError ? e.status : 0;
  if (status === 400) return '回调链接不合法，或不属于本次登录。请粘贴授权后地址栏里的完整链接。';
  if (status === 404 || status === 409) return '本次登录已不再等待回调链接，请稍候查看结果。';
  return msg(e);
};

/** 刚登录完，服务端可能还在回收旧凭据（409），稍后重试几次 */
const BALANCE_TRIES = 6;

/** 登录完成后显示套餐和额度，便于当场发现登错身份；查不到不影响登录结果 */
function LoginPlan({ accountId }: { accountId: string }) {
  const [balance, setBalance] = useState<KiroBalance | null | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    let timer: number | undefined;
    const read = (left: number) => {
      api.kiroBalance(accountId).then(
        (b) => { if (alive) setBalance(b); },
        (e) => {
          if (!alive) return;
          if (left > 1 && e instanceof ApiError && e.status === 409) timer = window.setTimeout(() => read(left - 1), POLL_MS);
          else setBalance(null);
        },
      );
    };
    read(BALANCE_TRIES);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [accountId]);

  if (!balance) {
    return (
      <p className="cz-adlg__note" role="status">
        {balance === undefined ? '正在读取套餐和额度…' : '暂时没有读到套餐和额度，可稍后在账号列表查看。'}
      </p>
    );
  }
  return (
    <div className="cz-adlg__plan" role="status">
      <span className="cz-adlg__plan-name">{balance.subscription ?? '未知套餐'}</span>
      <span className="cz-adlg__plan-usage">已用 {balance.used.toLocaleString()} / {balance.limit.toLocaleString()}</span>
      <p className="cz-adlg__note">如果和你购买的套餐不一致，说明登录的是另一个身份，请重新登录并换一种登录方式。</p>
    </div>
  );
}

export function KiroAccountDialog(props: KiroAccountDialogProps) {
  // 同一弹窗换目标也必须丢弃旧表单（尤其是密钥）和在途回执。
  const key = JSON.stringify([props.relogin?.id, props.resume?.loginId, props.resume?.accountId]);
  return <KiroLoginDialog key={key} {...props} />;
}

function KiroLoginDialog({
  place, relogin, resume, onClose, onDone, onSwitch, onChangeKind, targetSeg, enter,
}: KiroAccountDialogProps) {
  const resumeId = pending(resume) ? resume?.loginId : undefined;
  const [reloginId, setReloginId] = useState(relogin?.id ?? (resumeId ? resume?.accountId : null) ?? null);
  /** 虚拟机模式刚登记、还没登录的账号 */
  const [added, setAdded] = useState(false);

  const [status, setStatus] = useState<LoginForm | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [login, setLogin] = useState<AccountLogin | null>(null);
  const [method, setMethod] = useState<KiroLoginMethod>('google');
  const [otherOpen, setOtherOpen] = useState(false);
  const [callback, setCallback] = useState('');
  const [sending, setSending] = useState(false);
  /** 浏览器授权已完成，正在换取凭据并登记 */
  const [authorized, setAuthorized] = useState(false);
  const [label, setLabel] = useState('');
  const reloginTitle = relogin?.title ?? (added ? label.trim() || '新账号' : reloginId ? '已有账号' : null);
  const [startUrl, setStartUrl] = useState('');
  const [region, setRegion] = useState('us-east-1');
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [pollTick, setPollTick] = useState(0);
  const doneFired = useRef(false);
  const stopped = useRef(false);
  const submitting = useRef(false);
  /** 续接虚拟机里的登录时没有表单状态，从登录地址判断；完成后地址会清空，所以记下来 */
  const resumedVm = useRef(false);
  if (login?.url && vmLoginProfile(login.url)) resumedVm.current = true;
  useLayoutEffect(() => {
    stopped.current = false;
    return () => { stopped.current = true; };
  }, []);

  // 打开 / 缺表单时重试 / 安装轮询共用同一条串行读取路径。续接分支没有表单字段。
  useEffect(() => {
    if (login || statusError || (status && status.job !== 'running')) return;
    let alive = true;
    const read = async () => {
      if (!alive || stopped.current) return;
      let next: KiroLoginStatus | null = null;
      try {
        next = place === 'vm' ? await api.kiroLoginStatus({ place }) : await api.kiroLoginStatus();
      } catch (e) {
        if (!alive || stopped.current) return;
        if (status && !(e instanceof ApiError && e.status === 403)) {
          setPollError('无法读取下载进度，正在重试。');
          setPollTick(n => n + 1);
          return;
        }
      }
      if (!alive || stopped.current) return;
      setPollError(null);
      if (next?.login && pending(next.login) && !('service' in next)
        && validLogin(next.login, reloginId ?? next.login.accountId, resumeId)) {
        setReloginId(next.login.accountId);
        setLogin(next.login);
        setStatus(null);
      } else if (next?.login === null && typeof next.enabled === 'boolean' && typeof next.installed === 'boolean'
        && typeof next.imports?.kiroIde === 'boolean' && typeof next.imports?.kiroCli === 'boolean'
        && (next.job === null || next.job === 'running' || next.job === 'failed')) {
        setStatus(next);
      } else {
        setStatus(null);
        setStatusError('无法确认当前登录或安装状态，请重试。');
      }
    };
    // StrictMode 首次挂载会重放 effect；等本次挂载确认后再发唯一的请求。
    const timer = status ? window.setTimeout(read, POLL_MS) : undefined;
    if (!status) void Promise.resolve().then(read);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [login, status, statusError, reloginId, resumeId, pollTick]);

  // 设备码登录轮询：瞬时网络错误重试，404 进入失败态
  useEffect(() => {
    if (!login || !pending(login)) return;
    let alive = true;
    const t = window.setTimeout(() => {
      if (stopped.current) return;
      api.kiroLoginStatus(login.loginId).then(
        (next) => {
          if (!alive || stopped.current) return;
          setPollError(null);
          if (!validLogin(next, login.accountId, login.loginId)) {
            setStatus(null);
            setLogin({ ...login, status: 'failed', error: '登录状态已变化，请重试。' });
            return;
          }
          if (login.status === 'waiting' && next.status !== 'waiting') {
            setAuthorized(true);
            setError(null);
          }
          setLogin(next);
        },
        (e) => {
          if (!alive || stopped.current) return;
          if ((e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 429)
            || (e instanceof Error && e.message === '账号缓存已清空')) {
            setPollError(null);
            if (!(e instanceof ApiError && e.status === 404)) setStatus(null);
            setLogin({ ...login, status: 'failed', error: msg(e) });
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
    if (login?.status === 'done' && !stopped.current && !doneFired.current) {
      doneFired.current = true;
      onDone(login.accountId);
    }
  }, [login, onDone]);

  const startBuild = async () => {
    if (!status || status.installed || status.job === 'running' || stopped.current || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    setPollError(null);
    try {
      const comp = await api.updateComponent('kiro');
      if (stopped.current) return;
      // 安装回执不提供登录条件；即使立即安装完成也要重新确认。
      const job = comp?.id === 'kiro' && comp.job?.state;
      setStatus(job === 'running' || job === 'failed' ? { ...status, job } : null);
    } catch (e) {
      if (!stopped.current) setError(e instanceof ApiError && e.status === 403
        ? '该操作仅允许本机连接' : '下载失败，请稍后重试。');
    } finally {
      submitting.current = false;
      if (!stopped.current) setBusy(false);
    }
  };

  const formReady = !login && !!status?.installed && status.job !== 'running';
  const methodDisabled = (m: KiroLoginMethod): boolean => {
    if (!status) return true;
    if (m === 'kiroIde') return !status.imports?.kiroIde;
    if (m === 'kiroCli') return !status.imports?.kiroCli;
    return false;
  };

  const canSubmit = formReady && status.enabled && !busy
    && !methodDisabled(method)
    && (method !== 'idc' || !!startUrl.trim())
    && (method !== 'apiKey' || !!apiKey.trim());

  const startLogin = async () => {
    if (!canSubmit || stopped.current || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    setPollError(null);
    doneFired.current = false;
    setAuthorized(false);
    setCallback('');
    try {
      const payload: Parameters<typeof api.kiroLogin>[0] = {
        method,
        ...(reloginId ? { accountId: reloginId } : { label: label.trim(), place }),
      };
      if (method === 'idc') {
        payload.startUrl = startUrl.trim();
        payload.region = region.trim() || 'us-east-1';
      }
      if (method === 'apiKey') {
        payload.apiKey = apiKey.trim();
      }
      setApiKey('');
      const l = await api.kiroLogin(payload);
      if (stopped.current) return;
      if (!validLogin(l, reloginId)) {
        setStatus(null);
        setStatusError('无法确认登录目标，请重试。');
        return;
      }
      if (!reloginId && l.status === 'failed' && l.accountId) {
        setReloginId(l.accountId);
        setAdded(true);
        onDone(l.accountId);
      }
      setLogin(l);
    } catch (e) {
      if (!stopped.current) setError(msg(e));
    } finally {
      submitting.current = false;
      if (!stopped.current) setBusy(false);
    }
  };

  const sendCallback = async () => {
    if (!login || sending || !callback.trim() || stopped.current) return;
    setSending(true);
    setError(null);
    try {
      await api.kiroLoginCallback(login.loginId, callback.trim());
      if (!stopped.current) setCallback('');
    } catch (e) {
      if (!stopped.current) setError(callbackError(e));
    } finally {
      if (!stopped.current) setSending(false);
    }
  };

  const onDiscard = () => {
    stopped.current = true;
    if (login && pending(login)) void api.kiroLoginCancel(login.loginId).catch(() => {});
  };

  const onEnter = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && canSubmit) void startLogin();
  };

  const formDirty = label.trim() !== '' || startUrl.trim() !== '' || region !== 'us-east-1' || apiKey !== '';
  const guard = pending(login) ? KEEP_LOGIN : formReady && formDirty ? KEEP_FORM : null;

  const title = reloginTitle ? `重新登录 Kiro：${reloginTitle}` : '添加 Kiro 账号';
  let body: ReactNode;
  let renderFooter: (d: DialogHandle) => ReactNode;

  const vm = place === 'vm' || status?.vm === true || (!!login?.url && !!vmLoginProfile(login.url));
  const networkFor = needsNetwork(login?.status === 'failed' ? login.error : error) ? reloginId : null;

  if (networkFor) {
    body = <NeedNetworkText added={added} />;
    renderFooter = ({ leave }) => (
      <NeedNetworkFooter account={{ type: 'kirocli', accountId: networkFor }} busy={busy} leave={leave}
        onRetry={() => { setError(null); setLogin(null); }} />
    );
  } else if (login && pending(login)) {
    body = login.status === 'starting' ? (
      <LoginLead>{authorized ? '授权已完成，正在登记账号…' : '正在启动登录…'}</LoginLead>
    ) : (
      <div className="cz-adlg__steps">
        <LoginLead>等你在浏览器里完成授权</LoginLead>
        {login.userCode && <DeviceCodeBlock code={login.userCode} />}
        <div className="cz-adlg__step">
          {login.acceptsCallback && <div className="cz-adlg__step-head">第 1 步：打开 Kiro 登录页完成授权</div>}
          <p className="cz-adlg__text">
            请在浏览器中打开登录页{login.userCode ? '，核对上方验证码' : ''}并完成授权，授权完成后此窗口会自动更新。
          </p>
          {login.url && <LoginLinkActions url={login.url} />}
        </div>
        {login.acceptsCallback && (
          <div className="cz-adlg__step">
            <Field label="第 2 步：没有自动完成时，粘贴回调链接">
              <span className="cz-adlg__row">
                <TextField
                  value={callback}
                  placeholder="http://127.0.0.1:…/oauth/callback?…"
                  autoComplete="off"
                  spellCheck={false}
                  inputMode="url"
                  disabled={sending}
                  onChange={(e) => {
                    setCallback(e.target.value);
                    if (error) setError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void sendCallback();
                  }}
                />
                <Button disabled={sending || !callback.trim()} onClick={() => void sendCallback()}>
                  {sending ? '正在提交…' : '提交'}
                </Button>
              </span>
            </Field>
            <p className="cz-adlg__note">
              浏览器和 Cosyee 不在同一台电脑时，授权后的页面会打不开，把地址栏里的完整链接粘贴到这里即可。
            </p>
          </div>
        )}
      </div>
    );
    renderFooter = ({ close }) => <Button disabled={busy} onClick={close}>取消登录</Button>;
  } else if (login?.status === 'done') {
    const id = login.accountId;
    body = (
      <div className="cz-adlg__steps">
        <p className="cz-adlg__text">登录成功。</p>
        {id && !status?.vm && !resumedVm.current && <LoginPlan accountId={id} />}
      </div>
    );
    renderFooter = ({ leave }) => (
      relogin?.active || !id || !onSwitch ? (
        <Button variant="primary" data-autofocus onClick={() => leave()}>完成</Button>
      ) : (
        <>
          <Button onClick={() => leave()}>完成</Button>
          <Button variant="primary" data-autofocus onClick={() => leave(() => onSwitch(id))}>
            切换到该账号
          </Button>
        </>
      )
    );
  } else if (login?.status === 'failed') {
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
  } else if (!statusError && !status) {
    body = (
      <>
        {!reloginId && targetSeg}
        <div className={`cz-adlg__pane${enter === false ? ' cz-adlg__swap' : ''}`}>
          {!reloginId && onChangeKind && <AddKindSeg kind="kiro" onChange={onChangeKind} />}
          <LoginLead>正在读取 Kiro 登录状态…</LoginLead>
        </div>
      </>
    );
    renderFooter = ({ close }) => <Button disabled={busy} onClick={close}>取消</Button>;
  } else if (statusError && !status) {
    body = (
      <>
        {!reloginId && targetSeg}
        <div className={`cz-adlg__pane${enter === false ? ' cz-adlg__swap' : ''}`}>
          {!reloginId && onChangeKind && <AddKindSeg kind="kiro" onChange={onChangeKind} />}
          <DialogError>读取 Kiro 状态失败：{statusError}</DialogError>
        </div>
      </>
    );
    renderFooter = ({ leave }) => (
      <>
        <Button onClick={() => leave()}>关闭</Button>
        <Button variant="primary" onClick={() => setStatusError(null)}>重试</Button>
      </>
    );
  } else if (status && (!status.installed || status.job === 'running')) {
    const isBuilding = status.job === 'running';
    const failed = status.job === 'failed';
    const disabled = busy || isBuilding;
    body = (
      <>
        {!reloginId && targetSeg}
        <div className={`cz-adlg__pane${enter === false ? ' cz-adlg__swap' : ''}`}>
          {!reloginId && onChangeKind && <AddKindSeg kind="kiro" onChange={onChangeKind} />}
          <p className="cz-adlg__text">
            使用 Kiro 账号需要先下载 kiro.rs：将从 ZyphrZero/kiro.rs 的 GitHub Release 下载预编译包并校验 SHA256，无需本机编译。
          </p>
          {isBuilding && (
            <p className="cz-adlg__text" role="status">
              正在下载 kiro.rs…
            </p>
          )}
          {failed && <DialogError>下载失败，请重试。</DialogError>}
        </div>
      </>
    );
    renderFooter = ({ close }) => (
      <>
        <Button disabled={busy} onClick={close}>取消</Button>
        <Button variant="primary" disabled={disabled} onClick={() => void startBuild()}>
          {isBuilding ? '正在下载…' : failed ? '重试下载' : '下载 kiro.rs'}
        </Button>
      </>
    );
  } else {
    const isImport = method === 'kiroIde' || method === 'kiroCli';
    const submitLabel = busy
      ? '正在提交…'
      : isImport
        ? '导入账号'
        : vm && !reloginId
          ? '添加账号'
        : method === 'apiKey'
          ? (reloginId ? '保存修改' : '添加账号')
          : method === 'google' || method === 'github'
            ? '获取登录链接'
            : '获取设备码';
    const itemsOf = (list: Method[]): MethodItem<KiroLoginMethod>[] => list.map((m) => ({
      ...m,
      disabled: methodDisabled(m.value) ? '未找到本机登录' : false,
    }));
    const toggleOther = () => {
      // 收起后不能留下看不见的选中项
      if (otherOpen && OTHER_METHODS.some((m) => m.value === method)) setMethod('google');
      setOtherOpen(!otherOpen);
    };
    body = (
      <>
        {!reloginId && targetSeg}
        <div className={`cz-adlg__pane${enter === false ? ' cz-adlg__swap' : ''}`}>
          {!reloginId && onChangeKind && <AddKindSeg kind="kiro" onChange={onChangeKind} />}
          {status && !status.enabled && (
            <div className="cz-adlg__warn" role="note">
              kiro.rs 服务已停止，请先到客户端的「组件」里启动。
            </div>
          )}
          <p className="cz-adlg__text">
            {vm ? '账号只在虚拟机里使用，添加后先选择网络再登录。' : '通过本机 kiro.rs 服务将 Claude Code 接入你的 Kiro 订阅。'}请选择开通套餐时用的登录方式：它们是各自独立的账号，邮箱相同也不共享套餐和额度。
          </p>
          <div className="cz-field">
            <span className="cz-field__label">Kiro 登录方式</span>
            <MethodList aria-label="Kiro 登录方式" items={itemsOf(METHODS)} value={method} onChange={setMethod} />
            {!vm && <button
              type="button"
              className={`cz-dsh-adv${otherOpen ? ' is-open' : ''}`}
              aria-expanded={otherOpen}
              onClick={toggleOther}
            >
              <Icon name="chevron-right" size={12} />
              <span>其他方式</span>
            </button>}
            {!vm && otherOpen && (
              <MethodList aria-label="其他 Kiro 登录方式" items={itemsOf(OTHER_METHODS)} value={method} onChange={setMethod} />
            )}
          </div>

          <div className="cz-adlg__fields">
            {!reloginId && (
              <Field label="备注名（可选）">
                <TextField
                  data-autofocus
                  value={label}
                  maxLength={40}
                  placeholder="例如：Kiro 个人 / 工作"
                  onChange={(e) => setLabel(e.target.value)}
                  onKeyDown={onEnter}
                />
              </Field>
            )}

            {method === 'idc' && (
              <>
                <Field label="Start URL">
                  <TextField
                    value={startUrl}
                    maxLength={500}
                    placeholder="https://d-xxxxxxxxxx.awsapps.com/start"
                    autoComplete="off"
                    spellCheck={false}
                    inputMode="url"
                    onChange={(e) => setStartUrl(e.target.value)}
                    onKeyDown={onEnter}
                  />
                </Field>
                <Field label="Region">
                  <TextField
                    value={region}
                    maxLength={64}
                    placeholder="us-east-1"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => setRegion(e.target.value)}
                    onKeyDown={onEnter}
                  />
                </Field>
              </>
            )}

            {isImport && (
              <div className="cz-adlg__warn" role="note">
                导入后两边共用同一个登录，刷新令牌可能使 Kiro IDE / CLI 需要重新登录
              </div>
            )}

            {method === 'apiKey' && (
              <Field label="Kiro API Key">
                <TextField
                  type="password"
                  value={apiKey}
                  maxLength={1000}
                  placeholder="ksk_…"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setApiKey(e.target.value)}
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
        <Button variant="primary" disabled={!canSubmit} onClick={() => void startLogin()}>
          {submitLabel}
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
      {pollError && <DialogError role="status">读取进度失败：{pollError}</DialogError>}
    </Dialog>
  );
}
