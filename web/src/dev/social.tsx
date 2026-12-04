// 「社交」小节真实组件调试页：http://127.0.0.1:5273/?dev=social&theme=dark|light&browser=on|off|none&w=340
// 渲染 web/src/ui/video/VideoSection.tsx，mock api.videoStatus 喂入确定性假数据。
//   browser=on   浏览器运行中（source: cdp）
//   browser=off  浏览器未运行（source: file，默认）
//   browser=none 从没检测过（source: none，登录态全为未检测）
//   w            面板宽度，默认 340
import { useLayoutEffect, useMemo } from 'react';
import type { SocialSiteStatus, VideoStatus } from '@cosyee/shared';
import '../styles/tokens.css';
import '../styles/motion.css';
import '../ui/context/ContextPanel.css';
import { api } from '../core/api';
import { FoldGroupContext, useFoldGroupState } from '../ui/context/Fold';
import { VideoSection } from '../ui/video/VideoSection';

type Src = 'cdp' | 'file' | 'none';

function buildStatus(src: Src): VideoStatus {
  const now = Date.now();
  const checkedAt = src === 'none' ? null : now - 3 * 60_000;
  const site = (p: Partial<SocialSiteStatus> & Pick<SocialSiteStatus, 'platform' | 'name' | 'category'>): SocialSiteStatus => ({
    login: 'cookie',
    cooldownUntil: null,
    loggedIn: null,
    homeUrl: 'about:blank',
    checkedAt,
    source: src,
    ...p,
    ...(src === 'none' && p.login !== 'none' ? { loggedIn: null } : {}),
  });
  const sites: SocialSiteStatus[] = [
    site({ platform: 'bilibili', name: 'B站', category: 'video', loggedIn: true, today: 3, limit: 20 }),
    site({ platform: 'douyin', name: '抖音', category: 'video', loggedIn: false, today: 0, limit: 20 }),
    site({ platform: 'xiaohongshu', name: '小红书', category: 'video', loggedIn: true, today: 6, limit: 20, cooldownUntil: now + 42 * 60_000, cooldownReason: '出现验证码' }),
    site({ platform: 'youtube', name: 'YouTube', category: 'video', loggedIn: true, today: 20, limit: 20 }),
    site({ platform: 'tiktok', name: 'TikTok', category: 'video', loggedIn: null, today: 0, limit: 20 }),
    site({ platform: 'x', name: 'X', category: 'community', loggedIn: true }),
    site({ platform: 'linuxdo', name: 'linux.do', category: 'community', loggedIn: false, cooldownUntil: now + 18 * 60_000, cooldownReason: '测试' }),
    site({ platform: 'wechat-mp', name: '微信公众号', category: 'community', login: 'none', loggedIn: null }),
  ];
  return {
    settings: { proxy: 'system', maxMinutes: 30, dailyLimit: 20 },
    platforms: [],
    sites,
    components: { ffmpeg: true, ytdlp: true },
    cacheBytes: 412 * 1024 * 1024,
  } as unknown as VideoStatus;
}

function Host() {
  const group = useFoldGroupState('video');
  return (
    <FoldGroupContext.Provider value={group}>
      <VideoSection />
    </FoldGroupContext.Provider>
  );
}

export default function SocialDev() {
  const q = useMemo(() => new URLSearchParams(location.search), []);
  const src: Src = q.get('browser') === 'on' ? 'cdp' : q.get('browser') === 'none' ? 'none' : 'file';
  const width = Number(q.get('w')) || 340;
  useMemo(() => {
    const a = api as unknown as Record<string, unknown>;
    a.videoStatus = async () => buildStatus(src);
    a.browserOpen = async () => ({});
  }, [src]);
  useLayoutEffect(() => {
    const t = q.get('theme');
    if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
  }, [q]);
  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg)', padding: 16, boxSizing: 'border-box' }}>
      <div
        className="cz-ctx"
        data-block="panel"
        style={{ width, height: 'auto', background: 'var(--bg-side)', border: '1px solid var(--border)', borderRadius: 'var(--r-lg)', overflow: 'visible' }}
      >
        <div className="cz-ctx__body" style={{ flex: 'none', overflow: 'visible' }}>
          <Host />
        </div>
      </div>
    </div>
  );
}
