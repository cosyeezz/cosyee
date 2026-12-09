import { useMemo, useState } from 'react';
import type { ComponentProps } from 'react';
import type { TailnetDevice } from '@cosyee/shared';
import ServerMenu from '../ui/servers/ServerMenu';
import { Icon } from '../ui/icons/Icon';
import './server-menu.css';
interface Scene {
  id: string;
  cap: string;
  sel: string;
  bridge: boolean;
  touch?: boolean;
  narrow?: boolean;
  open?: string;
  showOffline?: boolean;
  loading?: boolean;
}

const SCENES: Scene[] = [
  { id: 'local', cap: '① 选中本机：只列服务器列表里的机器，行首是连接方式', sel: 'local', bridge: true },
  { id: 'remote', cap: '② 选中远程 mac-mini', sel: 'mac', bridge: true },
  { id: 'info', cap: '③ 点 mac-mini 的「⋯」：IP、域名、地址', sel: 'local', bridge: true, open: 'mac' },
  { id: 'self', cap: '④ 选中行也有「⋯」', sel: 'mac', bridge: true, open: 'mac' },
  { id: 'offline', cap: '⑤ 展开离线：build-box 离线', sel: 'local', bridge: true, showOffline: true },
  { id: 'web', cap: '⑥ 网页 / 手机浏览器（没有服务器列表）：列装了 Cosyee 的机器', sel: 'local', bridge: false },
  { id: 'touch', cap: '⑦ 窄屏 + 触屏：图标放大', sel: 'mac', bridge: true, touch: true, narrow: true, open: 'local' },
  { id: 'loading', cap: '⑧ 首次打开、还没有缓存：占位行', sel: 'local', bridge: true, loading: true },
];

type Props = ComponentProps<typeof ServerMenu>;
function SceneView({ sc }: { sc: Scene }) {
  const [selected, select] = useState(sc.sel),
    [visible, show] = useState(true);
  const devices = useMemo(
    () =>
      ['desktop-3q5541l', 'mac-mini', 'office-pc', 'nas', 'iphone-15', 'build-box'].map(
        (name, i) =>
          ({
            name,
            id: ['local', 'mac', 'office', 'nas', 'phone', 'build'][i],
            nodeId: String(i),
            dnsName: name + '.tail9c2e.ts.net',
            hostName: name,
            addresses: [['100.88.4.17', '100.101.12.34', '100.70.221.9', '100.64.9.2', '100.90.3.44', '100.77.5.6'][i]],
            online: i < 4,
            os: ['Windows', 'macOS', 'Windows', 'Linux', 'iOS', 'Linux'][i],
            self: false,
            cosyee: null,
            keyExpiryDisabled: false,
          }) as TailnetDevice,
      ),
    [],
  );
  const current = devices.find((d) => d.id === selected) ?? devices[0];
  const props = useMemo(() => {
    const servers = devices
      .filter((_, i) => [0, 1, 2, 5].includes(i))
      .map((d) => ({ id: d.id, name: d.name, url: 'http://' + d.addresses[0] + ':7878' }));
    const saved = [...servers, { id: 'manual', name: 'office.example.com', url: 'https://office.example.com' }];
    const client = {
      tailnetDevices: async () => sc.loading ? new Promise<never>(() => {}) : ({ devices: devices.map((d) => ({ ...d, self: d === current })), managed: true }),
      tailnetCred: async () => ({ configured: true }),
      collabPeers: async () => ({ self: current.name, peers: servers }),
      localNetwork: async () => ({
        peers: devices.map((d, i) => ({ id: d.nodeId, path: i === 2 ? 'derp' : 'direct' })),
      }),
      // mac-mini 凭据已齐（直接拉起），其他机器转去 Tailscale 面板补凭据
      remoteCheck: async (nodeId: string) => ({ ready: nodeId === '1' }),
      remoteConnect: async () => new Promise((r) => setTimeout(() => r({ ok: true, message: '已打开屏幕共享 mac-mini' }), 600)),
    } as unknown as Props['client'];
    return {
      client,
      shell: {
        __cosyeeServers: sc.bridge ? JSON.stringify(saved) : undefined,
        __cosyeePeers: [{ me: true, ips: devices[0].addresses }],
        __cosyeeGoServer: (url: string) => {
          select(saved.find((s) => s.url === url)?.id ?? 'local');
          show(true);
        },
        __cosyeeOpenServerList: () => show(false),
      },
    };
  }, [current, devices, sc]);
  return (
    <section className={'smd-scene' + (sc.narrow ? ' is-narrow' : '')} data-scene={sc.id}>
      <div className="smd-dev__cap">{sc.cap}</div>
      <button className="smd-crumb" onClick={() => show(!visible)}>
        <Icon name="tailnet" size={14} />
        {selected === 'manual' ? 'office.example.com' : current.name}
        <Icon name="chevron-down" size={12} />
      </button>
      {visible && (
        <ServerMenu
          {...props}
          origin={selected === 'manual' ? 'https://office.example.com' : 'http://' + current.addresses[0] + ':7878'}
          bridge={sc.bridge}
          initial={{ ...sc, open: sc.bridge ? sc.open : undefined }}
          onClose={() => show(false)}
          onRemoteSetup={(t) => console.info(`打开 Tailscale 面板：远程连接 ${t.name}`)}
        />
      )}
    </section>
  );
}
export default function Preview() {
  const only = new URLSearchParams(location.search).get('scene');
  return (
    <div className="smd-dev" style={{ paddingInline: 'min(2vw, 24px)' }}>
      <h1 className="smd-dev__title">服务器下拉</h1>
      <div className="smd-dev__grid">
        {SCENES.filter((s) => !only || only === s.id).map((sc) => (
          <SceneView key={sc.id} sc={sc} />
        ))}
      </div>
    </div>
  );
}
