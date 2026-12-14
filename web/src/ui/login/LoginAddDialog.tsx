import { useMemo, useState } from 'react';
import type { BrowserProfileStatus, KeepLoginInput } from '@cosyee/shared';
import { BrowserProfilePicker } from '../browser/useBrowserProfiles';
import { Button, Dialog, TextField } from '../kit';
import { errText } from './loginClient';

export function LoginAddDialog({
  defaultProfile = 'default',
  profiles = [],
  onCreateProfile,
  onSubmit,
  onClose,
}: {
  defaultProfile?: string;
  profiles?: readonly BrowserProfileStatus[];
  onCreateProfile?: (name: string) => Promise<BrowserProfileStatus>;
  onSubmit: (input: KeepLoginInput) => Promise<void>;
  onClose: () => void;
}) {
  const [url, setUrl] = useState('');
  const [account, setAccount] = useState('');
  const [name, setName] = useState('');
  const [profile, setProfile] = useState(defaultProfile);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const valid = /^https?:\/\/\S+$/i.test(url.trim());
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
        profile: profile || defaultProfile,
        account: account.trim() || undefined,
        name: name.trim() || undefined,
      });
    } catch (e) {
      setErr(errText(e));
      setBusy(false);
    }
  };
  return (
    <Dialog
      title="添加登录态"
      size="md"
      dismiss="form"
      busy={busy}
      onClose={onClose}
      scrimClassName="cz-login-dialog-scrim"
      footer={
        <>
          {err && <span className="cz-login-form__err" role="alert">{err}</span>}
          <Button variant="ghost" size="sm" onClick={onClose} disabled={busy}>取消</Button>
          <Button variant="primary" size="sm" loading={busy} disabled={!valid} onClick={() => void submit()}>添加并检查</Button>
        </>
      }
    >
      <form className="cz-login-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <label className="ui-field cz-login-form__field">
          <span className="cz-login-form__label">网址</span>
          <TextField data-autofocus value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://mail.google.com/" inputMode="url" />
          <span className="cz-login-form__hint">登录后能直接看到的页面，例如收件箱、控制台首页。</span>
        </label>
        <label className="ui-field cz-login-form__field">
          <span className="cz-login-form__label">账号（可选）</span>
          <TextField value={account} onChange={(e) => setAccount(e.target.value)} placeholder="留空时从页面标题识别邮箱" />
        </label>
        <label className="ui-field cz-login-form__field">
          <span className="cz-login-form__label">名称（可选）</span>
          <TextField value={name} onChange={(e) => setName(e.target.value)} placeholder="默认用站点名" />
        </label>
        <div className="ui-field cz-login-form__field">
          <span className="cz-login-form__label">浏览器身份</span>
          <BrowserProfilePicker
            value={profile}
            onChange={setProfile}
            profiles={profiles}
            onCreateProfile={onCreateProfile}
            suggestedName={suggestedName}
          />
          <span className="cz-login-form__hint">同一网站登录多个账号时，为每个账号选择不同的浏览器身份即可隔离 Cookie。</span>
        </div>
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
