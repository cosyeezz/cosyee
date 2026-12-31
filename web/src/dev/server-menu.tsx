import { useMemo, useState } from 'react';
import type { ComponentProps } from 'react';
import type { RemoteOutgoingSession, RemoteSessionStats, TailnetDevice } from '@cosyee/shared';
import type { DirectJob, DirectExperience } from '@cosyee/shared';
import type { DirectRequest, ExperienceRequest } from '../core/direct';
import { DirectExperiences } from '../ui/evolve/DirectExperiences';
import '../ui/evolve/EvolvePanel.css';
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
  /** 本机正连着 office-pc 的远程桌面：good=流畅；poor=卡；none=对方没装 Cosyee，没有指标 */
  stats?: 'good' | 'poor' | 'none';
  /** office-pc 已保存但 Cosyee 服务没响应：行置灰可点，探活失败出「连不上」+「仍然打开」 */
  unreachable?: boolean;
}

function mockStats(over: Partial<RemoteSessionStats>): RemoteSessionStats {
  return {
    id: 'rdp-tcp 0',
    clientIp: '100.88.4.17',
    resolution: '3840x2160',
    fps: 59.6,
    inputFps: 60,
    skipped: { client: 0, network: 0, server: 0 },
    encodeMs: 3.2,
    frameQuality: 100,
    rttMs: 2.4,
    bandwidthKbps: 471759,
    lossPct: 0,
    sentKbps: 18400,
    transport: 'udp',
    quality: 'good',
    at: Date.now(),
    ...over,
  };
}
const SESSIONS: Record<NonNullable<Scene['stats']>, RemoteOutgoingSession[]> = {
  good: [{ nodeId: '2', name: 'office-pc', host: '100.70.221.9', stats: mockStats({}) }],
  poor: [
    {
      nodeId: '2',
      name: 'office-pc',
      host: '100.70.221.9',
      stats: mockStats({ fps: 14.2, inputFps: 30, skipped: { client: 0, network: 12.6, server: 3.1 }, rttMs: 186, lossPct: 6.3, bandwidthKbps: 4200, sentKbps: 3900, frameQuality: 62, encodeMs: 11.4, transport: 'udp', quality: 'poor' }),
    },
  ],
  none: [{ nodeId: '2', name: 'office-pc', host: '100.70.221.9', stats: null, reason: '对方没有安装 Cosyee，看不到指标' }],
};

const SCENES: Scene[] = [
  { id: 'local', cap: '① 选中本机：名称同管理页，行首直连 / 中继，行尾延迟；office-pc 打开后补测', sel: 'local', bridge: true },
  { id: 'remote', cap: '② 选中远程「书房 Mac」：光带沿边框绕行', sel: 'mac', bridge: true },
  { id: 'info', cap: '③ 点 mac-mini 的「⋯」：IP、域名、地址', sel: 'local', bridge: true, open: 'mac' },
  { id: 'self', cap: '④ 选中行也有「⋯」', sel: 'mac', bridge: true, open: 'mac' },
  { id: 'offline', cap: '⑤ 展开离线：build-box 离线', sel: 'local', bridge: true, showOffline: true },
  { id: 'web', cap: '⑥ 网页 / 手机浏览器（没有服务器列表）：列装了 Cosyee 的机器', sel: 'local', bridge: false },
  { id: 'touch', cap: '⑦ 窄屏 + 触屏：图标放大', sel: 'mac', bridge: true, touch: true, narrow: true, open: 'local' },
  { id: 'loading', cap: '⑧ 首次打开、还没有缓存：占位行', sel: 'local', bridge: true, loading: true },
  { id: 'stats', cap: '⑨ 正连着 office-pc 的远程桌面：行内帧率 · 延迟，悬停看详情', sel: 'local', bridge: true, stats: 'good' },
  { id: 'stats-poor', cap: '⑩ 连接质量差：网络跟不上、丢包', sel: 'local', bridge: true, stats: 'poor' },
  { id: 'stats-none', cap: '⑪ 窄屏 + 触屏，对方没装 Cosyee：点按徽标看原因', sel: 'local', bridge: true, stats: 'none', touch: true, narrow: true },
  { id: 'unreachable', cap: '⑫ office-pc 的 Cosyee 没响应：置灰仍可点，点了先探活，连不上给「仍然打开」', sel: 'local', bridge: true, unreachable: true },
];

type Props = ComponentProps<typeof ServerMenu>;
function SceneView({ sc }: { sc: Scene }) {
  const [selected, select] = useState(sc.sel),
    [visible, show] = useState(true);
  const direct = useMemo<DirectRequest>(() => {
    let job: DirectJob | null = null;
    return async (peer, action) => {
      if (action === 'start') job = { peer, id: 'preview', phase: 'ai', message: '常规探测未恢复，正在尝试其他路径', steps: ['检查链路', '双端探测'], updatedAt: Date.now() };
      if (action === 'cancel' && job) job = { ...job, phase: 'cancelled', message: '已保留中继连接' };
      return { job };
    };
  }, []);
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
    // 管理页里 mac-mini 改名成「书房 Mac」：下拉显示同名
    const servers = devices
      .filter((_, i) => [0, 1, 2, 5].includes(i))
      .map((d) => ({ id: d.id, name: d.id === 'mac' ? '书房 Mac' : d.name, url: 'http://' + d.addresses[0] + ':7878' }));
    const saved = [...servers, { id: 'manual', name: 'office.example.com', url: 'https://office.example.com' }];
    const client = {
      tailnetDevices: async () => sc.loading ? new Promise<never>(() => {}) : ({ devices: devices.map((d) => ({ ...d, self: d === current })), managed: true }),
      tailnetCred: async () => ({ configured: true }),
      collabPeers: async () => ({ self: current.name, peers: sc.unreachable ? servers.filter((s) => s.id !== 'office') : servers }),
      // office-pc 还没有探测结果，打开下拉后补测（走中继，186 ms 标警示色）
      localNetwork: async () => ({
        peers: devices.map((d, i) => ({
          id: d.nodeId,
          path: i === 2 ? 'derp' : 'direct',
          probe: [undefined, 3.1, undefined, undefined, 8, undefined][i] === undefined
            ? undefined
            : { at: Date.now(), kind: i === 2 ? 'derp' : 'direct', via: '', latencyMs: [0, 3.1, 48, 0, 8, 0][i] },
        })),
      }),
      localNetworkProbe: async (id: string) =>
        new Promise((r) => setTimeout(() => r({ peers: [{ id, probe: { at: Date.now(), kind: 'derp', via: '', latencyMs: 186 } }] }), 600)),
      // mac-mini 凭据已齐（直接拉起），其他机器转去 Tailscale 面板补凭据
      remoteCheck: async (nodeId: string) => ({ ready: nodeId === '1' }),
      remoteOutgoing: async () => ({ sessions: sc.stats ? SESSIONS[sc.stats] : [] }),
      remoteConnect: async () => new Promise((r) => setTimeout(() => r({ ok: true, message: '已打开屏幕共享 mac-mini' }), 600)),
    } as unknown as Props['client'];
    // 切换前探活：不可达场景里 office-pc 1 秒后判不通，其余 0.4 秒后通
    const reach = (url: string) =>
      new Promise<boolean>((r) => setTimeout(() => r(!(sc.unreachable && url.includes('100.70.221.9'))), sc.unreachable ? 1000 : 400));
    return {
      client,
      reach,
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
          direct={direct}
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
function HistoryPreview() {
  const request = useMemo<ExperienceRequest>(() => {
    let items: DirectExperience[] = ['刷新双端地址后重新探测', '调整探测顺序'].map((title, i) => ({
      title, id: String(i), peer: i ? '100.101.12.34' : '100.70.221.9', enabled: !i, manual: !!i,
      successes: i ? 1 : 4, failures: i, updatedAt: Date.now(),
    }));
    return async (action, id) => {
      if (action === 'clear') items = [];
      if (action === 'delete') items = items.filter(item => item.id !== id);
      if (action === 'enable' || action === 'disable') items = items.map(item => item.id === id ? { ...item, enabled: action === 'enable' } : item);
      return { items };
    };
  }, []);
  return <div className="cz-evolve-net"><DirectExperiences request={request} kick={0} /></div>;
}

export default function Preview() {
  const only = new URLSearchParams(location.search).get('scene');
  if (only === 'experience') return <HistoryPreview />;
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
