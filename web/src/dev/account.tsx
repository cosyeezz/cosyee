// 账号菜单 + 账号对话框调试页：/?dev=account&w=240&count=4（或 100）
// quota=failed|expired|resetPending 改「主力 Pro」样本；dup=N 模拟隐藏的重复账号。
// dlg=claude|api|edit|kiro|codex|agy|pi|dsh|codebuddy|mmap；state=form|waiting|failed；kiro 等待态加 method=google 预览粘贴回调；agy/codex/pi=open|none|missing；remote=1 模拟远程访问。
// focus=<类型>:<账号 id> 模拟从停止提示跳来定位；再加 install=1 是来装 CLI。
import { useEffect, useState } from 'react';
import '../styles/tokens.css';
import '../styles/motion.css';
import '../ui/layout/AppShell.css';
import '../ui/sidebar/Sidebar.css';
import { api } from '../core/api';
import { AccountDialog } from '../ui/sidebar/AccountDialog';
import { AccountMenu } from '../ui/sidebar/AccountMenu';
import { AddTargetSeg, type AddTarget } from '../ui/sidebar/AddTargetSeg';
import { AgyAccountDialog } from '../ui/sidebar/AgyAccountDialog';
import { ApiAccountDialog, type AddKind } from '../ui/sidebar/ApiAccountDialog';
import { CodeBuddyAccountDialog } from '../ui/sidebar/CodeBuddyAccountDialog';
import { CodexAccountDialog } from '../ui/sidebar/CodexAccountDialog';
import { DshAccountDialog } from '../ui/sidebar/DshAccountDialog';
import { KiroAccountDialog } from '../ui/sidebar/KiroAccountDialog';
import { ModelMapDialog } from '../ui/sidebar/ModelMapDialog';
import { PiAccountDialog } from '../ui/sidebar/PiAccountDialog';
import { isAccountFamily, type AccountLogin } from '@cosyee/shared';
import { installAccountSnapshotMock, mockApi as fixtureApi } from './accountSnapshotMock';

const params = new URLSearchParams(location.search);
const [focusType, focusId] = params.get('focus')?.split(':') ?? [];
const focus = focusType ? { focus: { type: focusType, accountId: focusId || undefined, install: params.get('install') === '1' }, seq: 1 } : null;
const mock = installAccountSnapshotMock(params, Date.now(), import.meta.hot);
const mockApi = { ...fixtureApi, baseUrl: '' };
// 仅显式 dlg 深链预览才在打开时取详情。?pending=codex 只预置摘要，交给生产菜单的继续按钮。
const preview = params.get('dlg');
const request = isAccountFamily(preview) && params.get('state') === 'waiting'
  ? api.currentAccountLogin(preview)
  : isAccountFamily(preview) && params.get('state') === 'failed'
    ? { claude: api.accountLogin, codex: api.codexLogin, agy: api.agyLogin, pi: api.piLogin, codebuddy: api.codebuddyLogin, dsh: api.dshLogin }[preview](mock.failedLoginId!)
    : null;
const detail = request?.catch(() => null);

function LoginPreview({ children }: { children: (login: AccountLogin | null) => React.ReactNode }) {
  const [login, setLogin] = useState<AccountLogin | null | undefined>(detail ? undefined : null);
  useEffect(() => {
    let alive = true;
    void detail?.then(value => { if (alive) setLogin(value); });
    return () => { alive = false; };
  }, []);
  return login === undefined ? null : children(login);
}
const remote = params.get('remote') === '1';
const form = (params.get('state') ?? 'form') === 'form';

export default function AccountDev() {
  const w = Number(params.get('w')) || 240;
  const [dlg, setDlg] = useState<string | null>(params.get('dlg'));
  const [swapped, setSwapped] = useState(false);
  const switchTarget = (t: AddTarget) => {
    setSwapped(true);
    setDlg(t);
  };
  const switchKind = (k: AddKind) => {
    setSwapped(true);
    setDlg(k === 'login' ? 'claude' : k);
  };
  const seg = (t: AddTarget) => form ? (
    <AddTargetSeg
      target={t}
      agyDisabled={params.get('agy') === 'missing'}
      codexDisabled={params.get('codex') === 'missing'}
      piDisabled={params.get('pi') === 'missing'}
      onChange={switchTarget}
    />
  ) : undefined;
  const close = () => setDlg(null);
  const common = { enter: swapped ? false : undefined, onClose: close, onDone: () => {} };
  const claude = { ...common, onChangeKind: form ? switchKind : undefined, targetSeg: seg('claude') };
  const switchTo = (pick: (id: string) => Promise<unknown>) => (id: string) => { void pick(id).then(close); };

  return (
    <div style={{ height: '100dvh', display: 'flex', background: 'var(--bg)' }}>
      <aside className="cz-shell__sidebar" style={{ width: w, height: '100%' }}>
        <div className="cz-sidebar">
          <div style={{ flex: 1 }} />
          <div className="cz-sidebar__account">
            <AccountMenu account={{ name: 'cosyeey', plan: 'Pro' }} remote={remote} focusRequest={focus} />
          </div>
        </div>
      </aside>
      {isAccountFamily(dlg) && <LoginPreview>{login => {
        const props = { ...common, resume: dlg === preview ? login : null };
        switch (dlg) {
          case 'claude': return <AccountDialog {...claude} resume={props.resume} />;
          case 'agy': return <AgyAccountDialog {...props} onSwitch={switchTo(api.switchAgyAccount)} targetSeg={seg('agy')} />;
          case 'codex': return <CodexAccountDialog {...props} remote={remote} onSwitch={switchTo(api.switchCodexAccount)} targetSeg={seg('codex')} />;
          case 'pi': return <PiAccountDialog {...props} onSwitch={switchTo(api.switchPiAccount)} targetSeg={seg('pi')} />;
          case 'dsh': return <DshAccountDialog {...props} remote={remote} onSwitch={switchTo(api.switchDshAccount)} targetSeg={seg('dsh')} />;
          case 'codebuddy': return <CodeBuddyAccountDialog {...props} localImport={{ available: false, nickname: null, added: false }}
            onSwitch={switchTo(api.switchCodeBuddyAccount)} targetSeg={seg('codebuddy')} />;
        }
      }}</LoginPreview>}
      {dlg === 'kiro' && <KiroAccountDialog {...claude} />}
      {(dlg === 'api' || dlg === 'edit') && (
        <ApiAccountDialog
          {...(dlg === 'edit' ? common : claude)}
          edit={dlg === 'edit' ? { id: 'a2', label: 'RS', title: 'RS', api: mockApi } : undefined}
        />
      )}
      {dlg === 'mmap' && (
        <ModelMapDialog
          account={{
            id: 'k1',
            title: 'Kiro 个人',
            models: { alias: { opus: { id: 'claude-opus-4-5' }, sonnet: { id: 'claude-sonnet-4-5' } } },
            custom: false,
            autoUpdates: true,
          }}
          onClose={close}
          onDone={() => {}}
        />
      )}
    </div>
  );
}
