// Tailscale 面板真实组件验收页（?dev=tailnet-panel）
// 支持 ?theme=dark|light，并排展示「已配置凭据」与「未配置凭据」两态，便于与 draft.html 的 #panel 对比还原度。
import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import type { TailnetAuthKey, TailnetCredInfo, TailnetDevice, TailnetDeviceList } from '@cosyee/shared';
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

function makeMockClient(initialManaged: boolean): TailnetPanelClient {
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
        <section className="tn-dev__col">
          <div className="tn-dev__cap">已配置凭据</div>
          <TailnetPanel open inline onClose={() => {}} client={managedClient} />
        </section>
        <section className="tn-dev__col">
          <div className="tn-dev__cap">未配置凭据</div>
          <TailnetPanel open inline onClose={() => {}} client={unconfiguredClient} defaultCredFormOpen />
        </section>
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
