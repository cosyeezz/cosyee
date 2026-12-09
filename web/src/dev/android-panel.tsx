// 安卓模拟器面板真实组件验收页（?dev=android-panel）
// 假数据客户端，?scene=ready|install|empty 切换场景，?theme=dark|light 切换主题。
import { useLayoutEffect, useMemo, useState } from 'react';
import type { AndroidAvd, AndroidMirror, AndroidRemoteList, AndroidState, ComponentStatus, TailnetDeviceList } from '@cosyee/shared';
import AndroidPanel, { type AndroidPanelClient } from '../ui/android/AndroidPanel';

type Scene = 'ready' | 'install' | 'empty';
const SCENES: { id: Scene; name: string }[] = [
  { id: 'ready', name: '已装好' },
  { id: 'install', name: '安装中' },
  { id: 'empty', name: '没装套件' },
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ok = async () => {
  await sleep(300);
  return { ok: true as const };
};

const avd = (o: Partial<AndroidAvd>): AndroidAvd => ({
  name: 'Pixel8_API37',
  device: 'pixel_8',
  api: 37,
  abi: 'arm64-v8a',
  width: 1080,
  height: 2400,
  running: false,
  booted: false,
  serial: null,
  phoneNumber: null,
  carrier: null,
  proxy: { enabled: false, url: '' },
  pendingRestart: false,
  startedByCosyee: true,
  lastError: null,
  ...o,
});

function makeState(scene: Scene): AndroidState {
  const installed = scene === 'ready';
  return {
    machine: 'mac-mini',
    sdk: {
      root: '/Users/me/Library/Android/sdk',
      installed,
      adb: installed ? '/sdk/platform-tools/adb' : null,
      emulator: installed ? '/sdk/emulator/emulator' : null,
      scrcpy: installed ? '/opt/homebrew/bin/scrcpy' : null,
      platformToolsVersion: installed ? '36.0.0' : null,
      emulatorVersion: installed ? '36.1.9' : null,
      systemImages: installed ? ['system-images/android-37.0/google_apis_playstore/arm64-v8a/'] : [],
      accel: null,
    },
    avds: installed
      ? [
          avd({ running: true, booted: true, serial: 'emulator-5554', phoneNumber: '8613800138000', carrier: '46000', pendingRestart: true }),
          avd({ name: 'Pixel6_test', device: 'pixel_6', width: 1080, height: 2340, proxy: { enabled: true, url: 'http://127.0.0.1:7890' } }),
          avd({ name: 'Tablet', device: 'pixel_tablet', width: 2560, height: 1600, lastError: '启动失败：模拟器 60 秒内没连上 adb' }),
        ]
      : [],
    backups: installed ? [{ file: 'Pixel8_API37-20261207-1830.tar.gz', avd: 'Pixel8_API37', at: Date.now() - 26 * 3600_000, bytes: 3_400_000_000 }] : [],
    backupDir: '/Users/me/AvdBackups',
    share: { enabled: true, reachable: true },
    presets: [
      { id: 'pixel8', name: 'Pixel 8', device: 'pixel_8', width: 1080, height: 2400, density: 420 },
      { id: 'pixel6', name: 'Pixel 6', device: 'pixel_6', width: 1080, height: 2340, density: 411 },
      { id: 'tablet', name: 'Pixel Tablet', device: 'pixel_tablet', width: 2560, height: 1600, density: 320 },
    ],
    carriers: [
      { mccmnc: '46000', label: '中国移动', name: 'CMCC', cc: '86' },
      { mccmnc: '46001', label: '中国联通', name: 'CHN-UNICOM', cc: '86' },
      { mccmnc: '310260', label: 'T-Mobile（美国）', name: 'T-Mobile', cc: '1' },
    ],
    busy: installed ? { Pixel6_test: '备份' } : {},
  };
}

const REMOTES: AndroidRemoteList = {
  adbVersion: '36.0.0',
  remotes: [
    { machine: 'win-pc', self: false, online: true, error: null, info: { machine: 'win-pc', devices: [{ serial: 'emulator-5554', avd: 'Pixel8_API37', api: 37 }, { serial: 'emulator-5556', avd: 'Pixel6', api: 36 }], forwardPort: 27183, adbVersion: '35.0.2' } },
    { machine: 'home-mac', self: false, online: true, error: null, info: { machine: 'home-mac', disabled: true } },
    { machine: 'old-server', self: false, online: true, error: '对方的 Cosyee 没有这个功能，先更新', info: null },
  ],
};

function makeClient(scene: Scene): AndroidPanelClient {
  const state = makeState(scene);
  let mirrors: AndroidMirror[] = [];
  let logN = 0;
  const comp: ComponentStatus = {
    id: 'android',
    name: '安卓模拟器',
    installed: scene === 'ready',
    custom: false,
    version: scene === 'ready' ? '36.1.9' : null,
    latest: '36.1.9',
    updateAvailable: false,
    checkedAt: Date.now(),
    checkError: null,
    autoUpdate: true,
    busy: 1,
    pending: false,
    updatedBy: 'server',
    installable: true,
    job: scene === 'install' ? { kind: 'install', state: 'running', error: null } : null,
    parts: [],
  };
  const LOG = ['下载 platform-tools 36.0.0（7.2 MB）', '校验 SHA1 通过', '下载 emulator 36.1.9（312 MB）… 41%', '下载 emulator 36.1.9（312 MB）… 87%'];
  return {
    androidState: async () => state,
    androidLocalState: async () => state,
    androidShareGrant: ok,
    androidInstallLocalScrcpy: async () => comp,
    androidLocalLog: async () => ({ lines: [], next: 0 }),
    androidCreate: ok,
    androidStart: ok,
    androidStop: ok,
    androidClone: ok,
    androidRename: ok,
    tailnetDevices: async () => ({ devices: [{ name: 'mac-mini', self: true }], managed: false }) as unknown as TailnetDeviceList,
    androidBackup: ok,
    androidRestore: ok,
    androidSetPhone: ok,
    androidSetCarrier: ok,
    androidSetProxy: ok,
    androidDelete: ok,
    androidSms: ok,
    androidOpen: ok,
    androidScreenshotUrl: () => 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="270" height="600"><rect width="270" height="600" fill="#1b1b1f"/><text x="135" y="300" fill="#888" font-size="16" text-anchor="middle">截图</text></svg>'),
    androidInstallApk: async (_s, _f, _n, onProgress) => {
      for (let i = 1; i <= 10; i++) {
        await sleep(150);
        onProgress?.(i / 10);
      }
      return { ok: true as const };
    },
    androidSetShare: async (enabled) => {
      state.share = { ...state.share, enabled };
      return { ok: true as const };
    },
    androidRemotes: async () => REMOTES,
    androidMirrors: async () => mirrors,
    androidMirror: async (machine, serial) => {
      const m: AndroidMirror = { id: `${machine}-${serial}`, machine, serial, avd: null, startedAt: Date.now() };
      mirrors = [...mirrors, m];
      return m;
    },
    androidStopMirror: async (id) => {
      mirrors = mirrors.filter((m) => m.id !== id);
      return { ok: true as const };
    },
    components: async () => ({ list: [comp] }),
    updateComponent: async () => comp,
    installComponentPart: async () => comp,
    componentLog: async (_id, from = 0) => {
      const start = from;
      logN = Math.min(LOG.length, logN + 1);
      return { lines: LOG.slice(start, logN), next: logN };
    },
  } as AndroidPanelClient;
}

export default function AndroidPanelDevPage() {
  const params = new URLSearchParams(location.search);
  const [scene, setScene] = useState<Scene>(() => (SCENES.some((s) => s.id === params.get('scene')) ? (params.get('scene') as Scene) : 'ready'));
  const [theme, setTheme] = useState<'dark' | 'light'>(() => (params.get('theme') === 'light' ? 'light' : 'dark'));
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  const client = useMemo(() => makeClient(scene), [scene]);

  return (
    <div style={{ padding: 16, display: 'flex', gap: 8, fontSize: 12 }}>
      {SCENES.map((s) => (
        <button key={s.id} type="button" aria-pressed={scene === s.id} onClick={() => setScene(s.id)}>{s.name}</button>
      ))}
      <button type="button" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? '浅色' : '深色'}</button>
      <AndroidPanel key={scene} open onClose={() => undefined} client={client} />
    </div>
  );
}
