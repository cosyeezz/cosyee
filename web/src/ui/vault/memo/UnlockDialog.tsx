// 主密码解锁框：查看或修改 🔒 值前弹出，解锁 15 分钟，令牌只存在页面内存里
import { useState } from 'react';
import { Button, Dialog, TextField } from '../../kit';
import type { VaultMemoClient } from '../../../core/vault/memoClient';

export interface UnlockDialogProps {
  client: Pick<VaultMemoClient, 'unlock'>;
  onUnlocked: () => void;
  onCancel: () => void;
}

export function UnlockDialog({ client, onUnlocked, onCancel }: UnlockDialogProps) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    try {
      await client.unlock(password);
      onUnlocked();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="解锁保险箱"
      size="sm"
      dismiss="form"
      busy={busy}
      onClose={onCancel}
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
            取消
          </Button>
          <Button variant="primary" size="sm" onClick={() => void submit()} disabled={!password || busy}>
            {busy ? '解锁中…' : '解锁'}
          </Button>
        </>
      }
    >
      <form
        className="cz-vault-unlock"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <p className="cz-vault-settings__desc">查看或修改密码等 🔒 内容需要主密码，解锁后 15 分钟内有效。</p>
        <TextField
          type="password"
          autoComplete="current-password"
          aria-label="主密码"
          placeholder="主密码"
          value={password}
          invalid={!!error}
          onChange={(e) => setPassword(e.target.value)}
          data-autofocus
        />
        {error && (
          <p className="cz-vault-compose__error" role="alert">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  );
}
