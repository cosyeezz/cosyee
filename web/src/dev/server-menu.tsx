import { useMemo, useState } from 'react';
import type { ComponentProps } from 'react';
import type { TailnetDevice } from '@cosyee/shared';
import ServerMenu from '../ui/servers/ServerMenu';
import { Icon } from '../ui/icons/Icon';
import type { Feat } from '../ui/servers/serverMenuUtil';
import './server-menu-draft.css';
interface Open {
  row: string;
  kind: 'android' | 'remote' | 'info';
  renaming?: boolean;
}
interface Scene {
  id: string;
  cap: string;
  sel: string;
  bridge: boolean;
  touch?: boolean;
  narrow?: boolean;
  open?: Open;
  showOffline?: boolean;
  bubble?: { row: string; feat: Feat };
}

const SCENES: Scene[] = [
  { id: 'local', cap: '① 选中本机：只列在线机器，行首是连接方式', sel: 'local', bridge: true },
  { id: 'remote', cap: '② 选中远程 mac-mini：本机行只剩「安卓」', sel: 'mac', bridge: true },
  {
    id: 'android',
    cap: '③ 点 mac-mini 的「安卓」：模拟器小列表',
    sel: 'local',
    bridge: true,
    open: { row: 'mac', kind: 'android' },
  },
  {
    id: 'cred',
    cap: '④ 点 office-pc 的「远程连接」，缺凭据：补填',
    sel: 'local',
    bridge: true,
    open: { row: 'office', kind: 'remote' },
  },
  {
    id: 'guide',
    cap: '④b 点 office-pc 的「远程连接」，没有辅助功能权限：卡片内显示授权引导',
    sel: 'local',
    bridge: true,
    open: { row: 'office', kind: 'remote' },
  },
  {
    id: 'web',
    cap: '⑤ 网页 / 手机浏览器（无本机桥）：远程连接、投屏置灰',
    sel: 'local',
    bridge: false,
    open: { row: 'mac', kind: 'android' },
  },
  { id: 'offline', cap: '⑥ 展开「离线 2 台」：不能切换，⋯ 仍可看信息', sel: 'local', bridge: true, showOffline: true },
  {
    id: 'info',
    cap: '⑦ 点 mac-mini 的「⋯」：IP、域名、连接地址、改名',
    sel: 'local',
    bridge: true,
    open: { row: 'mac', kind: 'info' },
  },
  { id: 'rename', cap: '⑧ 改名', sel: 'local', bridge: true, open: { row: 'office', kind: 'info', renaming: true } },
  {
    id: 'self',
    cap: '⑨ 选中行也有「⋯」：复制当前机器的地址',
    sel: 'mac',
    bridge: true,
    open: { row: 'mac', kind: 'info' },
  },
  {
    id: 'touch',
    cap: '⑩ 窄屏 + 触屏：图标放大，长按看说明',
    sel: 'mac',
    bridge: true,
    touch: true,
    narrow: true,
    open: { row: 'local', kind: 'android' },
    bubble: { row: 'office', feat: 'remote' },
  },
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
    let credential = false;
    const avds = ['Pixel_7_API_34', 'Pixel_Tablet_API_35'].map((name, i) => ({
      name,
      running: !i,
      booted: !i,
      serial: 'emulator-' + i,
      busy: null,
    }));
    let localBooted = false;
    let mirror: { machine: string; serial: string } | null = null;
    const client = {
      tailnetDevices: async () => ({ devices: devices.map((d) => ({ ...d, self: d === current })), managed: true }),
      tailnetCred: async () => ({ configured: true }),
      collabPeers: async () => ({ self: current.name, peers: servers }),
      localNetwork: async () => ({
        peers: devices.map((d, i) => ({ id: d.nodeId, path: i === 2 ? 'derp' : 'direct' })),
      }),
      androidRemoteAvds: async () => ({ avds }),
      androidLocalState: async () => ({
        avds: [{ ...avds[0], name: 'Pixel_8_API_35', running: localBooted, booted: localBooted }],
      }),
      androidRemoteStart: async (_: string, name: string) => {
        const a = avds.find((x) => x.name === name)!;
        a.running = a.booted = true;
      },
      localAndroidStart: async () => {
        localBooted = true;
      },
      androidMirrors: async () => (mirror ? [{ id: 'mirror', ...mirror }] : []),
      androidMirror: async (machine: string, serial: string) => {
        mirror = { machine, serial };
      },
      androidStopMirror: async () => {
        mirror = null;
      },
      remoteCheck: async (id: string) => ({
        ready: id !== '2' || credential || sc.id === 'guide',
        credential: { needed: true, password: true, username: true, saved: credential },
        issues: [
          { code: 'credential-missing', text: '首次连接 office-pc 要一次 Windows 账号密码，只存进本机系统凭据库。' },
        ],
      }),
      remoteConnect: async () =>
        sc.id === 'guide'
          ? { ok: true, message: '已打开 Windows App，可以先双击「office-pc (Cosyee)」连接（密码已保存）', guide: 'accessibility' }
          : { ok: true },
      remoteAction: async () => ({ ok: true, message: '已打开 系统设置 → 辅助功能' }),
      remoteSaveCredential: async () => {
        credential = true;
      },
      transferSend: async () => ({ ok: true }),
      tailnetRenameDevice: async (id: string, name: string) => {
        (id === 'self' ? current : devices.find((d) => d.id === id)!).name = name;
      },
      tailnetSetKeyExpiry: async (id: string, v: boolean) => {
        devices.find((d) => d.id === id)!.keyExpiryDisabled = v;
      },
      tailnetDeleteDevice: async (id: string) => {
        devices.splice(
          devices.findIndex((d) => d.id === id),
          1,
        );
      },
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
        __cosyeeLocalRemote: { sendFiles: async () => ({ canceled: false, sent: ['sample'], failed: [] }) },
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
          remote={!sc.bridge || current !== devices[0]}
          bridge={sc.bridge}
          initial={{ ...sc, open: sc.bridge ? sc.open : undefined }}
          onClose={() => show(false)}
          onAndroid={() => show(false)}
          onTailnet={() => show(false)}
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
