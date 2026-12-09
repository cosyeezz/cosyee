// Tailscale 面板真实组件验收页（?dev=tailnet-panel）
// 支持 ?theme=dark|light，并排展示「已配置凭据」与「未配置凭据」两态，便于与 draft.html 的 #panel 对比还原度。
import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import type { RemoteCheck, TailnetAuthKey, TailnetCredInfo, TailnetDevice, TailnetDeviceList } from '@cosyee/shared';
import TailnetPanel, { type TailnetPanelClient } from '../ui/tailnet/TailnetPanel';

const DAY = 86_400_000;

function makeSampleDevices(): TailnetDevice[] {
  const now = Date.now();
  const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();
  return [
    {
      id: 'd-self',
      nodeId: 'n-self',
      name: 'dane-pc',
      dnsName: 'dane-pc.tail1a2b3.ts.net',
      hostName: 'dane-pc',
      addresses: ['100.127.11.101'],
      os: 'Windows',
      self: true,
      online: true,
      lastSeen: null,
      clientVersion: '1.80.2',
      updateAvailable: false,
      keyExpiry: null,
      keyExpiryDisabled: true,
      expired: false,
      tags: [],
      cosyee: null,
    },
    {
      id: 'd-home',
      nodeId: 'n-home',
      name: 'home-server',
      dnsName: 'home-server.tail1a2b3.ts.net',
      hostName: 'home-server',
      addresses: ['100.106.9.14'],
      os: 'Linux',
      self: false,
      online: true,
      lastSeen: null,
      clientVersion: '1.76.1',
      updateAvailable: true,
      keyExpiry: null,
      keyExpiryDisabled: true,
      expired: false,
      tags: ['tag:cosyee'],
      cosyee: null,
    },
    {
      id: 'd-mac',
      nodeId: 'n-mac',
      name: 'danedemacbook-pro',
      dnsName: 'danedemacbook-pro.tail1a2b3.ts.net',
      hostName: 'danedemacbook-pro',
      addresses: ['100.108.140.0'],
      os: 'macOS',
      self: false,
      online: true,
      lastSeen: null,
      clientVersion: '1.80.2',
      updateAvailable: false,
      keyExpiry: iso(6 * DAY),
      keyExpiryDisabled: false,
      expired: false,
      tags: [],
      cosyee: null,
    },
    {
      id: 'd-nas',
      nodeId: 'n-nas',
      name: 'nas',
      dnsName: 'nas.tail1a2b3.ts.net',
      hostName: 'nas',
      addresses: ['100.90.2.7'],
      os: 'Linux',
      self: false,
      online: true,
      lastSeen: null,
      clientVersion: '1.74.0',
      updateAvailable: true,
      keyExpiry: null,
      keyExpiryDisabled: true,
      expired: false,
      tags: ['tag:cosyee'],
      cosyee: null,
    },
    {
      id: 'd-pixel',
      nodeId: 'n-pixel',
      name: 'pixel-8',
      dnsName: 'pixel-8.tail1a2b3.ts.net',
      hostName: 'pixel-8',
      addresses: ['100.70.3.21'],
      os: 'Android',
      self: false,
      online: true,
      lastSeen: null,
      clientVersion: '1.80.0',
      updateAvailable: false,
      keyExpiry: null,
      keyExpiryDisabled: false,
      expired: false,
      tags: [],
      cosyee: null,
    },
    {
      id: 'd-old',
      nodeId: 'n-old',
      name: 'old-laptop',
      dnsName: 'old-laptop.tail1a2b3.ts.net',
      hostName: 'old-laptop',
      addresses: ['100.64.8.2'],
      os: 'Windows',
      self: false,
      online: false,
      lastSeen: iso(-32 * DAY),
      clientVersion: '1.62.0',
      updateAvailable: false,
      keyExpiry: null,
      keyExpiryDisabled: false,
      expired: false,
      tags: [],
      cosyee: null,
    },
    {
      id: 'd-rpi',
      nodeId: 'n-rpi',
      name: 'rpi',
      dnsName: 'rpi.tail1a2b3.ts.net',
      hostName: 'rpi',
      addresses: ['100.99.1.1'],
      os: 'Linux',
      self: false,
      online: false,
      lastSeen: iso(-3 * DAY),
      clientVersion: '1.70.0',
      updateAvailable: false,
      keyExpiry: null,
      keyExpiryDisabled: false,
      expired: false,
      tags: [],
      cosyee: null,
    },
  ];
}

/** 本机作为 Windows 被控端的检测结果：远程桌面已开，流畅度优化 5 项里前 3 项没写（?remote=tuning 时用） */
function makeHostCheck(partial: boolean): RemoteCheck {
  const t = (key: string, label: string, value: number | null, want: number) => ({ key, label, value, want, ok: value === want });
  return {
    nodeId: 'n-self',
    name: 'dane-pc',
    host: '100.127.11.101',
    dnsName: 'dane-pc.tail1a2b3.ts.net',
    targetOs: 'Windows',
    online: true,
    local: true,
    method: 'rdp',
    port: 3389,
    portOpen: true,
    client: { name: '远程桌面连接', installed: true, version: null, latest: null, source: 'system' },
    credential: { needed: true, username: true, password: true, saved: true, savedUser: null },
    ready: false,
    issues: partial
      ? [
          {
            code: 'host-tuning',
            text: '远程桌面没有开启流畅度优化：帧率上限 30、CPU 软件编码，连上后还会自动切到省带宽模式。开启后需重启电脑生效。',
            action: 'tune-host',
          },
        ]
      : [],
    notes: [],
    rdpDownload: true,
    hostStatus: {
      native: { name: '远程桌面', enabled: true, port: 3389 },
      rustdesk: { installed: true, version: '1.3.2', directPort: true },
      tuning: {
        items: [
          t('DWMFRAMEINTERVAL', '帧率上限 60', partial ? null : 15, 15),
          t('AVC444ModePreferred', 'H.264 4:4:4', partial ? null : 1, 1),
          t('AVCHardwareEncodePreferred', '硬件编码', partial ? null : 1, 1),
          t('GraphicsProfile', '可伸缩图形', 1, 1),
          t('ImageQuality', '高画质', 2, 2),
        ],
        ok: !partial,
        pendingReboot: false,
      },
    },
    job: null,
  };
}

function makeMockClient(initialManaged: boolean, hostCheck?: RemoteCheck): TailnetPanelClient {
  let managed = initialManaged;
  let cred: TailnetCredInfo = initialManaged
    ? { configured: true, clientIdHint: 'k123ABC…', tags: ['tag:cosyee'] }
    : { configured: false, clientIdHint: '', tags: ['tag:cosyee'] };
  let devices = makeSampleDevices();

  return {
    tailnetCred: async () => structuredClone(cred),
    tailnetSaveCred: async (input) => {
      managed = true;
      cred = {
        configured: true,
        clientIdHint: `${input.clientId.slice(0, 6)}…`,
        tags: input.tags?.length ? input.tags : ['tag:cosyee'],
      };
      return structuredClone(cred);
    },
    tailnetClearCred: async () => {
      managed = false;
      cred = { configured: false, clientIdHint: '', tags: ['tag:cosyee'] };
      return { ok: true };
    },
    tailnetDevices: async (): Promise<TailnetDeviceList> => ({
      managed,
      tailnet: 'tail1a2b3.ts.net',
      devices: structuredClone(
        managed ? devices : devices.map((d) => ({ ...d, updateAvailable: null, keyExpiryDisabled: null })),
      ),
    }),
    tailnetDeleteDevice: async (id) => {
      devices = devices.filter((d) => d.id !== id);
      return { ok: true };
    },
    tailnetRenameDevice: async (id, name) => {
      devices = devices.map((d) =>
        d.id === id || (id === 'self' && d.self)
          ? { ...d, name, hostName: name, dnsName: `${name}.tail1a2b3.ts.net` }
          : d,
      );
      return { ok: true };
    },
    tailnetSetKeyExpiry: async (id, disabled) => {
      devices = devices.map((d) => (d.id === id ? { ...d, keyExpiryDisabled: disabled } : d));
      return { ok: true };
    },
    tailnetPruneDevices: async (days) => {
      const cutoff = Date.now() - days * DAY;
      const toDel = devices.filter((d) => !d.self && !d.online && d.lastSeen && Date.parse(d.lastSeen) < cutoff);
      devices = devices.filter((d) => !toDel.some((x) => x.id === d.id));
      return { days, deleted: toDel.map((d) => ({ id: d.id, name: d.name })), failed: [] };
    },
    tailnetCreateAuthKey: async (input): Promise<TailnetAuthKey> => {
      const key = 'tskey-auth-kDemo998877665544332211';
      return {
        id: 'k-demo',
        key,
        created: new Date().toISOString(),
        expires: new Date(Date.now() + DAY).toISOString(),
        tags: input?.tags?.length ? input.tags : cred.tags,
        reusable: Boolean(input?.reusable),
        ephemeral: Boolean(input?.ephemeral),
        preauthorized: input?.preauthorized ?? true,
        command: `tailscale up --auth-key=${key}`,
      };
    },
    ...(hostCheck
      ? {
          remoteCheck: async (): Promise<RemoteCheck> => structuredClone(hostCheck),
          remoteConnect: async () => ({ ok: true as const, message: '已打开远程桌面连接' }),
          remoteAction: async () => ({ ok: true as const, message: '正在写入注册表（需要管理员授权）' }),
          remoteRdpUrl: (nodeId: string) => `/api/remote/${encodeURIComponent(nodeId)}/rdp`,
        }
      : {}),
  };
}

export default function TailnetPanelDevPage() {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const q = new URLSearchParams(location.search).get('theme');
    if (q === 'light' || q === 'dark') return q;
    const attr = document.documentElement.dataset.theme;
    return attr === 'light' ? 'light' : 'dark';
  });

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    const el = document.documentElement;
    const obs = new MutationObserver(() => {
      const cur = el.dataset.theme;
      if (cur === 'dark' || cur === 'light') {
        setTheme((prev) => (prev === cur ? prev : cur));
      }
    });
    obs.observe(el, { attributes: true, attributeFilter: ['data-theme'] });
    return () => obs.disconnect();
  }, []);

  const managedClient = useMemo(() => makeMockClient(true), []);
  const unconfiguredClient = useMemo(() => makeMockClient(false), []);
  // ?remote=tuning：本机 Windows 被控端还没开启流畅度优化；?remote=ok：已全部开启
  const remoteMode = new URLSearchParams(location.search).get('remote');
  const tuneClient = useMemo(() => makeMockClient(true, makeHostCheck(true)), []);
  const tunedClient = useMemo(() => makeMockClient(true, makeHostCheck(false)), []);
  const tuneRequest = useMemo(() => ({ nodeId: 'n-self', name: 'dane-pc' }), []);

  return (
    <div className="tn-dev">
      <style>{DEV_CSS}</style>
      <header className="tn-dev__head">
        <div>
          <h1 className="tn-dev__title">Tailscale 面板 · 真实组件预览</h1>
          <p className="tn-dev__sub">已配置 OAuth 凭据（左）与未配置凭据展开态（右）对比</p>
        </div>
        <div className="tn-dev__seg">
          <button
            type="button"
            className={theme === 'dark' ? 'is-on' : ''}
            onClick={() => setTheme('dark')}
          >
            深色
          </button>
          <button
            type="button"
            className={theme === 'light' ? 'is-on' : ''}
            onClick={() => setTheme('light')}
          >
            浅色
          </button>
        </div>
      </header>

      <main className="tn-dev__grid">
        {remoteMode ? (
          <>
            <section className="tn-dev__col">
              <div className="tn-dev__cap">本机 Windows 被控端 · {remoteMode === 'ok' ? '5 项优化都已开启' : '3 项未设置，可一键开启'}</div>
              <TailnetPanel
                open
                inline
                onClose={() => {}}
                client={remoteMode === 'ok' ? tunedClient : tuneClient}
                remoteRequest={tuneRequest}
              />
            </section>
            <section className="tn-dev__col">
              <div className="tn-dev__cap">{remoteMode === 'ok' ? '3 项未设置，可一键开启' : '5 项优化都已开启'}</div>
              <TailnetPanel
                open
                inline
                onClose={() => {}}
                client={remoteMode === 'ok' ? tuneClient : tunedClient}
                remoteRequest={tuneRequest}
              />
            </section>
          </>
        ) : (
          <>
            <section className="tn-dev__col">
              <div className="tn-dev__cap">已配置凭据</div>
              <TailnetPanel open inline onClose={() => {}} client={managedClient} />
            </section>
            <section className="tn-dev__col">
              <div className="tn-dev__cap">未配置凭据</div>
              <TailnetPanel open inline onClose={() => {}} client={unconfiguredClient} defaultCredFormOpen />
            </section>
          </>
        )}
      </main>
    </div>
  );
}

const DEV_CSS = `
.tn-dev {
  min-height: 100vh;
  padding: 24px 28px 64px;
  background: var(--ambient), var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
}
.tn-dev__head {
  max-width: 860px;
  margin: 0 auto 24px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}
.tn-dev__title { margin: 0; font-size: 16px; font-weight: 650; }
.tn-dev__sub { margin: 4px 0 0; font-size: 12px; color: var(--text-3); }
.tn-dev__seg {
  display: inline-flex;
  padding: 2px;
  gap: 2px;
  border-radius: 9px;
  background: var(--bg-sidebar);
  border: 1px solid var(--border);
}
.tn-dev__seg button {
  border: 0;
  border-radius: 7px;
  padding: 4px 12px;
  font-size: 12px;
  color: var(--text-3);
  background: transparent;
  cursor: pointer;
}
.tn-dev__seg button.is-on {
  background: var(--bg-elev);
  color: var(--text);
  font-weight: 600;
}
.tn-dev__grid {
  max-width: 860px;
  margin: 0 auto;
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: center;
  gap: 32px;
}
.tn-dev__col {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-width: 100%;
}
.tn-dev__cap {
  font-size: 12px;
  color: var(--text-3);
}
`;
