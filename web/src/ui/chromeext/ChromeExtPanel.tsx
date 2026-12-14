// 工具箱「Chrome 扩展」：居中模态，三步——① 把随服务端分发的扩展装到 ~/.cosyee/chrome-extension（可打开文件夹）
// ② 在 Chrome 里「加载已解压的扩展程序」③ 配对（内嵌保险箱设置里的同一个区块）。
// 安装与打开文件夹落在服务器桌面上，只有在 Cosyee 所在电脑上访问时可用；远程时只显示路径。
// 数据经 ChromeExtClient 取（默认走 api.tabsExt*），dev 预览页注入假 client。
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { TabsExtStatus } from '@cosyee/shared';
import { api } from '../../core/api';
import { copyText } from '../../core/browser';
import { Icon } from '../icons/Icon';
import { Button, IconButton, StatusDot, type StatusDotTone } from '../kit';
import { useDismiss } from '../sidebar/useDismiss';
import { useFocusTrap } from '../sidebar/useFocusTrap';
import { inertLeaving, useAlwaysPresence } from '../twofa/motion';
import { TabsExtensionSection, type TabsWebClient } from '../vault/memo/TabsExtensionSection';
import './ChromeExtPanel.css';

export interface ChromeExtClient {
  status(): Promise<TabsExtStatus>;
  install(): Promise<TabsExtStatus>;
  open(): Promise<TabsExtStatus>;
  /** 配对区块用的 client；不传用默认（走 api） */
  tabs?: TabsWebClient;
}

const defaultClient: ChromeExtClient = {
  status: () => api.tabsExtStatus(),
  install: () => api.tabsExtInstall(),
  open: () => api.tabsExtOpen(),
};

export interface ChromeExtPanelProps {
  open: boolean;
  onClose: () => void;
  client?: ChromeExtClient;
}

const TRIGGERS = 'cosyee-titlebar, [data-toolbox-trigger], .cz-shell__expand';
const EXT_URL = 'chrome://extensions';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function stateOf(st: TabsExtStatus | null): { tone: StatusDotTone; text: string } {
  if (!st) return { tone: 'muted', text: '正在读取…' };
  if (!st.bundled) return { tone: 'danger', text: '安装包缺失' };
  if (!st.installed) return { tone: 'muted', text: '未安装' };
  if (!st.upToDate) return { tone: 'warn', text: '有更新' };
  return { tone: 'ok', text: '已是最新' };
}

export default function ChromeExtPanel({ open, onClose, client = defaultClient }: ChromeExtPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const { mounted, leaving } = useAlwaysPresence(open, panelRef, 140);
  const [st, setSt] = useState<TabsExtStatus | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<'install' | 'open' | null>(null);
  const [msg, setMsg] = useState<{ text: string; tone: 'ok' | 'danger' } | null>(null);
  const msgTimer = useRef<number>();

  useFocusTrap(panelRef, open && !leaving);
  useDismiss(open && !leaving, panelRef, onClose, { ignore: TRIGGERS });

  const toast = useCallback((text: string, tone: 'ok' | 'danger' = 'ok') => {
    window.clearTimeout(msgTimer.current);
    setMsg({ text, tone });
    msgTimer.current = window.setTimeout(() => setMsg(null), 4000);
  }, []);
  useEffect(() => () => window.clearTimeout(msgTimer.current), []);

  const load = useCallback(() => {
    client.status().then((s) => { setSt(s); setErr(null); }).catch((e) => setErr(errText(e)));
  }, [client]);
  useEffect(() => {
    if (open) load();
  }, [open, load]);

  const act = async (kind: 'install' | 'open') => {
    setBusy(kind);
    const wasInstalled = !!st?.installed;
    try {
      const next = await (kind === 'install' ? client.install() : client.open());
      setSt(next);
      if (kind === 'install') {
        toast(wasInstalled ? '已更新。到 chrome://extensions 点扩展卡片上的刷新按钮生效' : '已安装到本机，接着在 Chrome 里加载这个文件夹');
      } else {
        toast('已在文件管理器中打开');
      }
    } catch (e) {
      toast(errText(e), 'danger');
    } finally {
      setBusy(null);
    }
  };

  const copy = (text: string, what: string) =>
    void copyText(text).then((ok) => toast(ok ? `已复制${what}` : '复制失败', ok ? 'ok' : 'danger'));

  if (!mounted) return null;

  const state = stateOf(st);
  const canAct = !!st?.local && !!st.bundled;
  const installLabel = !st?.installed ? '安装到本机' : st.upToDate ? '重新安装' : '更新';

  return createPortal(
    <div className={`cz-cext-scrim${leaving ? ' is-leaving' : ''}`}>
      <div
        ref={panelRef}
        className={`cz-cext${leaving ? ' is-leaving' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label="Chrome 扩展"
        {...inertLeaving(leaving)}
      >
        <header className="cz-cext-head">
          <span className="cz-cext-head__ic"><Icon name="puzzle" size={17} /></span>
          <div className="cz-cext-head__info">
            <div className="cz-cext-head__title">Chrome 扩展</div>
            <div className="cz-cext-head__sub">闲置标签自动归档、可搜索恢复，书签栏自动分类整理</div>
          </div>
          <IconButton onClick={onClose} title="关闭" aria-label="关闭 Chrome 扩展"><Icon name="close" size={16} /></IconButton>
        </header>

        <div className="cz-cext-body">
          <section className="cz-cext-step" aria-labelledby="cext-step-1">
            <div className="cz-cext-step__head">
              <span className="cz-cext-step__num" aria-hidden="true">1</span>
              <h3 id="cext-step-1" className="cz-cext-step__title">安装到本机</h3>
              <span className="cz-cext-state">
                <StatusDot tone={state.tone} />
                {state.text}
                {st?.bundled?.version && <span className="cz-cext-state__ver">v{st.bundled.version}</span>}
              </span>
            </div>
            {err && !st ? (
              <div className="cz-cext-note is-danger" role="alert">
                <span>读取失败：{err}</span>
                <Button variant="ghost" size="sm" onClick={load}>重试</Button>
              </div>
            ) : (
              <>
                <p className="cz-cext-desc">Chrome 从这个文件夹加载扩展，装好后不要删除或移动它。</p>
                <div className="cz-cext-path">
                  <code className="cz-cext-path__text" title={st?.dir}>{st?.dir ?? '…'}</code>
                  <IconButton size="sm" title="复制路径" aria-label="复制文件夹路径" disabled={!st} onClick={() => st && copy(st.dir, '路径')}>
                    <Icon name="copy" size={14} />
                  </IconButton>
                </div>
                <div className="cz-cext-acts">
                  <Button
                    variant={st?.installed && st.upToDate ? 'neutral' : 'primary'}
                    size="sm"
                    disabled={!canAct || busy !== null}
                    loading={busy === 'install'}
                    onClick={() => void act('install')}
                  >
                    {installLabel}
                  </Button>
                  <Button size="sm" disabled={!canAct || busy !== null} loading={busy === 'open'} onClick={() => void act('open')}>
                    <Icon name="folder-open" size={14} />
                    打开文件夹
                  </Button>
                </div>
                {st && !st.bundled && (
                  <p className="cz-cext-note is-danger">当前服务端没有带上扩展安装包，升级 Cosyee 服务端后再试。</p>
                )}
                {st && st.bundled && !st.local && (
                  <p className="cz-cext-note">安装和打开文件夹要在 Cosyee 所在的电脑上操作；扩展也只能连接本机的 Cosyee。</p>
                )}
                {st?.installed && !st.upToDate && st.bundled && (
                  <p className="cz-cext-note is-warn">有新版本：点「更新」后，到 chrome://extensions 点扩展卡片上的刷新按钮。</p>
                )}
              </>
            )}
          </section>

          <section className="cz-cext-step" aria-labelledby="cext-step-2">
            <div className="cz-cext-step__head">
              <span className="cz-cext-step__num" aria-hidden="true">2</span>
              <h3 id="cext-step-2" className="cz-cext-step__title">在 Chrome 中加载</h3>
            </div>
            <ol className="cz-cext-steps">
              <li>
                在 Chrome 地址栏打开
                <button type="button" className="cz-cext-url" onClick={() => copy(EXT_URL, '地址，粘贴到 Chrome 地址栏')} title="复制地址">
                  {EXT_URL}
                  <Icon name="copy" size={12} />
                </button>
              </li>
              <li>打开右上角的「开发者模式」</li>
              <li>点「加载已解压的扩展程序」，选择上面的文件夹</li>
              <li>扩展会自动打开配对页，端口保持 7878</li>
            </ol>
            <p className="cz-cext-desc">每个 Chrome 用户（个人资料）都要各自加载并配对一次。</p>
          </section>

          <section className="cz-cext-step" aria-labelledby="cext-step-3">
            <div className="cz-cext-step__head">
              <span className="cz-cext-step__num" aria-hidden="true">3</span>
              <h3 id="cext-step-3" className="cz-cext-step__title">配对</h3>
            </div>
            <TabsExtensionSection title={null} client={client.tabs} onToast={(t) => toast(t, /失败|未启用|还没启用/.test(t) ? 'danger' : 'ok')} />
          </section>
        </div>

        {msg && (
          <div className={`cz-cext-toast${msg.tone === 'danger' ? ' is-danger' : ''}`} role="status" aria-live="polite">
            {msg.text}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
