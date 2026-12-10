// 保险箱（通用加密存储 vault）对话框：按状态显示引导、首次开启（显示恢复码，勾选已离线保存才能完成）、
// 等待其他设备授权 / 输入恢复码加入、已启用时的同步概况与「立即同步」。
// 设计见 docs/vault-storage-plan.md；状态来自 core/vault/store（WS vault.changed 刷新）。
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { VaultSetupBeginResponse, VaultStatus } from '@cosyee/shared';
import { api } from '../../core/api';
import { setVaultStatus, useVaultStatus } from '../../core/vault/store';
import { useMorph } from '../motion/morph';
import { useFocusTrap } from '../sidebar/useFocusTrap';
import { Icon } from '../icons/Icon';
import { StatusDot, type StatusDotTone } from '../kit';
import { relTime, vaultTone } from './vaultTone';
import './VaultDialog.css';

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 远端文件名 → 显示名 */
const FILE_LABELS: Record<string, string> = { '2fa': '两步验证', mail: '邮箱账号' };

/** 恢复码按 '-' 分组显示，4 组一行 */
function CodeGrid({ code }: { code: string }) {
  const groups = code.split('-').filter(Boolean);
  return (
    <div className="cz-vault-code" aria-label={`恢复码 ${code}`}>
      {groups.map((g, i) => (
        <span key={i} className={`cz-vault-code__g${i === groups.length - 1 ? ' is-check' : ''}`}>{g}</span>
      ))}
    </div>
  );
}

function CopyButton({ text, label = '复制' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = window.setTimeout(() => setDone(false), 1600);
    return () => window.clearTimeout(t);
  }, [done]);
  return (
    <button
      type="button"
      className="cz-vault-copy"
      onClick={() => void navigator.clipboard?.writeText(text).then(() => setDone(true), () => {})}
    >
      <Icon name={done ? 'check' : 'copy'} size={13} />
      <span>{done ? '已复制' : label}</span>
    </button>
  );
}

type View = 'main' | 'code' | 'recovery';

export interface VaultDialogProps {
  onClose: () => void;
  /** 预览页 / 测试直接给状态；不给就读全局 store */
  status?: VaultStatus | null;
  /** 预览页：直接进入某个视图 */
  initialView?: View;
  initialSetup?: VaultSetupBeginResponse;
}

export function VaultDialog({ onClose, status: statusProp, initialView = 'main', initialSetup }: VaultDialogProps) {
  const storeStatus = useVaultStatus();
  const status = statusProp !== undefined ? statusProp : storeStatus;
  const scrimRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const { requestClose } = useMorph(panelRef, { scrimRef, restoreFocus: true });
  const close = () => requestClose(onClose);
  useFocusTrap(panelRef);

  const [view, setView] = useState<View>(initialView);
  const [setup, setSetup] = useState<VaultSetupBeginResponse | null>(initialSetup ?? null);
  const [saved, setSaved] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState<null | 'begin' | 'confirm' | 'join' | 'sync'>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(t);
  }, []);

  // 已经启用（例如另一台设备授权后自动加入）就回到概况页
  useEffect(() => {
    if (status?.state === 'enabled' && view !== 'main') setView('main');
  }, [status?.state, view]);

  const run = async (kind: NonNullable<typeof busy>, fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(kind);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(null);
    }
  };

  const begin = () => run('begin', async () => {
    const r = await api.vaultSetupBegin();
    setSetup(r);
    setSaved(false);
    setView('code');
  });
  const confirm = () => run('confirm', async () => {
    const s = await api.vaultSetupConfirm();
    setVaultStatus(s);
    setSetup(null);
    setView('main');
  });
  const join = () => run('join', async () => {
    const s = await api.vaultJoinRecovery(code.trim());
    setVaultStatus(s);
    setCode('');
    setView('main');
  });
  const sync = () => run('sync', async () => {
    setVaultStatus(await api.vaultSync());
  });

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape' && !busy) {
      e.stopPropagation();
      close();
    }
  };

  let body: ReactNode = null;
  let btns: ReactNode = null;
  const closeBtn = (label = '关闭') => (
    <button type="button" className="cz-acct-dlg__btn" disabled={busy === 'confirm'} onClick={close}>{label}</button>
  );

  if (!status) {
    body = <p className="cz-acct-dlg__text cz-acct-dlg__text--muted">正在读取保险箱状态…</p>;
    btns = closeBtn();
  } else if (view === 'code' && setup) {
    const until = new Date(setup.expiresAt);
    const hhmm = `${String(until.getHours()).padStart(2, '0')}:${String(until.getMinutes()).padStart(2, '0')}`;
    body = (
      <>
        <p className="cz-acct-dlg__text">
          这是恢复码。所有设备都丢失时，只有它能解开云端数据；它只显示这一次，请抄在纸上或存进密码管理器。
        </p>
        <div className="cz-vault-codebox">
          <CodeGrid code={setup.recoveryCode} />
          <div className="cz-vault-codebox__foot">
            <span className="cz-vault-codebox__note">{hhmm} 前有效</span>
            <CopyButton text={setup.recoveryCode} />
          </div>
        </div>
        <label className="ui-checkbox cz-vault-saved">
          <input className="ui-checkbox__input" type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
          <span className="ui-checkbox__box" aria-hidden="true" />
          <span>我已把恢复码离线保存</span>
        </label>
      </>
    );
    btns = (
      <>
        <button type="button" className="cz-acct-dlg__btn" disabled={!!busy} onClick={() => { setSetup(null); setView('main'); }}>取消</button>
        <button type="button" className="cz-acct-dlg__btn cz-acct-dlg__btn--primary cz-vault-primary" disabled={!saved || !!busy} onClick={() => void confirm()}>
          {busy === 'confirm' ? '正在开启…' : '完成开启'}
        </button>
      </>
    );
  } else if (view === 'recovery') {
    body = (
      <>
        <p className="cz-acct-dlg__text">输入开启保险箱时保存的恢复码。大小写、空格和横线都可以忽略。</p>
        <input
          className="cz-acct-dlg__input cz-vault-input"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && code.trim()) void join(); }}
          placeholder="XXXX-XXXX-XXXX-…"
          spellCheck={false}
          autoComplete="off"
          autoFocus
          aria-label="恢复码"
        />
      </>
    );
    btns = (
      <>
        <button type="button" className="cz-acct-dlg__btn" disabled={!!busy} onClick={() => { setView('main'); setError(null); }}>返回</button>
        <button type="button" className="cz-acct-dlg__btn cz-acct-dlg__btn--primary cz-vault-primary" disabled={!code.trim() || !!busy} onClick={() => void join()}>
          {busy === 'join' ? '正在加入…' : '加入'}
        </button>
      </>
    );
  } else {
    switch (status.state) {
      case 'gh_missing':
      case 'gh_logged_out':
        body = (
          <>
            <p className="cz-acct-dlg__text">
              保险箱把加密数据存在你 GitHub 账号下的私有仓库里，需要本机的 GitHub CLI（gh）{status.state === 'gh_missing' ? '。' : '先登录。'}
            </p>
            {status.ghHint && (
              <div className="cz-vault-hint">
                <pre className="cz-vault-hint__text">{status.ghHint}</pre>
                <CopyButton text={status.ghHint} />
              </div>
            )}
          </>
        );
        btns = (
          <>
            {closeBtn()}
            <button type="button" className="cz-acct-dlg__btn cz-acct-dlg__btn--primary cz-vault-primary" disabled={!!busy} onClick={() => void sync()}>
              {busy === 'sync' ? '检测中…' : '重新检测'}
            </button>
          </>
        );
        break;
      case 'disabled':
        body = (
          <>
            <p className="cz-acct-dlg__text">
              开启后，两步验证和邮箱登录信息会加密同步到 GitHub 私有仓库 <b>cosyee-vault</b>。密钥只存在本机，GitHub 上只有密文；同一 Tailscale 账号下的其他设备会自动加入。
            </p>
            {status.gh && <Facts rows={[['GitHub 账号', status.gh.login]]} />}
          </>
        );
        btns = (
          <>
            {closeBtn('取消')}
            <button type="button" className="cz-acct-dlg__btn cz-acct-dlg__btn--primary cz-vault-primary" disabled={!!busy} onClick={() => void begin()}>
              {busy === 'begin' ? '生成恢复码…' : '开启保险箱'}
            </button>
          </>
        );
        break;
      case 'awaiting_key':
        body = (
          <>
            <p className="cz-acct-dlg__text">
              云端已有保险箱。正在向同一 Tailscale 账号下的在线设备请求密钥，对方在线时会自动完成，不用操作。
            </p>
            {status.joiningSince && <Facts rows={[['开始请求', relTime(status.joiningSince, now)]]} />}
            <button type="button" className="cz-vault-link" onClick={() => { setView('recovery'); setError(null); }}>
              没有其他设备在线？输入恢复码
            </button>
          </>
        );
        btns = closeBtn();
        break;
      case 'error':
        body = (
          <>
            <p className="cz-acct-dlg__text">{status.error || '本机密钥读取失败。'}</p>
            <button type="button" className="cz-vault-link" onClick={() => { setView('recovery'); setError(null); }}>
              用恢复码重新加入
            </button>
          </>
        );
        btns = (
          <>
            {closeBtn()}
            <button type="button" className="cz-acct-dlg__btn cz-acct-dlg__btn--primary cz-vault-primary" disabled={!!busy} onClick={() => void sync()}>
              {busy === 'sync' ? '检测中…' : '重新检测'}
            </button>
          </>
        );
        break;
      case 'enabled': {
        const rows: [string, ReactNode][] = [];
        if (status.repo) rows.push(['仓库', status.repo]);
        body = (
          <>
            {rows.length > 0 && <Facts rows={rows} />}
            <ul className="cz-vault-files" aria-label="同步文件">
              {status.files.map((f) => {
                const tone: StatusDotTone = f.lastError ? (f.failSince && now - new Date(f.failSince).getTime() >= 86_400_000 ? 'danger' : 'warn') : f.dirty ? 'accent' : 'ok';
                return (
                  <li key={f.file} className="cz-vault-file">
                    <StatusDot tone={tone} />
                    <span className="cz-vault-file__name">{FILE_LABELS[f.file] ?? f.file}</span>
                    <span className="cz-vault-file__meta" title={f.lastError}>
                      {f.lastError ? f.lastError : f.dirty ? '待上传' : relTime(f.lastOkAt, now)}
                    </span>
                  </li>
                );
              })}
            </ul>
          </>
        );
        btns = (
          <>
            {closeBtn()}
            <button type="button" className="cz-acct-dlg__btn cz-acct-dlg__btn--primary cz-vault-primary" disabled={!!busy || status.syncing} onClick={() => void sync()}>
              <Icon name="refresh" size={13} className={busy === 'sync' || status.syncing ? 'cz-vault-spin' : undefined} />
              <span>{busy === 'sync' || status.syncing ? '同步中…' : '立即同步'}</span>
            </button>
          </>
        );
        break;
      }
    }
  }

  const tone = status ? vaultTone(status) : null;
  return createPortal(
    <div ref={scrimRef} className="cz-acct-dlg__scrim cz-modal-scrim">
      <div
        ref={panelRef}
        className="cz-acct-dlg cz-modal cz-vault-dlg"
        role="dialog"
        aria-modal="true"
        aria-label="保险箱"
        onKeyDown={onKeyDown}
      >
        <div className="cz-vault-head">
          <span className="cz-vault-head__ic"><Icon name="lock" size={16} /></span>
          <span className="cz-vault-head__text">
            <span className="cz-acct-dlg__title">{view === 'code' ? '保存恢复码' : view === 'recovery' ? '输入恢复码' : '保险箱'}</span>
            {tone && view === 'main' && (
              <span className="cz-vault-head__state">
                <StatusDot tone={tone.tone} />
                <span>{tone.label}</span>
              </span>
            )}
          </span>
        </div>
        <div className="cz-vault-body" key={view}>{body}</div>
        {error && <p className="cz-acct-dlg__text cz-acct-dlg__text--error" role="alert">{error}</p>}
        <div className="cz-acct-dlg__btns">{btns}</div>
      </div>
    </div>,
    document.body,
  );
}

function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="cz-vault-facts">
      {rows.map(([k, v]) => (
        <div key={k} className="cz-vault-facts__row">
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}
