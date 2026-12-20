import { useMemo, useState } from 'react';
import type { BrowserProfileStatus, KeepLoginInput, KeepLoginItem } from '@cosyee/shared';
import { BrowserProfilePicker } from '../browser/useBrowserProfiles';
import { Button, Dialog, TextField } from '../kit';
import { errText } from './loginClient';
import { ServiceIcon } from '../icons/ServiceIcon';
import { siteHost } from '../icons/serviceNames';

export function LoginAddDialog({
  defaultProfile = '',
  defaultUrl = '',
  profiles = [],
  items = [],
  onCreateProfile,
  onSubmit,
  onClose,
}: {
  defaultProfile?: string;
  defaultUrl?: string;
  profiles?: readonly BrowserProfileStatus[];
  items?: readonly KeepLoginItem[];
  onCreateProfile?: (name: string) => Promise<BrowserProfileStatus>;
  onSubmit: (input: KeepLoginInput) => Promise<void>;
  onClose: () => void;
}) {
  const [url, setUrl] = useState(defaultUrl);
  const [account, setAccount] = useState('');
  const [name, setName] = useState('');
  const [profile, setProfile] = useState(defaultProfile);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const host = siteHost(url);
  const validUrl = !!host && /^https?:\/\/\S+$/i.test(url.trim());
  // 提前提示已知冲突。站点别名、跨设备映射和并发更新仍由保存接口最终校验。
  const conflict = validUrl && profile && items.some(i => i.profile === profile &&
    (i.siteId === host || siteHost(i.url) === host));
  const valid = !!account.trim() && validUrl && !conflict;
  const suggestedName = useMemo(() => {
    let host = '';
    try { host = new URL(url.trim()).hostname.replace(/^www\./, '').split('.')[0] ?? ''; } catch { /* ignore */ }
    const tag = name.trim() || account.trim().split('@')[0] || '';
    return [host, tag].filter(Boolean).join('-');
  }, [url, account, name]);
  const submit = async () => {
    if (!valid || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await onSubmit({
        url: url.trim(),
        profile,
        account: account.trim(),
        name: name.trim() || undefined,
      });
    } catch (e) {
      setErr(errText(e));
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={defaultProfile ? '添加网站' : '添加账号'}
      size="md"
      dismiss="form"
      busy={busy}
      onClose={onClose}
      scrimClassName="cz-login-dialog-scrim"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>取消</Button>
          <Button variant="primary" loading={busy} disabled={!valid} onClick={() => void submit()}>保存账号</Button>
        </>
      }
    >
      <form className="cz-login-form" onChange={() => setErr(null)} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <label className="ui-field cz-login-form__field">
          <span className="cz-login-form__label"><ServiceIcon host={url} size={16} /> 网址</span>
          <TextField data-autofocus disabled={busy} value={url} onChange={(e) => setUrl(e.target.value)}
            onBlur={() => setTouched(true)} aria-invalid={touched && !!url.trim() && !validUrl}
            placeholder="https://mail.google.com/" inputMode="url" />
          {touched && !!url.trim() && !validUrl
            ? <span role="alert">请填完整的 HTTP 或 HTTPS 网址，不要在网址中包含账号或密码。</span>
            : <span className="cz-login-form__hint">以 https:// 或 http:// 开头</span>}
        </label>
        <label className="ui-field cz-login-form__field">
          <span className="cz-login-form__label">账号</span>
          <TextField disabled={busy} value={account} onChange={(e) => setAccount(e.target.value)} placeholder="邮箱、手机号或用户名" />
        </label>
        <label className="ui-field cz-login-form__field">
          <span className="cz-login-form__label">名称（可选）</span>
          <TextField disabled={busy} value={name} onChange={(e) => setName(e.target.value)} placeholder="默认用站点名" />
        </label>
        <div className="ui-field cz-login-form__field">
          <span className="cz-login-form__label">浏览器身份</span>
          <BrowserProfilePicker
            disabled={busy} value={profile} allowEmpty emptyLabel="暂不绑定"
            onChange={value => { setProfile(value); setErr(null); }}
            profiles={profiles}
            onCreateProfile={onCreateProfile}
            suggestedName={suggestedName}
          />
          {conflict ? <span role="alert">此身份已绑定该网站的账号。请选择其他身份或暂不绑定。</span>
            : <span className="cz-login-form__hint">同一网站的不同账号需使用不同身份。</span>}
        </div>
        {err && <span role="alert">{err}</span>}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
