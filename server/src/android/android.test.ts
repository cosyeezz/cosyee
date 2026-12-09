import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAndroidAdapter } from '../components/android.js';
import {
  AndroidInstaller,
  findStudio,
  parseScrcpyRelease,
  parseStudioReleases,
  scrcpyAssetKey,
  sha256From,
  suiteToInstall,
} from './install.js';
import { AndroidService, type PeerSource } from './service.js';
import { androidRoutes } from './routes.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { cloneAvd, configFor, copyExcluded, createAvd, getAvd, listAvds, parseIni, PRESETS, removeAvd, setIniKeys, assertAvdName } from './avd.js';
import { emulatorArgs, parseDevices, assertSms } from './device.js';
import { hostId, packageXml, parseManifest, pickSuite, minEmulatorFor, REPO_URL, SYSIMG_URL } from './repo.js';
import { compareVersions, revisionFromXml, sdkRoot, avdHome, packageDir, readPackageRevision, findOnPath } from './sdk.js';
import type { Runner } from './download.js';
import { defaultProxyUrl, normalizeProxy } from './service.js';
import {
  defaultRouteIface,
  hostTunFrom,
  isTunnelIface,
  parseGsettingsProxy,
  parseLinuxDefaultRouteIface,
  parseMacDefaultRouteIface,
  parseScutilProxy,
  parseWinDefaultRouteIp,
  parseWinProxyServer,
  parseWinRegProxy,
  proxyReachable,
  readSystemProxy,
} from './sysproxy.js';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { WebSocketServer, type WebSocket } from 'ws';
import { MirrorOwners, checkAdbFirstRequest, freeForwardPort, tunnelPortAllowed } from './share.js';
import {
  buildShadowSysdir,
  ICC_REL,
  msisdnRecord,
  normalizePhone,
  OPERATOR_REL,
  patchIccProfile,
  patchNumericOperator,
  readMccMnc,
  readPhone,
  swappedBcd,
} from './sim.js';

const tmpDirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-android-test-'));
  tmpDirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

// ---------- 清单与选包 ----------

const NS = 'xmlns:sdk="http://schemas.android.com/sdk/android/repo/repository2/03" xmlns:common="http://schemas.android.com/repository/android/common/02" xmlns:generic="http://schemas.android.com/repository/android/generic/02" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"';

const pkg = (p: string, rev: string, archives: string, extra = '', channel = 'channel-0') => {
  const [major, minor, micro] = rev.split('.');
  return `<remotePackage path="${p}"><type-details xsi:type="generic:genericDetailsType"/><revision><major>${major}</major>${minor ? `<minor>${minor}</minor>` : ''}${micro ? `<micro>${micro}</micro>` : ''}</revision><display-name>${p}</display-name>${extra}<channelRef ref="${channel}"/><archives>${archives}</archives></remotePackage>`;
};
const arc = (url: string, os?: string, arch?: string) =>
  `<archive><complete><size>100</size><checksum type="sha1">${'a'.repeat(40)}</checksum><url>${url}</url></complete>${os ? `<host-os>${os}</host-os>` : ''}${arch ? `<host-arch>${arch}</host-arch>` : ''}</archive>`;

const REPO = `<?xml version="1.0"?><!-- c --><sdk:sdk-repository ${NS}>
${pkg('platform-tools', '37.0.3', arc('pt-mac.zip', 'macosx') + arc('pt-win.zip', 'windows'))}
${pkg('platform-tools', '38.0.0', arc('pt-beta.zip', 'macosx'), '', 'channel-1')}
${pkg('emulator', '37.3.10', arc('emu-mac-arm.zip', 'macosx', 'aarch64') + arc('emu-mac-x64.zip', 'macosx', 'x64') + arc('emu-win.zip', 'windows', 'x64'))}
${pkg('emulator', '36.1.0', arc('emu-old.zip', 'macosx', 'aarch64'))}
${pkg('platforms;android-37.0', '2', arc('platform-37.zip'))}
${pkg('platforms;android-36', '1', arc('platform-36.zip'))}
</sdk:sdk-repository>`;

const sysPkg = (p: string, rev: string, codename = '', channel = 'channel-0') => {
  const [, api, tag, abi] = p.split(';');
  return `<remotePackage path="${p}"><type-details xsi:type="sys-img:sysImgDetailsType"><api-level>${api!.slice(8)}</api-level>${codename ? `<codename>${codename}</codename>` : ''}<tag><id>${tag}</id><display>x</display></tag><abi>${abi}</abi></type-details><revision><major>${rev}</major></revision><display-name>${p}</display-name><dependencies><dependency path="emulator"><min-revision><major>37</major><minor>2</minor><micro>11</micro></min-revision></dependency></dependencies><channelRef ref="${channel}"/><archives>${arc(`${abi}-${api}_r${rev}.zip`)}</archives></remotePackage>`;
};

const SYS = `<?xml version="1.0"?><sys-img:sdk-sys-img xmlns:sys-img="http://schemas.android.com/sdk/android/repo/sys-img2/03" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
${sysPkg('system-images;android-37.0;google_apis_playstore;arm64-v8a', '8')}
${sysPkg('system-images;android-37.0;google_apis_playstore;arm64-v8a', '7')}
${sysPkg('system-images;android-37.0;google_apis_playstore_ps16k;arm64-v8a', '9')}
${sysPkg('system-images;android-38;google_apis_playstore;arm64-v8a', '1', 'Baklava')}
${sysPkg('system-images;android-39;google_apis_playstore;arm64-v8a', '1', '', 'channel-2')}
${sysPkg('system-images;android-36;google_apis_playstore;arm64-v8a', '5')}
${sysPkg('system-images;android-37.0;google_apis_playstore;x86_64', '8')}
</sys-img:sdk-sys-img>`;

describe('清单解析与选包', () => {
  it('读出命名空间、版本、压缩包与依赖', () => {
    const m = parseManifest(REPO);
    expect(m.namespaces.sdk).toContain('repository2/03');
    const emu = m.packages.find((p) => p.path === 'emulator' && p.revision === '37.3.10')!;
    expect(emu.archives).toHaveLength(3);
    expect(emu.archives[0]).toMatchObject({ hostOs: 'macosx', hostArch: 'aarch64', sha1: 'a'.repeat(40) });
    const img = parseManifest(SYS).packages[0]!;
    expect(img.tag).toBe('google_apis_playstore');
    expect(minEmulatorFor(img)).toBe('37.2.11');
  });

  it('Mac arm64：最新正式 API 的 playstore 镜像，跳过 16K 页、预览代号和非稳定通道', () => {
    const s = pickSuite(REPO, SYS, hostId('darwin', 'arm64'), 'arm64-v8a');
    expect(s.apiDir).toBe('android-37.0');
    expect(s.sysImage.pkg.revision).toBe('8');
    expect(s.sysImage.url).toBe('https://mirrors.cloud.tencent.com/AndroidSDK/sys-img/google_apis_playstore/arm64-v8a-android-37.0_r8.zip');
    expect(s.platformTools.pkg.revision).toBe('37.0.3');
    expect(s.platformTools.url).toBe('https://mirrors.cloud.tencent.com/AndroidSDK/pt-mac.zip');
    expect(s.emulator.pkg.revision).toBe('37.3.10');
    expect(s.emulator.archive.url).toBe('emu-mac-arm.zip');
    expect(s.platform.pkg.path).toBe('platforms;android-37.0');
  });

  it('Windows x64 选 windows 包和 x86_64 镜像', () => {
    const s = pickSuite(REPO, SYS, hostId('win32', 'x64'), 'x86_64');
    expect(s.platformTools.archive.url).toBe('pt-win.zip');
    expect(s.emulator.archive.url).toBe('emu-win.zip');
    expect(s.sysImage.pkg.abi).toBe('x86_64');
  });

  it('没有对应镜像时报中文错误', () => {
    expect(() => pickSuite(REPO, SYS, hostId('darwin', 'arm64'), 'riscv64')).toThrow(/没有 riscv64/);
  });

  it('package.xml 在根元素声明全部前缀，版本号能读回', () => {
    const m = parseManifest(SYS);
    const xml = packageXml(m.packages[0]!, m.namespaces);
    const root = /<common:repository[^>]*>/.exec(xml)![0];
    for (const p of ['common', 'generic', 'sdk', 'sys-img', 'xsi']) expect(root).toContain(`xmlns:${p}=`);
    expect(xml).toContain('xsi:type="sys-img:sysImgDetailsType"');
    expect(xml).toContain('path="system-images;android-37.0;google_apis_playstore;arm64-v8a"');
    expect(revisionFromXml(xml)).toBe('8');
    const emu = parseManifest(REPO).packages.find((p) => p.path === 'emulator')!;
    expect(revisionFromXml(packageXml(emu, {}))).toBe('37.3.10');
  });

  it('版本比较按数字逐段', () => {
    expect(compareVersions('37.4.2', '37.3.10')).toBeGreaterThan(0);
    expect(compareVersions('37.0', '37')).toBe(0);
    expect(compareVersions('9', '10')).toBeLessThan(0);
  });
});

describe('SDK 定位', () => {
  it('环境变量优先，否则平台默认', () => {
    expect(sdkRoot({ platform: 'darwin', env: { ANDROID_SDK_ROOT: '/x' }, home: '/h' })).toBe('/x');
    expect(sdkRoot({ platform: 'darwin', env: {}, home: '/h' })).toBe(path.join('/h', 'Library', 'Android', 'sdk'));
    expect(sdkRoot({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\U\\AppData\\Local' }, home: 'C:\\U' })).toBe('C:\\U\\AppData\\Local\\Android\\Sdk');
    expect(avdHome({ platform: 'darwin', env: { ANDROID_USER_HOME: '/u' }, home: '/h' })).toBe(path.join('/u', 'avd'));
  });
});

// ---------- AVD ----------

describe('AVD 文件', () => {
  const SYSDIR = 'system-images/android-37.0/google_apis_playstore/arm64-v8a/';

  it('ini 改写保留其它行，null 删键', () => {
    const out = setIniKeys('a=1\n# c\nb=2\n', { b: '3', c: '4', a: null });
    expect(out).toBe('# c\nb=3\nc=4\n');
    expect(parseIni(out).get('c')).toBe('4');
  });

  it('设备名校验', () => {
    expect(() => assertAvdName('../x')).toThrow();
    expect(() => assertAvdName('a b')).toThrow();
    expect(assertAvdName('Pixel8_API37')).toBe('Pixel8_API37');
  });

  it('config.ini 按预设和镜像生成', () => {
    const cfg = parseIni(configFor({ name: 'T1', preset: PRESETS[0]!, sysdir: SYSDIR }));
    expect(cfg.get('PlayStore.enabled')).toBe('yes');
    expect(cfg.get('abi.type')).toBe('arm64-v8a');
    expect(cfg.get('hw.cpu.arch')).toBe('arm64');
    expect(cfg.get('target')).toBe('android-37.0');
    expect(cfg.get('hw.lcd.width')).toBe('2076');
  });

  it('关机改名迁移数据、备份及设置，拒绝锁定和冲突并回滚', async () => {
    const home = tmp();
    const backupDir = path.join(home, 'backups');
    const svc = new AndroidService({ home, backupDir, bindHost: '127.0.0.1',
      sdkEnv: { platform: 'linux', env: { ANDROID_AVD_HOME: home, ANDROID_HOME: home, PATH: '' }, home } });
    createAvd(home, { name: 'A', preset: PRESETS[0]!, sysdir: SYSDIR });
    fs.mkdirSync(backupDir);
    const suffix = '-20261208-120000.tar.gz';
    const archive = (name: string) => path.join(backupDir, name + suffix);
    fs.writeFileSync(archive('A'), 'original');
    fs.writeFileSync(archive('B'), 'collision');
    svc.setPhone('A', '+12345678');
    await expect(svc.rename('A', 'B')).rejects.toThrow(/同名/);
    expect(getAvd(home, 'A')).toBeTruthy();
    fs.unlinkSync(archive('B'));
    fs.writeFileSync(archive('A') + '.cosyee.json', '{}');
    await svc.rename('A', 'B');
    expect(fs.existsSync(archive('B') + '.cosyee.json')).toBe(true);
    expect(getAvd(home, 'A')).toBeNull();
    expect(getAvd(home, 'B')!.config.get('avd.ini.displayname')).toBe('B');
    expect(parseIni(fs.readFileSync(path.join(home, 'B.ini'), 'utf8')).get('path.rel')).toBe('avd/B.avd');
    expect(JSON.parse(fs.readFileSync(path.join(home, 'android.json'), 'utf8')).avds).toHaveProperty('B.phone');
    expect(fs.readFileSync(archive('B'), 'utf8')).toBe('original');
    // 模拟器退出后留下的锁文件不挡改名
    fs.writeFileSync(path.join(home, 'B.avd', 'multiinstance.lock'), '');
    fs.mkdirSync(path.join(home, 'B.avd', 'hardware-qemu.ini.lock'));
    fs.writeFileSync(path.join(home, 'B.avd', 'hardware-qemu.ini.lock', 'pid'), '2147483646');
    await svc.rename('B', 'C');
    expect(getAvd(home, 'C')).toBeTruthy();
    // 目录锁里的 pid 还活着就当作没关机
    fs.writeFileSync(path.join(home, 'C.avd', 'hardware-qemu.ini.lock', 'pid'), String(process.pid));
    await expect(svc.rename('C', 'D')).rejects.toThrow(/关机/);
    svc.dispose();
  });

  it('同一 serial 的新控制连接撤销旧通道，旧连接不能重入', () => {
    const owners = new MirrorOwners();
    const socket = () => Object.assign(new EventEmitter(), { terminate: vi.fn() }) as unknown as WebSocket;
    const first = socket(), next = socket(), video = socket(), other = socket();
    owners.claim('a', 'one', first);
    owners.claim('b', 'one', other);
    expect(owners.join('a', 'one', video)).toBe(true);
    owners.claim('a', 'two', next);
    expect(first.terminate).toHaveBeenCalledOnce();
    expect(video.terminate).toHaveBeenCalledOnce();
    expect(other.terminate).not.toHaveBeenCalled();
    first.emit('close');
    expect(owners.join('a', 'one', socket())).toBe(false);
    expect(owners.join('a', 'two', socket())).toBe(true);
    next.emit('close');
    expect(owners.join('a', 'two', socket())).toBe(false);
  });

  it('新建、克隆（不带快照和锁）、删除', async () => {
    const home = tmp();
    createAvd(home, { name: 'A', preset: PRESETS[0]!, sysdir: SYSDIR });
    expect(() => createAvd(home, { name: 'A', preset: PRESETS[0]!, sysdir: SYSDIR })).toThrow(/已有/);
    const dir = getAvd(home, 'A')!.dir;
    fs.writeFileSync(path.join(dir, 'userdata-qemu.img'), 'data');
    fs.writeFileSync(path.join(dir, 'multiinstance.lock'), '');
    fs.mkdirSync(path.join(dir, 'snapshots', 'default_boot'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'snapshots', 'default_boot', 'ram.bin'), 'x');
    fs.writeFileSync(path.join(dir, 'hardware-qemu.ini'), `path=${dir}`);

    await cloneAvd(home, 'A', 'B');
    const b = getAvd(home, 'B')!;
    expect(b.config.get('avd.name')).toBe('B');
    expect(b.config.get('avd.id')).toBe('B');
    expect(fs.readFileSync(path.join(b.dir, 'userdata-qemu.img'), 'utf8')).toBe('data');
    expect(fs.existsSync(path.join(b.dir, 'multiinstance.lock'))).toBe(false);
    expect(fs.existsSync(path.join(b.dir, 'snapshots'))).toBe(false);
    expect(fs.existsSync(path.join(b.dir, 'hardware-qemu.ini'))).toBe(false);
    expect(parseIni(fs.readFileSync(path.join(home, 'B.ini'), 'utf8')).get('path')).toBe(b.dir);
    expect(fs.readdirSync(home).some((f) => f.startsWith('.cz-clone'))).toBe(false);
    await expect(cloneAvd(home, 'A', 'B')).rejects.toThrow(/已有/);

    removeAvd(home, 'A');
    expect(listAvds(home).map((a) => a.name)).toEqual(['B']);
  });

  it('排除规则', () => {
    expect(copyExcluded('snapshots/default_boot/ram.bin')).toBe(true);
    expect(copyExcluded('hardware-qemu.ini.lock')).toBe(true);
    expect(copyExcluded('userdata-qemu.img')).toBe(false);
    expect(copyExcluded('data/misc/x.lock')).toBe(true);
  });
});

// ---------- SIM ----------

const ICC = `<?xml version="1.0"?>
<MODEM>
  <CIMI>310260000000000</CIMI>
  <EF name="EF_MSISDN" id="6F40" structure="linear fixed">
    <SIMIO cmd="C0" p1="0" p2="0" p3="F" data="">144,0,621982054221001C0283026F408A01058B036F0605800200388800</SIMIO>
    <SIMIO cmd="B2" p1="1" p2="4" p3="1C" data="">144,0,000000000000000000000000000007915155214365F7FFFFFFFFFFFF</SIMIO>
  </EF>
  <EF name="EF_AD" id="6FAD" structure="transparent">
    <SIMIO cmd="C0" p1="0" p2="0" p3="F" data="">144,0,62178202412183026FAD8A01058B036F060180020004880118</SIMIO>
    <SIMIO cmd="B0" p1="0" p2="0" p3="4" data="">144,0,00000003</SIMIO>
  </EF>
</MODEM>`;

const OPS = `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <string-array name="numeric_to_operator">
        <item numeric="310260">T-Mobile=TMOBILE</item>
    </string-array>
</resources>`;

describe('SIM 号码与运营商', () => {
  it('号码规范化', () => {
    expect(normalizePhone('+52 (834) 131-3765')).toBe('528341313765');
    expect(normalizePhone('12')).toBeNull();
    expect(normalizePhone('abc')).toBeNull();
    expect(normalizePhone('1'.repeat(16))).toBeNull();
  });

  it('BCD 两两倒序，奇数位补 F', () => {
    expect(swappedBcd('15551234567')).toBe('5155214365F7');
    expect(msisdnRecord('15551234567')).toBe('000000000000000000000000000007915155214365F7FFFFFFFFFFFF');
    expect(msisdnRecord('15551234567')).toHaveLength(56);
  });

  it('读默认值，改号码和运营商后能读回', () => {
    expect(readPhone(ICC)).toBe('15551234567');
    expect(readMccMnc(ICC)).toBe('310260');
    const out = patchIccProfile(ICC, { phone: '528341313765', mccmnc: '33402' });
    expect(readPhone(out)).toBe('528341313765');
    expect(out).toContain('<CIMI>334020000000000</CIMI>');
    expect(out).toContain('144,0,00000002</SIMIO>');
    expect(readMccMnc(out)).toBe('33402');
    const six = patchIccProfile(ICC, { mccmnc: '334020' });
    expect(readMccMnc(six)).toBe('334020');
    expect(readPhone(six)).toBe('15551234567');
  });

  it('运营商表只留一家', () => {
    const out = patchNumericOperator(OPS, { mccmnc: '334020', name: 'Telcel' });
    expect(out).toContain('<item numeric="334020">Telcel=TELCEL</item>');
    expect(out).not.toContain('310260');
    expect(() => patchNumericOperator('<x/>', { mccmnc: '1', name: 'a' })).toThrow();
  });

  it('影子镜像目录：data 是改过的副本，其余链回原镜像，原镜像不变', () => {
    const root = tmp();
    const base = path.join(root, 'base');
    fs.mkdirSync(path.join(base, path.dirname(OPERATOR_REL)), { recursive: true });
    fs.writeFileSync(path.join(base, ICC_REL), ICC);
    fs.writeFileSync(path.join(base, OPERATOR_REL), OPS);
    fs.writeFileSync(path.join(base, 'system.img'), 'sys');
    fs.mkdirSync(path.join(base, 'kernel-dir'));
    const shadow = path.join(root, 'shadow', 'Dev1');
    fs.mkdirSync(path.dirname(shadow), { recursive: true });

    buildShadowSysdir(base, shadow, { phone: '528341313765', mccmnc: '334020' }, process.platform);
    expect(readPhone(fs.readFileSync(path.join(shadow, ICC_REL), 'utf8'))).toBe('528341313765');
    expect(fs.readFileSync(path.join(shadow, OPERATOR_REL), 'utf8')).toContain('Telcel');
    expect(fs.readFileSync(path.join(shadow, 'system.img'), 'utf8')).toBe('sys');
    if (process.platform !== 'win32') expect(fs.lstatSync(path.join(shadow, 'system.img')).isSymbolicLink()).toBe(true);
    expect(readPhone(fs.readFileSync(path.join(base, ICC_REL), 'utf8'))).toBe('15551234567');
    // 再建一次覆盖旧的
    buildShadowSysdir(base, shadow, { phone: '15550001111', mccmnc: null }, process.platform);
    expect(readPhone(fs.readFileSync(path.join(shadow, ICC_REL), 'utf8'))).toBe('15550001111');
    expect(fs.existsSync(`${shadow}.new`)).toBe(false);
  });
});

// ---------- adb / 启动参数 ----------

describe('设备', () => {
  it('解析 adb devices', () => {
    expect(parseDevices('List of devices attached\nemulator-5554\tdevice\nemulator-5556\toffline\nR58M\tdevice\n')).toEqual([
      { serial: 'emulator-5554', state: 'device' },
      { serial: 'emulator-5556', state: 'offline' },
    ]);
  });

  it('启动参数', () => {
    expect(emulatorArgs({ name: 'A' })).toEqual(['-avd', 'A']);
    expect(emulatorArgs({ name: 'A', headless: true })).toEqual(['-avd', 'A', '-no-window']);
    expect(emulatorArgs({ name: 'A', wipe: true, headless: true, sysdir: '/s', proxy: 'http://127.0.0.1:7890' })).toEqual([
      '-avd', 'A', '-sysdir', '/s', '-no-window', '-no-snapshot-load', '-wipe-data', '-http-proxy', 'http://127.0.0.1:7890',
    ]);
  });

  it('短信校验', () => {
    expect(() => assertSms('10086', '验证码 123456')).not.toThrow();
    expect(() => assertSms('a;b', 'x')).toThrow();
    expect(() => assertSms('1', '  ')).toThrow();
  });
});

describe('代理地址', () => {
  it('只接受 http://[认证@]主机:端口', () => {
    expect(normalizeProxy('http://127.0.0.1:7890')).toBe('http://127.0.0.1:7890');
    expect(normalizeProxy(' http://u:p@proxy.local:8080/ ')).toBe('http://u:p@proxy.local:8080');
    expect(() => normalizeProxy('socks5://127.0.0.1:1080')).toThrow();
    expect(() => normalizeProxy('http://127.0.0.1')).toThrow();
    expect(() => normalizeProxy('http://a b:1')).toThrow();
  });

  it('默认代理先取环境变量，再取系统代理，都没有为 null', () => {
    expect(defaultProxyUrl({ HTTPS_PROXY: 'http://10.0.0.2:3128' }, 'http://127.0.0.1:10808')).toBe('http://10.0.0.2:3128');
    expect(defaultProxyUrl({}, 'http://127.0.0.1:10808')).toBe('http://127.0.0.1:10808');
    expect(defaultProxyUrl({ HTTPS_PROXY: 'socks5://127.0.0.1:1080' }, null)).toBeNull();
    expect(defaultProxyUrl({})).toBeNull();
  });

  it('解析 Windows 注册表系统代理', () => {
    const reg = (enable: string, server: string) =>
      `\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\r\n    ProxyEnable    REG_DWORD    ${enable}\r\n    ProxyServer    REG_SZ    ${server}\r\n    ProxyOverride    REG_SZ    <local>\r\n`;
    expect(parseWinRegProxy(reg('0x1', '127.0.0.1:10808'))).toBe('http://127.0.0.1:10808');
    expect(parseWinRegProxy(reg('0x0', '127.0.0.1:10808'))).toBeNull();
    expect(parseWinRegProxy('    ProxyEnable    REG_DWORD    0x1\r\n')).toBeNull();
    expect(parseWinProxyServer('http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892')).toBe('http://127.0.0.1:7890');
    expect(parseWinProxyServer('https=proxy.local:8443;socks=127.0.0.1:1080')).toBe('http://proxy.local:8443');
    expect(parseWinProxyServer('socks=127.0.0.1:1080')).toBeNull();
    expect(parseWinProxyServer('http://127.0.0.1:8080/')).toBe('http://127.0.0.1:8080');
    expect(parseWinProxyServer('127.0.0.1')).toBeNull();
  });

  it('解析 macOS scutil 与 GNOME gsettings 系统代理', () => {
    const mac = '<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 1\n  HTTPSPort : 7890\n  HTTPSProxy : 127.0.0.1\n  SOCKSEnable : 1\n}\n';
    expect(parseScutilProxy(mac)).toBe('http://127.0.0.1:7890');
    expect(parseScutilProxy('<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 8080\n  HTTPProxy : 10.0.0.1\n}\n')).toBe('http://10.0.0.1:8080');
    expect(parseScutilProxy('<dictionary> {\n  ProxyAutoConfigEnable : 1\n}\n')).toBeNull();
    expect(parseGsettingsProxy("'manual'\n", "'127.0.0.1'\n", '7890\n')).toBe('http://127.0.0.1:7890');
    expect(parseGsettingsProxy("'none'\n", "'127.0.0.1'\n", '7890\n')).toBeNull();
    expect(parseGsettingsProxy("'manual'\n", "''\n", '0\n')).toBeNull();
  });

  it('readSystemProxy 读失败返回 null', async () => {
    const fail = (async () => ({ code: 1, stdout: '', stderr: 'x', timedOut: false })) as unknown as Runner;
    expect(await readSystemProxy('win32', fail)).toBeNull();
    const ok = (async () => ({ code: 0, stdout: '    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    127.0.0.1:10808\n', stderr: '', timedOut: false })) as unknown as Runner;
    expect(await readSystemProxy('win32', ok)).toBe('http://127.0.0.1:10808');
  });

  it('识别本机全局代理（默认路由走代理软件的 TUN）', async () => {
    const win = [
      'Active Routes:',
      'Network Destination        Netmask          Gateway       Interface  Metric',
      '          0.0.0.0          0.0.0.0      192.168.3.1      192.168.3.3     25',
      '          0.0.0.0          0.0.0.0       172.18.0.2       172.18.0.1      0',
      '===========================================================================',
    ].join('\r\n');
    expect(parseWinDefaultRouteIp(win)).toBe('172.18.0.1');
    expect(parseWinDefaultRouteIp('Active Routes:\r\n  None\r\n')).toBeNull();
    expect(parseMacDefaultRouteIface('   route to: default\ndestination: default\n  interface: utun4\n')).toBe('utun4');
    expect(parseLinuxDefaultRouteIface('default via 192.168.1.1 dev eth0 proto dhcp metric 100\ndefault dev tun0 scope link\n')).toBe('tun0');

    const nic = (address: string, mac: string): os.NetworkInterfaceInfo =>
      ({ address, mac, internal: false, family: 'IPv4', netmask: '255.255.255.0', cidr: null }) as os.NetworkInterfaceInfo;
    const ifaces = {
      singbox_tun: [nic('172.18.0.1', '00:00:00:00:00:00')],
      以太网: [nic('192.168.3.3', '04:42:1a:a8:be:bb')],
      Mihomo: [nic('198.18.0.1', '00:00:00:00:00:00')],
    };
    expect(isTunnelIface('singbox_tun', ifaces)).toBe(true);
    expect(isTunnelIface('Mihomo', ifaces)).toBe(true);
    expect(isTunnelIface('utun4', {})).toBe(true);
    expect(isTunnelIface('以太网', ifaces)).toBe(false);
    expect(hostTunFrom('singbox_tun', ['sing-box'], ifaces)).toEqual({ iface: 'singbox_tun', procs: ['sing-box'] });
    expect(hostTunFrom('singbox_tun', [], ifaces)).toBeNull(); // 没有代理软件（如普通 VPN）不算
    expect(hostTunFrom('以太网', ['sing-box'], ifaces)).toBeNull(); // 只开系统代理、没开 TUN
    expect(hostTunFrom(null, ['sing-box'], ifaces)).toBeNull();

    const run = (async () => ({ code: 0, stdout: win, stderr: '', timedOut: false })) as unknown as Runner;
    expect(await defaultRouteIface('win32', run, ifaces)).toBe('singbox_tun');
  });

  it('proxyReachable 试连端口', async () => {
    const server = net.createServer((s) => s.destroy());
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as net.AddressInfo).port;
    expect(await proxyReachable(`http://127.0.0.1:${port}`)).toBe(true);
    await new Promise<void>((r) => server.close(() => r()));
    expect(await proxyReachable(`http://127.0.0.1:${port}`, 1000)).toBe(false);
    expect(await proxyReachable('not a url')).toBe(false);
  });
});

// ---------- 投屏转发 ----------

const adbReq = (s: string) => Buffer.from(`${s.length.toString(16).padStart(4, '0')}${s}`, 'latin1');

describe('投屏转发', () => {
  it('端口白名单', () => {
    expect(tunnelPortAllowed(5037)).toBe(true);
    expect(tunnelPortAllowed(27183)).toBe(true);
    expect(tunnelPortAllowed(27199)).toBe(true);
    expect(tunnelPortAllowed(27200)).toBe(false);
    expect(tunnelPortAllowed(22)).toBe(false);
    expect(tunnelPortAllowed(5037.5)).toBe(false);
  });

  it('adb 第一条请求：拒绝 kill，放行其它', () => {
    expect(checkAdbFirstRequest(adbReq('host:version'))).toBe('ok');
    expect(checkAdbFirstRequest(adbReq('host:transport:emulator-5554'))).toBe('ok');
    expect(checkAdbFirstRequest(adbReq('host:kill'))).toBe('deny');
    expect(checkAdbFirstRequest(adbReq('host:kill-server'))).toBe('deny');
    expect(checkAdbFirstRequest(adbReq('host-serial:emulator-5554:kill'))).toBe('deny');
    expect(checkAdbFirstRequest(Buffer.from('00'))).toBe('need');
    expect(checkAdbFirstRequest(adbReq('host:version').subarray(0, 8))).toBe('need');
    expect(checkAdbFirstRequest(Buffer.from('GET / HTTP/1.1'))).toBe('deny');
  });

  it('转发端口跳过占用的', async () => {
    const busy = new Set([27183, 27184]);
    expect(await freeForwardPort([27185], async (p) => !busy.has(p))).toBe(27186);
    expect(await freeForwardPort([], async () => false)).toBeNull();
  });
});

// ---------- 组件安装 ----------

const SCRCPY_JSON = {
  tag_name: 'v5.0.1',
  assets: [
    { name: 'scrcpy-linux-x86_64-v5.0.1.tar.gz', browser_download_url: 'https://github.com/x/l.tar.gz', size: 1, digest: `sha256:${'1'.repeat(64)}` },
    { name: 'scrcpy-macos-aarch64-v5.0.1.tar.gz', browser_download_url: 'https://github.com/x/m.tar.gz', size: 2, digest: `sha256:${'A'.repeat(64)}` },
    { name: 'scrcpy-win64-v5.0.1.zip', browser_download_url: 'https://github.com/x/w.zip', size: 3 },
    { name: 'scrcpy-server-v5.0.1', browser_download_url: 'https://github.com/x/s', size: 4 },
  ],
};

const studioItem = (channel: string, version: string, build: string) => `<item><name>Android Studio ${version}</name><build>AI-${build}</build><version>${version}</version><channel>${channel}</channel>
<download><link>https://edgedl.me.gvt1.com/android/studio/install/${version}/android-studio-${version}-mac_arm.dmg</link><size>1</size><checksum>${'b'.repeat(64)}</checksum></download>
<download><link>https://edgedl.me.gvt1.com/android/studio/ide-zips/${version}/android-studio-${version}-windows.zip</link><size>1</size><checksum>${'c'.repeat(64)}</checksum></download></item>`;
const STUDIO_XML = `<content version="1">${studioItem('Canary', '2027.1.1.1', '271.1')}${studioItem('Release', '2026.2.3.6', '262.10968.63.2623.17128235')}${studioItem('Release', '2026.1.1.1', '261.1')}</content>`;

const writePkg = (root: string, pkgPath: string, rev: string, files: string[] = []) => {
  const dir = path.join(root, ...pkgPath.split(';'));
  fs.mkdirSync(dir, { recursive: true });
  const [major, minor, micro] = rev.split('.');
  fs.writeFileSync(path.join(dir, 'package.xml'), `<x><localPackage path="${pkgPath}"><revision><major>${major}</major>${minor ? `<minor>${minor}</minor>` : ''}${micro ? `<micro>${micro}</micro>` : ''}</revision></localPackage></x>`);
  for (const f of files) fs.writeFileSync(path.join(dir, f), 'x');
};

const SYS_IMG = 'system-images;android-37.0;google_apis_playstore;arm64-v8a';

describe('组件安装：清单解析', () => {
  it('scrcpy 按平台选包，没有 digest 时为 null', () => {
    expect(scrcpyAssetKey('darwin', 'x64')).toBe('macos-x86_64');
    expect(scrcpyAssetKey('win32', 'arm64')).toBe('winarm64');
    expect(scrcpyAssetKey('linux', 'arm64')).toBeNull();
    const mac = parseScrcpyRelease(SCRCPY_JSON, 'darwin', 'arm64');
    expect(mac).toMatchObject({ version: '5.0.1', asset: { url: 'https://github.com/x/m.tar.gz', size: 2, sha256: 'a'.repeat(64) } });
    expect(parseScrcpyRelease(SCRCPY_JSON, 'win32', 'x64').asset.sha256).toBeNull();
    expect(() => parseScrcpyRelease(SCRCPY_JSON, 'darwin', 'x64')).toThrow(/macos-x86_64/);
    expect(() => parseScrcpyRelease({ tag_name: 'nightly' }, 'darwin', 'arm64')).toThrow(/版本号/);
    expect(sha256From(`${'d'.repeat(64)}  scrcpy-win64-v5.0.1.zip\n`, 'scrcpy-win64-v5.0.1.zip')).toBe('d'.repeat(64));
  });

  it('Android Studio 取第一个正式版，build 去掉 AI- 前缀', () => {
    const mac = parseStudioReleases(STUDIO_XML, 'darwin', 'arm64');
    expect(mac).toMatchObject({ version: '2026.2.3.6', build: '262.10968.63.2623.17128235', sha256: 'b'.repeat(64) });
    expect(mac.url).toMatch(/-mac_arm\.dmg$/);
    expect(parseStudioReleases(STUDIO_XML, 'win32', 'x64').url).toMatch(/-windows\.zip$/);
    expect(() => parseStudioReleases(STUDIO_XML, 'darwin', 'x64')).toThrow(/正式版/);
    expect(() => parseStudioReleases(STUDIO_XML, 'linux', 'x64')).toThrow(/平台/);
  });

  it('Studio 位置：~/Applications 归 Cosyee 管，/Applications 只显示', () => {
    const e = { platform: 'darwin' as const, env: {}, home: '/h' };
    expect(findStudio(e, (p) => p === '/Applications/Android Studio.app')).toEqual({ dir: '/Applications/Android Studio.app', managed: false });
    expect(findStudio(e, () => true)?.managed).toBe(true);
    expect(findStudio(e, () => false)).toBeNull();
    const w = { platform: 'win32' as const, env: { LOCALAPPDATA: 'C:\\U\\L' }, home: 'C:\\U' };
    expect(findStudio(w, (p) => p.startsWith('C:\\U\\L'))?.dir).toBe('C:\\U\\L\\Programs\\android-studio');
  });
});

describe('组件安装：套件', () => {
  const setup = () => {
    const root = tmp();
    const home = tmp();
    // platform-tools 一样新、emulator 比镜像新（不降级）、platform 一样、系统镜像 r7 比 r8 旧
    writePkg(root, 'platform-tools', '37.0.3', ['adb']);
    writePkg(root, 'emulator', '37.4.2', ['emulator']);
    writePkg(root, 'platforms;android-37.0', '2');
    writePkg(root, SYS_IMG, '7', ['system.img', 'old.img']);
    const payload = Buffer.from('new system image');
    const sha1 = crypto.createHash('sha1').update(payload).digest('hex');
    const sys = SYS.replace(`<size>100</size><checksum type="sha1">${'a'.repeat(40)}</checksum>`, `<size>${payload.length}</size><checksum type="sha1">${sha1}</checksum>`);
    const urls: string[] = [];
    const fetchFn = (async (u: string | URL) => {
      const url = String(u);
      urls.push(url);
      if (url === REPO_URL) return new Response(REPO);
      if (url === SYSIMG_URL) return new Response(sys);
      if (url.endsWith('arm64-v8a-android-37.0_r8.zip')) return new Response(payload);
      return new Response('nope', { status: 404 });
    }) as typeof fetch;
    const calls: string[][] = [];
    const runner = (async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      if (args[0] === '-xf') {
        const out = args[3]!;
        fs.mkdirSync(path.join(out, 'arm64-v8a'), { recursive: true });
        fs.writeFileSync(path.join(out, 'arm64-v8a', 'system.img'), 'new');
      }
      return { code: 0, stdout: '', stderr: '', timedOut: false };
    }) as unknown as Runner;
    let busy = 0;
    const inst = new AndroidInstaller({
      home,
      env: { platform: 'darwin', env: { PATH: '' }, home },
      arch: 'arm64',
      root: () => root,
      busy: async () => busy,
      runner,
      fetch: fetchFn,
    });
    return { root, inst, urls, calls, setBusy: (n: number) => (busy = n) };
  };

  it('只下比本地旧的包，不降级；写回 package.xml，清掉临时目录', async () => {
    const { root, inst, urls } = setup();
    expect(inst.status()).toMatchObject({ installed: true, version: '37.4.2', updateAvailable: false });
    await inst.check();
    // emulator 本地更新，platform-tools 一样：不算有更新
    expect(inst.status()).toMatchObject({ latest: '37.3.10', updateAvailable: false });
    const suite = pickSuite(REPO, SYS, hostId('darwin', 'arm64'), 'arm64-v8a');
    expect(suiteToInstall(suite, root).map((i) => i.pkg.path)).toEqual([SYS_IMG]);

    await inst.install();
    expect(urls.filter((u) => u.endsWith('.zip'))).toEqual(['https://mirrors.cloud.tencent.com/AndroidSDK/sys-img/google_apis_playstore/arm64-v8a-android-37.0_r8.zip']);
    const img = packageDir(root, SYS_IMG);
    expect(readPackageRevision(img)).toBe('8');
    expect(fs.readFileSync(path.join(img, 'system.img'), 'utf8')).toBe('new');
    expect(fs.existsSync(path.join(img, 'old.img'))).toBe(false);
    expect(readPackageRevision(packageDir(root, 'emulator'))).toBe('37.4.2');
    expect(fs.existsSync(path.join(root, '.cosyee-tmp'))).toBe(false);
    expect(inst.status().job).toBeNull();
    expect(inst.log(0).lines.join('\n')).toMatch(/模拟器.*已是 37\.4\.2，跳过/);

    // 再装一次：全部最新，不下载
    urls.length = 0;
    await inst.install();
    expect(urls.some((u) => u.endsWith('.zip'))).toBe(false);
    expect(inst.log(0).lines.join('\n')).toContain('全部已是最新');
  });

  it('有模拟器或投屏在运行时拒绝，失败原因进 job', async () => {
    const { inst, setBusy } = setup();
    setBusy(1);
    await expect(inst.install()).rejects.toThrow(/先关掉/);
    expect(inst.status().job).toMatchObject({ state: 'failed' });
    expect(inst.suiteBusy()).toBe(false);
  });

  it('部件：PATH 里的 scrcpy 只显示；未知部件 404', async () => {
    const home = tmp();
    const bin = tmp();
    fs.writeFileSync(path.join(bin, 'scrcpy'), '');
    fs.chmodSync(path.join(bin, 'scrcpy'), 0o755);
    const inst = new AndroidInstaller({ home, env: { platform: 'darwin', env: { PATH: bin }, home }, arch: 'arm64', root: () => tmp(), busy: async () => 0 });
    expect(findOnPath('scrcpy', { platform: 'darwin', env: { PATH: bin }, home })).toBe(path.join(bin, 'scrcpy'));
    const sc = inst.partStatus().find((p) => p.id === 'scrcpy')!;
    expect(sc).toMatchObject({ installed: true, system: true });
    expect(() => inst.installPart('scrcpy')).toThrow(/系统/);
    expect(() => inst.installPart('nope')).toThrow(/没有这个部件/);
    expect(inst.partStatus().map((p) => p.id)).toEqual(['scrcpy', 'studio']);
  });

  it('组件适配器：未安装、带部件、部件没有开关', async () => {
    const home = tmp();
    const svc = new AndroidService({ home, bindHost: '127.0.0.1', sdkEnv: { platform: 'linux', env: { ANDROID_HOME: path.join(home, 'sdk'), PATH: '' }, home } });
    const a = createAndroidAdapter(svc);
    expect(a).toMatchObject({ id: 'android', updatedBy: 'server', installable: true });
    const info = await a.info();
    expect(info).toMatchObject({ installed: false, custom: false, busy: 0, job: null });
    // linux 没有 Studio 安装包，只有 scrcpy 部件
    expect(info.parts?.map((p) => [p.id, p.installed])).toEqual([['scrcpy', false]]);
    await expect(a.parts!.setEnabled('scrcpy', true)).rejects.toThrow(/开关/);
    svc.dispose();
  });
});

describe('远程管理、临时投屏授权与开机信号', () => {
  const mkPeers = (selfName = 'mac-mini'): PeerSource => ({
    list: () => [],
    refresh: async () => [],
    selfName: () => selfName,
    selfPeer: () => ({ name: selfName, agent: selfName, url: 'http://127.0.0.1:7878', online: true }),
  });

  const peerService = () => {
    const peers = mkPeers();
    peers.list = () => [{ ...peers.selfPeer(), name: 'box-c', url: 'http://box-c.test:7878' }];
    const fetch = vi.fn<typeof globalThis.fetch>();
    const svc = new AndroidService({ home: tmp(), bindHost: 'tailscale', peers, fetch });
    return { svc, fetch };
  };

  it('按 hostname 查询全部 AVD，按短名先授权再启动', async () => {
    const { svc, fetch } = peerService();
    const avds = [
      { name: 'On', running: true, booted: true, serial: 'emulator-5554' },
      { name: 'Off', running: false, booted: false, serial: null },
    ];
    fetch.mockResolvedValueOnce(Response.json({ avds, busy: { Off: '启动中' } }));
    expect(await svc.remoteAvds('Box-C.test')).toEqual({ machine: 'Box-C.test', error: null,
      avds: [{ ...avds[0], busy: null }, { ...avds[1], busy: '启动中' }] });
    fetch.mockResolvedValue(Response.json({ ok: true }));
    await svc.remoteStart('box-c', 'Off');
    expect(fetch.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET', init?.body])).toEqual([
      ['http://box-c.test:7878/api/android/state', 'GET', undefined],
      ['http://box-c.test:7878/api/android/share/grant', 'POST', '{}'],
      ['http://box-c.test:7878/api/android/avd/Off/start', 'POST', '{}'],
    ]);
    svc.dispose();
  });

  it('离线、未知机器、旧版和目标 403 有明确错误，授权失败不会启动', async () => {
    const { svc, fetch } = peerService();
    fetch.mockRejectedValueOnce(new Error('fetch failed'));
    expect(await svc.remoteAvds('box-c')).toMatchObject({ avds: [], error: expect.stringContaining('无法连接') });
    expect(await svc.remoteAvds('missing')).toMatchObject({ avds: [], error: expect.stringContaining('找不到设备') });
    fetch.mockResolvedValueOnce(Response.json({ avds: [] }));
    expect(await svc.remoteAvds('box-c')).toMatchObject({ avds: [], error: expect.stringContaining('版本') });
    const denied = () => Response.json({ error: '缺少或错误的访问令牌' }, { status: 403 });
    fetch.mockResolvedValueOnce(denied()).mockResolvedValueOnce(denied());
    expect(await svc.remoteAvds('box-c')).toMatchObject({ avds: [], error: expect.stringContaining('访问令牌') });
    await expect(svc.remoteStart('box-c', 'Off')).rejects.toMatchObject({ status: 403, message: '缺少或错误的访问令牌' });
    expect(fetch).toHaveBeenCalledTimes(4);
    fetch.mockResolvedValueOnce(Response.json({ ok: true })).mockResolvedValueOnce(Response.json({ error: '模拟器忙' }, { status: 409 }));
    await expect(svc.remoteStart('box-c', 'Off')).rejects.toMatchObject({ status: 409, message: '模拟器忙' });
    svc.dispose();
  });

  it('指向本机直接读 state，共享关闭时也可查', async () => {
    const { svc, fetch } = peerService();
    const state = vi.spyOn(svc, 'state');
    expect(await svc.remoteAvds('MAC-MINI')).toMatchObject({ error: null });
    expect(state).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    svc.dispose();
  });

  it('临时投屏授权：内存生效 2 分钟、可续期、不改持久开关也不写盘', async () => {
    const home = tmp();
    let now = 1_000_000;
    const svc = new AndroidService({
      home,
      bindHost: 'tailscale',
      sdkEnv: { platform: 'linux', env: { ANDROID_HOME: path.join(home, 'sdk'), PATH: '' }, home },
      peers: mkPeers('server-b'),
      now: () => now,
    });
    expect(svc.shareEnabled()).toBe(false);
    expect(svc.shareAllowed()).toBe(false);
    expect(await svc.shareInfo()).toEqual({ machine: 'server-b', disabled: true });

    svc.grantShare();
    expect(svc.shareEnabled()).toBe(false);
    expect(svc.shareAllowed()).toBe(true);
    expect(fs.existsSync(path.join(home, 'android.json'))).toBe(false);
    const st = await svc.state();
    expect(st.machine).toBe('server-b');
    expect(st.share.enabled).toBe(false);
    const info = await svc.shareInfo();
    expect(info.disabled).toBeFalsy();
    expect((await svc.remotes()).remotes.some((r) => r.self && r.machine === 'server-b')).toBe(true);

    // 1 分 50 秒时续期，再过 1 分 50 秒仍有效
    now += 110_000;
    expect(svc.shareAllowed()).toBe(true);
    svc.renewShareGrant();
    now += 110_000;
    expect(svc.shareAllowed()).toBe(true);

    // 再过 15 秒超过续期后的 2 分钟，过期
    now += 15_000;
    expect(svc.shareAllowed()).toBe(false);
    expect(await svc.shareInfo()).toEqual({ machine: 'server-b', disabled: true });
    expect((await svc.remotes()).remotes.some((r) => r.self)).toBe(false);
    svc.dispose();
  });

  it('state() 返回 booted 字段，基于 sys.boot_completed', async () => {
    const home = tmp();
    const sdk = path.join(home, 'sdk');
    const avdDir = path.join(home, '.android', 'avd');
    fs.mkdirSync(path.join(sdk, 'platform-tools'), { recursive: true });
    fs.writeFileSync(path.join(sdk, 'platform-tools', 'adb'), '');
    createAvd(avdDir, { name: 'Dev1', preset: PRESETS[0]!, sysdir: 'system-images/android-37.0/google_apis_playstore/arm64-v8a/' });
    let bootVal = '';
    const runner = (async (_cmd: string, args: string[]) => {
      if (args[0] === 'devices') return { code: 0, stdout: 'List of devices attached\nemulator-5554\tdevice\n', stderr: '', timedOut: false };
      if (args.includes('avd') && args.includes('name')) return { code: 0, stdout: 'Dev1\nOK\n', stderr: '', timedOut: false };
      if (args.includes('sys.boot_completed')) return { code: 0, stdout: `${bootVal}\n`, stderr: '', timedOut: false };
      return { code: 0, stdout: '', stderr: '', timedOut: false };
    }) as unknown as Runner;
    const svc = new AndroidService({
      home,
      bindHost: 'tailscale',
      sdkEnv: { platform: 'linux', env: { ANDROID_HOME: sdk, ANDROID_AVD_HOME: avdDir, PATH: '' }, home },
      runner,
      peers: mkPeers('box-b'),
    });
    const s1 = await svc.state();
    expect(s1.avds[0]).toMatchObject({ name: 'Dev1', running: true, serial: 'emulator-5554', booted: false });
    bootVal = '1';
    const s2 = await svc.state();
    expect(s2.avds[0]).toMatchObject({ name: 'Dev1', running: true, serial: 'emulator-5554', booted: true });
    svc.dispose();
  });

  it('shareInfo() 按 adb 状态与 sys.boot_completed 计算 booted（offline 不再调 getprop）', async () => {
    const home = tmp();
    const sdk = path.join(home, 'sdk');
    const avdDir = path.join(home, '.android', 'avd');
    fs.mkdirSync(path.join(sdk, 'platform-tools'), { recursive: true });
    fs.writeFileSync(path.join(sdk, 'platform-tools', 'adb'), '');
    createAvd(avdDir, { name: 'Ready', preset: PRESETS[0]!, sysdir: 'system-images/android-37.0/google_apis_playstore/arm64-v8a/' });
    createAvd(avdDir, { name: 'Off', preset: PRESETS[0]!, sysdir: 'system-images/android-37.0/google_apis_playstore/arm64-v8a/' });
    createAvd(avdDir, { name: 'Booting', preset: PRESETS[0]!, sysdir: 'system-images/android-37.0/google_apis_playstore/arm64-v8a/' });

    const bootChecks: string[] = [];
    const names: Record<string, string> = {
      'emulator-5554': 'Ready',
      'emulator-5556': 'Off',
      'emulator-5558': 'Booting',
    };
    const runner = (async (_cmd: string, args: string[]) => {
      if (args[0] === 'devices') {
        return {
          code: 0,
          stdout: 'List of devices attached\nemulator-5554\tdevice\nemulator-5556\toffline\nemulator-5558\tdevice\n',
          stderr: '',
          timedOut: false,
        };
      }
      if (args.includes('avd') && args.includes('name')) {
        return { code: 0, stdout: `${names[args[1]!]}\nOK\n`, stderr: '', timedOut: false };
      }
      if (args.includes('sys.boot_completed')) {
        bootChecks.push(args[1]!);
        return { code: 0, stdout: args[1] === 'emulator-5554' ? '1\n' : '\n', stderr: '', timedOut: false };
      }
      if (args[0] === 'version') return { code: 0, stdout: 'Version 37.0.3\n', stderr: '', timedOut: false };
      return { code: 0, stdout: '', stderr: '', timedOut: false };
    }) as unknown as Runner;

    const svc = new AndroidService({
      home,
      bindHost: 'tailscale',
      sdkEnv: { platform: 'linux', env: { ANDROID_HOME: sdk, ANDROID_AVD_HOME: avdDir, PATH: '' }, home },
      runner,
      peers: mkPeers('box-b'),
    });
    svc.grantShare();
    const info = await svc.shareInfo(false);
    expect(info.disabled).toBeFalsy();
    if (!info.disabled) {
      expect(info.devices).toEqual([
        { serial: 'emulator-5554', avd: 'Ready', api: 37, booted: true },
        { serial: 'emulator-5556', avd: 'Off', api: 37, booted: false },
        { serial: 'emulator-5558', avd: 'Booting', api: 37, booted: false },
      ]);
    }
    expect(bootChecks.sort()).toEqual(['emulator-5554', 'emulator-5558']);
    svc.dispose();
  });

  it('mirror() 遇到 booted=false 先轮询等待开机再建隧道；超时抛「还在开机」', async () => {
    const startWs = async () => {
      const wss = new WebSocketServer({ port: 0 });
      await new Promise<void>((r) => wss.once('listening', r));
      const { port } = wss.address() as net.AddressInfo;
      const conns: WebSocket[] = [];
      wss.on('connection', (ws) => conns.push(ws));
      return {
        url: `http://127.0.0.1:${port}`,
        conns,
        close: () => new Promise<void>((r) => { for (const c of conns) c.terminate(); wss.close(() => r()); }),
      };
    };

    const mkFakeChild = () => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: vi.fn(),
        pid: 12345,
      });
      return child;
    };

    const ws = await startWs();
    try {
      const home = tmp();
      const scrcpyDir = path.join(home, 'scrcpy');
      fs.mkdirSync(scrcpyDir, { recursive: true });
      fs.writeFileSync(path.join(scrcpyDir, 'scrcpy'), '');

      const peers: PeerSource = {
        list: () => [{ name: 'box-b', agent: 'box-b', url: ws.url, online: true }],
        refresh: async () => [],
        selfName: () => 'box-a',
        selfPeer: () => ({ name: 'box-a', agent: 'box-a', url: 'http://127.0.0.1:7878', online: true }),
      };

      // 场景 1：前两次 booted=false，第三次 booted=true，之后建隧道并投屏成功
      let now = 0;
      let calls = 0;
      const urls: string[] = [];
      let connsBeforeBooted = 0;
      const fetchFn = (async (input: string | URL) => {
        const u = String(input);
        urls.push(u);
        calls++;
        const booted = calls >= 3;
        if (!booted) connsBeforeBooted = ws.conns.length;
        return new Response(JSON.stringify({
          machine: 'box-b',
          devices: [{ serial: 'emulator-5554', avd: 'Dev1', api: 37, booted }],
          forwardPort: 27183,
          adbVersion: '37.0.3',
        }), { status: 200 });
      }) as unknown as typeof fetch;

      const spawnFn = vi.fn(() => mkFakeChild()) as unknown as typeof import('node:child_process').spawn;
      const svc = new AndroidService({
        home,
        bindHost: '127.0.0.1',
        sdkEnv: { platform: 'linux', env: { PATH: scrcpyDir }, home },
        peers,
        fetch: fetchFn,
        spawn: spawnFn,
        now: () => now,
        sleep: async (ms) => { now += ms; },
      });

      const mir = await svc.mirror('box-b', 'emulator-5554');
      expect(mir).toMatchObject({ machine: 'box-b', serial: 'emulator-5554', avd: 'Dev1' });
      expect(connsBeforeBooted).toBe(0);
      expect(ws.conns.length).toBe(1);
      expect(urls[0]).toBe(`${ws.url}/api/android/share`);
      expect(urls.slice(1)).toEqual([`${ws.url}/api/android/share?list=1`, `${ws.url}/api/android/share?list=1`]);
      expect(spawnFn).toHaveBeenCalledTimes(1);
      svc.dispose();

      // 场景 2：一直 booted=false，60 秒超时抛「还在开机」且不建隧道、不拉 scrcpy
      let now2 = 0;
      const connsBeforeTimeout = ws.conns.length;
      const fetchTimeout = (async () =>
        new Response(JSON.stringify({
          machine: 'box-b',
          devices: [{ serial: 'emulator-5554', avd: 'Dev1', api: 37, booted: false }],
          forwardPort: 27183,
          adbVersion: '37.0.3',
        }), { status: 200 })) as unknown as typeof fetch;
      const spawnTimeout = vi.fn(() => mkFakeChild()) as unknown as typeof import('node:child_process').spawn;
      const svc2 = new AndroidService({
        home: tmp(),
        bindHost: '127.0.0.1',
        sdkEnv: { platform: 'linux', env: { PATH: scrcpyDir }, home },
        peers,
        fetch: fetchTimeout,
        spawn: spawnTimeout,
        now: () => now2,
        sleep: async (ms) => { now2 += ms; },
      });

      await expect(svc2.mirror('box-b', 'emulator-5554')).rejects.toThrow('box-b 上的 Dev1 还在开机，稍后再投屏');
      expect(now2).toBe(60_000);
      expect(ws.conns.length).toBe(connsBeforeTimeout);
      expect(spawnTimeout).not.toHaveBeenCalled();
      svc2.dispose();
    } finally {
      await ws.close();
    }
  }, 15_000);

  it('mirror() 对旧版对端 scrcpy 输出 state=offline 时重试成功、超时抛「还在开机」、control 断开立即可打断', async () => {
    const wss = new WebSocketServer({ port: 0 });
    await new Promise<void>((r) => wss.once('listening', r));
    const { port } = wss.address() as net.AddressInfo;
    const conns: WebSocket[] = [];
    wss.on('connection', (ws) => conns.push(ws));
    const peerUrl = `http://127.0.0.1:${port}`;
    const peers: PeerSource = {
      list: () => [{ name: 'box-b', agent: 'box-b', url: peerUrl, online: true }],
      refresh: async () => [],
      selfName: () => 'box-a',
      selfPeer: () => ({ name: 'box-a', agent: 'box-a', url: 'http://127.0.0.1:7878', online: true }),
    };
    const fetchOldPeer = (async () =>
      new Response(JSON.stringify({
        machine: 'box-b',
        devices: [{ serial: 'emulator-5554', avd: 'Dev1', api: 37 }],
        forwardPort: 27183,
        adbVersion: '37.0.3',
      }), { status: 200 })) as unknown as typeof fetch;

    const home = tmp();
    const scrcpyDir = path.join(home, 'scrcpy');
    fs.mkdirSync(scrcpyDir, { recursive: true });
    fs.writeFileSync(path.join(scrcpyDir, 'scrcpy'), '');

    const mkOfflineChild = () => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: vi.fn(),
        pid: 12345,
      });
      queueMicrotask(() => {
        child.stderr.emit('data', Buffer.from('ERROR: Device could not be connected (state=offline)\n'));
        child.emit('close', 1);
      });
      return child;
    };
    const mkAliveChild = () =>
      Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: vi.fn(),
        pid: 12346,
      });

    try {
      // 场景 1：前两次 state=offline，第三次成功
      let now1 = 0;
      let attempt = 0;
      const spawn1 = vi.fn(() => {
        attempt++;
        return attempt <= 2 ? mkOfflineChild() : mkAliveChild();
      }) as unknown as typeof import('node:child_process').spawn;
      const svc1 = new AndroidService({
        home: tmp(),
        bindHost: '127.0.0.1',
        sdkEnv: { platform: 'linux', env: { PATH: scrcpyDir }, home },
        peers,
        fetch: fetchOldPeer,
        spawn: spawn1,
        now: () => now1,
        sleep: async (ms) => { now1 += ms; },
      });
      const mir = await svc1.mirror('box-b', 'emulator-5554');
      expect(mir).toMatchObject({ machine: 'box-b', serial: 'emulator-5554', avd: 'Dev1' });
      expect(spawn1).toHaveBeenCalledTimes(3);
      expect(now1).toBe(4_000);
      svc1.dispose();

      // 场景 2：一直 state=offline，60 秒超时抛「还在开机」不抛 scrcpy 原文
      let now2 = 0;
      const spawn2 = vi.fn(() => mkOfflineChild()) as unknown as typeof import('node:child_process').spawn;
      const svc2 = new AndroidService({
        home: tmp(),
        bindHost: '127.0.0.1',
        sdkEnv: { platform: 'linux', env: { PATH: scrcpyDir }, home },
        peers,
        fetch: fetchOldPeer,
        spawn: spawn2,
        now: () => now2,
        sleep: async (ms) => { now2 += ms; },
      });
      await expect(svc2.mirror('box-b', 'emulator-5554')).rejects.toThrow('box-b 上的 Dev1 还在开机，稍后再投屏');
      expect(now2).toBe(60_000);
      svc2.dispose();

      // 场景 3：等待重试期间 control 被对端关闭，立即打断并抛「投屏已被其他设备接管」
      const svc3 = new AndroidService({
        home: tmp(),
        bindHost: '127.0.0.1',
        sdkEnv: { platform: 'linux', env: { PATH: scrcpyDir }, home },
        peers,
        fetch: fetchOldPeer,
        spawn: vi.fn(() => mkOfflineChild()) as unknown as typeof import('node:child_process').spawn,
        sleep: async () => {
          conns.at(-1)?.close();
          await new Promise(() => {}); // 永不 resolve，验证由 control close 打断
        },
      });
      await expect(svc3.mirror('box-b', 'emulator-5554')).rejects.toThrow('投屏已被其他设备接管');
      svc3.dispose();
    } finally {
      for (const c of conns) c.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
    }
  }, 15_000);

  it('代理默认值跟随系统代理，启动前试连不通就拦下并提示系统代理', async () => {
    const home = tmp();
    const sdk = path.join(home, 'sdk');
    const avdDir = path.join(home, '.android', 'avd');
    fs.mkdirSync(path.join(sdk, 'platform-tools'), { recursive: true });
    fs.mkdirSync(path.join(sdk, 'emulator'), { recursive: true });
    fs.writeFileSync(path.join(sdk, 'platform-tools', 'adb'), '');
    fs.writeFileSync(path.join(sdk, 'emulator', 'emulator'), '');
    createAvd(avdDir, { name: 'Dev1', preset: PRESETS[0]!, sysdir: 'system-images/android-37.0/google_apis_playstore/arm64-v8a/' });
    const runner = (async () => ({ code: 0, stdout: 'List of devices attached\n', stderr: '', timedOut: false })) as unknown as Runner;
    let system: string | null = 'http://127.0.0.1:10808';
    let reads = 0;
    let now = 0;
    const svc = new AndroidService({
      home,
      bindHost: '127.0.0.1',
      sdkEnv: { platform: 'linux', env: { ANDROID_HOME: sdk, ANDROID_AVD_HOME: avdDir, PATH: '' }, home },
      runner,
      now: () => now,
      systemProxy: async () => { reads++; return system; },
      proxyReachable: async (u) => u === 'http://127.0.0.1:10808',
      hostTun: async () => ({ iface: 'singbox_tun', procs: ['sing-box'] }),
    });
    const s0 = await svc.state();
    expect(s0.avds[0]!.proxy).toEqual({ enabled: false, url: 'http://127.0.0.1:10808' });
    expect(s0.hostTun).toEqual({ iface: 'singbox_tun', procs: ['sing-box'] });
    await svc.state();
    expect(reads).toBe(1); // 30 秒内用缓存

    await svc.setProxy('Dev1', { enabled: true, url: 'http://127.0.0.1:7890' });
    await expect(svc.start('Dev1')).rejects.toThrow('代理 http://127.0.0.1:7890 连不上，模拟器会上不了网；当前系统代理是 http://127.0.0.1:10808');

    // 清空地址保存 = 取系统代理
    await svc.setProxy('Dev1', { enabled: true, url: '' });
    expect((await svc.state()).avds[0]!.proxy).toEqual({ enabled: true, url: 'http://127.0.0.1:10808' });

    // 系统代理关了：开代理又不填地址就报错，关代理可以
    system = null;
    now = 31_000;
    await expect(svc.setProxy('Dev1', { enabled: true, url: '' })).rejects.toThrow('没读到系统代理');
    await svc.setProxy('Dev1', { enabled: false, url: '' });
    expect((await svc.state()).avds[0]!.proxy).toEqual({ enabled: false, url: '' });
    svc.dispose();
  });

  it('路由权限：管理接口与 grant 放开远程，start 远程传 headless=true，/api/android/remote* 仍 403', async () => {
    const startCalls: { name: string; opts: unknown }[] = [];
    let granted = false;
    const fakeSvc = {
      state: async () => ({ machine: 'box-b' }),
      start: async (name: string, opts: unknown) => {
        startCalls.push({ name, opts });
        return { done: Promise.resolve() };
      },
      grantShare: () => { granted = true; },
      remotes: async () => ({ remotes: [], adbVersion: null }),
      remoteAvds: async (machine: string) => ({ machine, avds: [], error: null }),
      remoteStart: async () => {},
      mirrors: () => [],
      mirror: async () => ({ id: '1', machine: 'box-b', serial: 'emulator-5554', avd: 'A', startedAt: 1 }),
      stopMirror: () => {},
    } as unknown as AndroidService;

    const call = async (method: string, p: string, local: boolean, body: Record<string, unknown> = {}) => {
      let result: { status: number; body: unknown } | null = null;
      await androidRoutes({
        req: {} as IncomingMessage,
        res: {} as ServerResponse,
        method,
        p: p.split('?')[0]!,
        q: new URLSearchParams(p.split('?')[1]),
        android: fakeSvc,
        bindHost: 'tailscale',
        local,
        readJson: async () => body,
        sendJson: (_res, status, b) => { result = { status, body: b }; },
      });
      return result!;
    };

    // 远程管理接口允许
    expect(await call('GET', '/api/android/state', false)).toEqual({ status: 200, body: { machine: 'box-b' } });
    expect(await call('POST', '/api/android/share/grant', false)).toEqual({ status: 200, body: { ok: true } });
    expect(granted).toBe(true);

    // 远程 start 传 headless=true，本机 start 传 headless=false
    await call('POST', '/api/android/avd/Dev1/start', false, { cold: true });
    await call('POST', '/api/android/avd/Dev1/start', true, { wipe: true });
    expect(startCalls).toEqual([
      { name: 'Dev1', opts: { cold: true, wipe: false, headless: true } },
      { name: 'Dev1', opts: { cold: false, wipe: true, headless: false } },
    ]);

    // 投屏接口远程仍 403，本机允许
    for (const machine of [undefined, 'bad/name']) {
      const query = machine ? '?machine=' + encodeURIComponent(machine) : '';
      await expect(call('GET', '/api/android/remote/avds' + query, true)).rejects.toMatchObject({ status: 400 });
      await expect(call('POST', '/api/android/remote/start', true, { machine, avd: 'Dev1' })).rejects.toMatchObject({ status: 400 });
    }
    await expect(call('GET', '/api/android/remote/avds', false)).rejects.toMatchObject({ status: 403 });
    await expect(call('POST', '/api/android/remote/start', false)).rejects.toMatchObject({ status: 403 });
    expect(await call('GET', '/api/android/remote/avds?machine=box-c', true)).toEqual({ status: 200, body: { machine: 'box-c', avds: [], error: null } });
    expect(await call('POST', '/api/android/remote/start', true, { machine: 'box-c', avd: 'Dev1' })).toEqual({ status: 200, body: { ok: true } });
    for (const [m, p] of [
      ['GET', '/api/android/remote'],
      ['GET', '/api/android/remote/mirror'],
      ['POST', '/api/android/remote/mirror'],
      ['DELETE', '/api/android/remote/mirror/abc-123'],
    ] as const) {
      await expect(call(m, p, false, { machine: 'box-b', serial: 'emulator-5554' })).rejects.toMatchObject({ status: 403 });
      expect((await call(m, p, true, { machine: 'box-b', serial: 'emulator-5554' })).status).toBe(200);
    }
  });
});

describe('备份与恢复', () => {
  it('号码、运营商、代理随备份带走，恢复成新名字时还原；老备份没有设置也能恢复', async () => {
    const home = tmp();
    const avds = path.join(home, 'avd');
    const svc = new AndroidService({ home, bindHost: '127.0.0.1', backupDir: path.join(home, 'bk'), sdkEnv: { platform: process.platform, env: { ANDROID_AVD_HOME: avds, PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot }, home } });
    createAvd(avds, { name: 'A', preset: PRESETS[0]!, sysdir: 'system-images/android-37.0/google_apis_playstore/arm64-v8a/' });
    fs.writeFileSync(path.join(getAvd(avds, 'A')!.dir, 'userdata-qemu.img'), 'data');
    svc.setPhone('A', '+86 138 0013 8000');
    svc.setCarrier('A', '46000');
    svc.setProxy('A', { enabled: true, url: 'http://127.0.0.1:7890' });

    await (await svc.backup('A')).done;
    const [b] = (await svc.state()).backups;
    expect(b?.avd).toBe('A');
    expect(fs.existsSync(path.join(home, 'bk', `${b!.file}.cosyee.json`))).toBe(true);

    await (await svc.restore('R', b!.file)).done;
    let r = (await svc.state()).avds.find((x) => x.name === 'R')!;
    expect(r).toMatchObject({ phoneNumber: '8613800138000', carrier: '46000', proxy: { enabled: true, url: 'http://127.0.0.1:7890' }, lastError: null });
    expect(fs.readFileSync(path.join(getAvd(avds, 'R')!.dir, 'userdata-qemu.img'), 'utf8')).toBe('data');

    fs.rmSync(path.join(home, 'bk', `${b!.file}.cosyee.json`));
    await (await svc.restore('R2', b!.file)).done;
    r = (await svc.state()).avds.find((x) => x.name === 'R2')!;
    expect(r).toMatchObject({ phoneNumber: null, carrier: null, lastError: null });
    svc.dispose();
  }, 30_000); // 真打包解包，满载并行时 Windows 上会超过默认 5 秒
});
