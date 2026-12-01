// 自我优化面板调试页：http://127.0.0.1:5273/?dev=evolve（走 vite 代理到本机服务，用真实接口数据，不做 mock）
// 参数：theme=dark|light
// 页面上的「入口图标」用来验证原位放大（FLIP）与关闭路径；「预览轻提示」用真实摘要里的第一个对象弹一次提示。
// 接口还没就绪（404）时面板显示空态，不会崩。
import { useEffect, useState } from 'react';
import type { EvolveTarget } from '@cosyee/shared';
import '../styles/tokens.css';
import '../styles/motion.css';
import '../ui/sidebar/Sidebar.css';
import { socket } from '../core/api';
import { EvolveEntry } from '../ui/evolve/EvolveEntry';
import { EvolvePanel } from '../ui/evolve/EvolvePanel';
import { EvolveToast } from '../ui/evolve/EvolveToast';
import { targetLabel } from '../ui/evolve/model';
import { useEvolveFeed } from '../ui/evolve/useEvolveFeed';

export default function EvolveDev() {
  const feed = useEvolveFeed();
  const params = new URLSearchParams(location.search);
  const [theme, setTheme] = useState<'dark' | 'light'>(() => (params.get('theme') === 'light' ? 'light' : 'dark'));
  const [open, setOpen] = useState<{ target: EvolveTarget | null } | null>(null);
  const [preview, setPreview] = useState<{ target: EvolveTarget; seq: number } | null>(null);
  const [log, setLog] = useState<string[]>([]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  useEffect(() => {
    socket.connect();
  }, []);

  const note = (s: string) => setLog((l) => [s, ...l].slice(0, 6));
  const first = feed.summary?.targets[0]?.target ?? null;

  return (
    <div style={{ minHeight: '100vh', padding: 24, background: 'var(--bg)', color: 'var(--text)', fontSize: 13 }}>
      <h1 style={{ fontSize: 16, margin: '0 0 12px' }}>自我优化面板（真实接口）</h1>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <span style={{ padding: 6, border: '1px solid var(--border)', borderRadius: 8, background: 'var(--bg-sidebar)' }}>
          <EvolveEntry due={feed.summary?.due.length ?? 0} onOpen={() => setOpen({ target: null })} />
        </span>
        <button type="button" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>
          {theme === 'dark' ? '切换浅色' : '切换深色'}
        </button>
        <button type="button" disabled={!first} onClick={() => first && setPreview({ target: first, seq: Date.now() })}>
          预览轻提示
        </button>
        <span style={{ color: 'var(--text-3)' }}>
          {feed.summary ? `${feed.summary.targets.length} 个对象，${feed.summary.due.length} 个达到阈值，阈值 ${feed.summary.threshold}` : '摘要尚未读取到（接口未就绪时为空）'}
        </span>
      </div>
      <pre style={{ marginTop: 16, color: 'var(--text-3)', fontSize: 12 }}>{log.join('\n')}</pre>

      {open && (
        <EvolvePanel
          summary={feed.summary}
          rev={feed.rev}
          focusTarget={open.target}
          onClose={() => setOpen(null)}
          onJumpSession={(id) => { note(`跳转会话 ${id}`); return false; }}
          onStartInNewSession={(text) => note(`预填并新建会话：${text}`)}
        />
      )}
      <EvolveToast
        toast={preview ?? feed.toast}
        label={(preview ?? feed.toast) ? targetLabel(feed.summary, (preview ?? feed.toast)!.target) : ''}
        suppressed={!!open}
        onOpen={(t) => { setPreview(null); feed.dismissToast(); setOpen({ target: t }); }}
        onLaunch={(t) => note(`预填并新建会话：/cosyee:evolve ${t}`)}
        onDismiss={() => { setPreview(null); feed.dismissToast(); }}
      />
    </div>
  );
}
