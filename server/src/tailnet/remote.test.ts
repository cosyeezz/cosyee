import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TailnetNode } from '@cosyee/shared';
import { Manager } from '../claude/manager.js';
import { createHandler } from '../http.js';
import { Pins } from '../pins.js';
import { Previews } from '../preview.js';
import { Sessions } from '../sessions.js';
import { DotState } from '../state.js';
import { Trash } from '../trash.js';
import { StateStore, Workspaces } from '../workspaces.js';
import { TestStores } from '../../test-setup/state-stores.js';
import {
  RemoteDesktop,
  RemoteError,
  WINDOWS_APP,
  buildRdpFile,
  compareVersions,
  isMicrosoftUrl,
  normalizeOs,
  pickMethod,
  validRdpUser,
  validSshUser,
  type RemoteSystem,
  type RunOutput,
} from './remote.js';
import { testDual, testSessionStore } from '../engine/testing/testDual.js';

function node(p: Partial<TailnetNode> & { id: string; os: string }): TailnetNode {
  return {
    name: p.id,
    dns: `${p.id}.tail.ts.net`,
    hostName: p.id,
    ip: '100.64.0.2',
    ips: ['100.64.0.2'],
    self: false,
    online: true,
    lastSeen: null,
    keyExpiry: null,
    expired: false,
    cosyee: null,
    ...p,
  };
}

interface Call {
  file: string;
  args: string[];
  input?: string;
  env?: NodeJS.ProcessEnv;
}

function fakeSystem(platform: NodeJS.Platform, o: { files?: string[]; ports?: number[]; run?: (c: Call) => RunOutput | undefined } = {}) {
  const runs: Call[] = [];
  const launches: Call[] = [];
  const written = new Map<string, string>();
  const files = new Set(o.files ?? []);
  const sys: RemoteSystem = {
    platform,
    arch: 'arm64',
    home: '/home/u',
    env: { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' },
    exists: (p) => files.has(p),
    run: async (file, args, opts) => {
      const c = { file, args, input: opts?.input, env: opts?.env };
      runs.push(c);
      return o.run?.(c) ?? { code: 0, stdout: '', stderr: '' };
    },
    launch: async (file, args) => {
      launches.push({ file, args });
    },
    probePort: async (_h, port) => (o.ports ?? []).includes(port),
    fetchJson: async (url) => (url.includes('brew') ? { version: '11.4.5', url: 'https://res.public.onecdn.static.microsoft/x.pkg', sha256: 'ab' } : { tag_name: '1.5.4', assets: [] }),
    download: async () => {},
    writeFile: (p, d) => void written.set(p, d),
  };
  return { sys, runs, launches, written };
}

const MSTSC = 'C:\\Windows\\System32\\mstsc.exe';
const WIN_APP_BIN = `${WINDOWS_APP}/Contents/MacOS/Windows App`;

const stores = new TestStores();
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-remote-'));
});
afterEach(async () => {
  await stores.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function make(sys: RemoteSystem, nodes: TailnetNode[]) {
  return new RemoteDesktop({
    nodes: { findById: async (id) => nodes.find((n) => n.id === id) ?? null },
    system: sys,
    confFile: path.join(dir, 'remote-desktop.json'),
  });
}

describe('纯函数', () => {
  it('按本机与目标系统选方式', () => {
    expect(pickMethod('windows', 'windows')).toBe('rdp');
    expect(pickMethod('macos', 'windows')).toBe('rdp');
    expect(pickMethod('windows', 'macos')).toBe('rustdesk');
    expect(pickMethod('macos', 'macos')).toBe('vnc');
    expect(pickMethod('windows', 'linux')).toBe('ssh');
    expect(pickMethod('macos', 'android')).toBeNull();
    expect(pickMethod('linux', 'windows')).toBeNull();
    expect(normalizeOs('macOS')).toBe('macos');
    expect(normalizeOs('iOS')).toBe('ios');
  });

  it('.rdp 带推荐字段、不含密码，没账号时提示输入', () => {
    const f = buildRdpFile('100.1.2.3', 'dane');
    expect(f).toContain('full address:s:100.1.2.3:3389');
    expect(f).toContain('authentication level:i:0');
    expect(f).toContain('prompt for credentials:i:0');
    expect(f).toContain('username:s:dane');
    expect(f).not.toMatch(/password/i);
    expect(buildRdpFile('h', null)).toContain('prompt for credentials:i:1');
  });

  it('账号与地址校验', () => {
    expect(validRdpUser('DESKTOP\\丹')).toBe(true);
    expect(validRdpUser('a\nb')).toBe(false);
    expect(validRdpUser('a"b')).toBe(false);
    expect(validSshUser('root')).toBe(true);
    expect(validSshUser('a;rm -rf')).toBe(false);
    expect(validSshUser('-oProxy')).toBe(false);
  });

  it('版本比较与微软域名', () => {
    expect(compareVersions('11.4.5', '11.4.1')).toBe(1);
    expect(compareVersions('1.5.4', '1.5.4')).toBe(0);
    expect(compareVersions('1.2.9', '1.2.10')).toBe(-1);
    expect(isMicrosoftUrl('https://res.public.onecdn.static.microsoft/a.pkg')).toBe(true);
    expect(isMicrosoftUrl('https://go.microsoft.com/fwlink')).toBe(true);
    expect(isMicrosoftUrl('https://microsoft.com.evil.io/a.pkg')).toBe(false);
    expect(isMicrosoftUrl('http://go.microsoft.com/a')).toBe(false);
  });
});

describe('Windows → Windows', () => {
  const target = node({ id: 'nW', os: 'windows', name: 'office-win', ip: '100.64.0.9' });

  it('没存凭据：给出 credential-missing，不 ready', async () => {
    const { sys } = fakeSystem('win32', {
      files: [MSTSC],
      ports: [3389],
      run: (c) => (c.env?.CZ_CRED_OP === 'exists' ? { code: 0, stdout: '{"exists":false}', stderr: '' } : undefined),
    });
    const c = await make(sys, [target]).check('nW', true);
    expect(c.method).toBe('rdp');
    expect(c.portOpen).toBe(true);
    expect(c.credential).toMatchObject({ needed: true, username: true, password: true, saved: false });
    expect(c.issues.map((i) => i.code)).toEqual(['credential-missing']);
    expect(c.ready).toBe(false);
  });

  it('保存：密码只走 stdin，目标为 TERMSRV/<ip>；之后 ready 并用 mstsc 打开 .rdp', async () => {
    let saved = false;
    const { sys, runs, launches, written } = fakeSystem('win32', {
      files: [MSTSC],
      ports: [3389],
      run: (c) => {
        if (c.env?.CZ_CRED_OP === 'write') {
          saved = true;
          return { code: 0, stdout: '{"ok":true}', stderr: '' };
        }
        if (c.env?.CZ_CRED_OP === 'exists') return { code: 0, stdout: saved ? '{"exists":true,"user":"dane"}' : '{"exists":false}', stderr: '' };
        return undefined;
      },
    });
    const rd = make(sys, [target]);
    await rd.saveCredential('nW', { username: 'dane', password: 's3cret' });
    const w = runs.find((r) => r.env?.CZ_CRED_OP === 'write')!;
    expect(w.env?.CZ_CRED_TARGET).toBe('TERMSRV/100.64.0.9');
    expect(w.env?.CZ_CRED_USER).toBe('dane');
    expect(w.input).toBe('s3cret');
    expect(JSON.stringify(w.args)).not.toContain('s3cret');
    expect(fs.readFileSync(path.join(dir, 'remote-desktop.json'), 'utf8')).not.toContain('s3cret');

    const c = await rd.check('nW', true);
    expect(c.credential.saved).toBe(true);
    expect(c.credential.savedUser).toBe('dane');
    expect(c.ready).toBe(true);

    await rd.connect('nW');
    expect(launches[0]!.file).toBe(MSTSC);
    // 不经 .rdp 文件（避免未签名 .rdp 安全警告）
    expect(launches[0]!.args).toEqual(['/v:100.64.0.9:3389']);
    expect([...written.keys()].some((p) => p.endsWith('.rdp'))).toBe(false);
  });

  it('远程打开页面：不探测、不拉起，只给 .rdp 下载', async () => {
    const { sys, runs } = fakeSystem('win32', { files: [MSTSC], ports: [3389] });
    const c = await make(sys, [target]).check('nW', false);
    expect(c.local).toBe(false);
    expect(c.method).toBeNull();
    expect(c.rdpDownload).toBe(true);
    expect(c.issues[0]!.code).toBe('not-local');
    expect(runs).toHaveLength(0);
  });

  it('端口不通给出被控端开启指引', async () => {
    const { sys } = fakeSystem('win32', { files: [MSTSC], ports: [], run: () => ({ code: 0, stdout: '{"exists":true,"user":"d"}', stderr: '' }) });
    const c = await make(sys, [target]).check('nW', true);
    expect(c.issues.map((i) => i.code)).toEqual(['port-closed']);
    expect(c.ready).toBe(false);
  });
});

describe('Mac → Windows', () => {
  const target = node({ id: 'nW', os: 'windows', name: 'home-server', ip: '100.106.9.14' });

  it('没装 Windows App：给安装操作', async () => {
    const { sys } = fakeSystem('darwin', { ports: [3389] });
    const c = await make(sys, [target]).check('nW', true);
    expect(c.client).toMatchObject({ name: 'Windows App', installed: false, latest: '11.4.5' });
    expect(c.issues.find((i) => i.code === 'client-missing')?.action).toBe('install-client');
  });

  it('App Store 版有新版只提示，不给更新按钮', async () => {
    const { sys } = fakeSystem('darwin', {
      files: [WIN_APP_BIN, `${WINDOWS_APP}/Contents/_MASReceipt`],
      ports: [3389],
      run: (c) => (c.file === '/usr/bin/defaults' ? { code: 0, stdout: '11.4.1\n', stderr: '' } : undefined),
    });
    const c = await make(sys, [target]).check('nW', true);
    const up = c.issues.find((i) => i.code === 'client-outdated')!;
    expect(up.action).toBeUndefined();
    expect(c.client?.source).toBe('appstore');
  });

  it('连接时经辅助功能按下书签；界面没有书签且没有远程会话时重启 Windows App 再按', async () => {
    let presses = 0;
    const { sys, runs, launches } = fakeSystem('darwin', {
      files: [WIN_APP_BIN],
      ports: [3389],
      run: (c) => {
        if (c.file === WIN_APP_BIN && c.args[2] === 'list') return { code: 0, stdout: '"home-server (Cosyee)", BM-1\n', stderr: '' };
        if (c.file === '/usr/bin/osascript' && c.args[4] === 'press') {
          presses++;
          return { code: 0, stdout: JSON.stringify({ state: presses === 1 ? 'missing' : 'pressed', others: 0 }), stderr: '' };
        }
        if (c.file === '/usr/bin/osascript' && c.args[4] === 'quit') return { code: 0, stdout: '{"state":"quit"}', stderr: '' };
        return undefined;
      },
    });
    const rd = make(sys, [target]);
    (rd as unknown as { setDevice(id: string, c: object): void }).setDevice('nW', { username: 'dane', host: '100.106.9.14', bookmarkId: 'BM-1', updatedAt: 1 });
    const r = await rd.connect('nW');
    const osa = runs.filter((c) => c.file === '/usr/bin/osascript').map((c) => c.args.slice(4));
    expect(osa).toEqual([['press', `${target.name} (Cosyee)`], ['quit'], ['press', `${target.name} (Cosyee)`]]);
    expect(launches).toEqual([
      { file: '/usr/bin/open', args: ['-a', 'Windows App'] },
      { file: '/usr/bin/open', args: ['-a', 'Windows App'] },
    ]);
    expect(r.message).toBe(`已在 Windows App 连接 ${target.name}`);
  });

  it('有远程会话窗口时不重启 Windows App；没有辅助功能权限时退回提示双击', async () => {
    let reply: RunOutput = { code: 0, stdout: '{"state":"missing","others":1}', stderr: '' };
    const { sys, runs } = fakeSystem('darwin', {
      files: [WIN_APP_BIN],
      ports: [3389],
      run: (c) => (c.file === '/usr/bin/osascript' ? reply : undefined),
    });
    const rd = make(sys, [target]);
    (rd as unknown as { setDevice(id: string, c: object): void }).setDevice('nW', { username: 'dane', host: '100.106.9.14', bookmarkId: 'BM-1', updatedAt: 1 });
    const busy = await rd.connect('nW');
    expect(runs.some((c) => c.args[4] === 'quit')).toBe(false);
    expect(busy.message).toContain('退出 Windows App 再点连接');
    reply = { code: 1, stdout: '', stderr: 'execution error: “System Events”遇到一个错误：“osascript”不允许辅助访问。 (-1719)' };
    const denied = await rd.connect('nW');
    expect(denied.message).toContain(`双击「${target.name} (Cosyee)」`);
    expect(denied.guide).toBe('accessibility');
    expect(busy.guide).toBeUndefined();
  });

  it('open-accessibility：macOS 直接 open 系统设置且不建后台任务；非 macOS 报 400', async () => {
    const mac = fakeSystem('darwin', {});
    const rd = make(mac.sys, [target]);
    const r = await rd.openAccessibility();
    expect(r).toEqual({ ok: true, message: '已打开 系统设置 → 辅助功能' });
    expect(mac.launches).toEqual([
      { file: '/usr/bin/open', args: ['x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'] },
    ]);
    expect((rd as unknown as { jobs: Map<string, unknown> }).jobs.size).toBe(0);
    const win = fakeSystem('win32', {});
    await expect(make(win.sys, [target]).openAccessibility()).rejects.toMatchObject({ status: 400 });
    expect(win.launches).toHaveLength(0);
  });

  it('保存写 Windows App 书签；没有辅助功能结果时连接退回让用户双击书签（.rdp 不复用书签密码）', async () => {
    let listed = '';
    const { sys, runs, launches } = fakeSystem('darwin', {
      files: [WIN_APP_BIN],
      ports: [3389],
      run: (c) => {
        if (c.file === WIN_APP_BIN && c.args[2] === 'write') {
          listed = c.args[3]!;
          return { code: 0, stdout: '', stderr: '' };
        }
        if (c.file === WIN_APP_BIN && c.args[2] === 'list') return { code: 0, stdout: listed, stderr: '' };
        return undefined;
      },
    });
    const rd = make(sys, [target]);
    await rd.saveCredential('nW', { username: 'dane', password: 'pw' });
    const w = runs.find((r) => r.file === WIN_APP_BIN && r.args[2] === 'write')!;
    expect(w.args).toEqual(expect.arrayContaining(['--hostname', '100.106.9.14', '--username', 'dane', '--password', 'pw']));
    const c = await rd.check('nW', true);
    expect(c.credential.saved).toBe(true);
    expect(c.notes.join('')).toContain('进程列表');
    expect(w.args).toEqual(expect.arrayContaining(['--friendlyname', `${target.name} (Cosyee)`]));
    const r = await rd.connect('nW');
    expect(launches[0]).toEqual({ file: '/usr/bin/open', args: ['-a', 'Windows App'] });
    expect(r.message).toContain(`双击「${target.name} (Cosyee)」`);
  });
});

describe('Windows → Mac（RustDesk）', () => {
  const target = node({ id: 'nM', os: 'macOS', name: 'dane-mac', ip: '100.108.140.0' });
  const RD = 'C:\\Program Files\\RustDesk\\rustdesk.exe';

  it('连接时从凭据管理器取密码交给 rustdesk --connect', async () => {
    const { sys, launches } = fakeSystem('win32', {
      files: [RD],
      ports: [21118],
      run: (c) => (c.env?.CZ_CRED_OP === 'read' ? { code: 0, stdout: '{"exists":true,"user":"rustdesk","password":"fixed"}', stderr: '' } : undefined),
    });
    await make(sys, [target]).connect('nM');
    expect(launches[0]).toMatchObject({ file: RD, args: ['--connect', '100.108.140.0:21118', '--password', 'fixed'] });
  });

  it('没装 RustDesk 给安装操作，端口不通给被控端命令', async () => {
    const { sys } = fakeSystem('win32', { ports: [], run: () => ({ code: 0, stdout: '{"exists":false}', stderr: '' }) });
    const c = await make(sys, [target]).check('nM', true);
    expect(c.method).toBe('rustdesk');
    expect(c.issues.find((i) => i.code === 'client-missing')?.action).toBe('install-client');
    expect(c.issues.find((i) => i.code === 'port-closed')?.command).toContain('direct-server Y');
    expect(c.credential).toMatchObject({ username: false, password: true });
  });

  async function waitJob(rd: RemoteDesktop) {
    for (let i = 0; i < 100; i++) {
      const c = await rd.check('nM', true);
      if (c.job && c.job.state !== 'running') return c.job;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('job 没结束');
  }

  function installSystem(o: { sha?: string; signer?: string; msiCode?: number }) {
    const body = 'fake-msi';
    const sha = createHash('sha256').update(body).digest('hex');
    let installed = false;
    const f = fakeSystem('win32', {
      ports: [21118],
      run: (c) => {
        if (c.args.some((a) => a.includes('Get-AuthenticodeSignature'))) return { code: 0, stdout: `Valid|${o.signer ?? 'CN=Purslane, O=Purslane, L=Singapore, C=SG'}`, stderr: '' };
        if (c.args.some((a) => a.includes('msiexec.exe'))) {
          installed = (o.msiCode ?? 0) === 0;
          return { code: o.msiCode ?? 0, stdout: '', stderr: '' };
        }
        return { code: 0, stdout: '{"exists":false}', stderr: '' };
      },
    });
    f.sys.exists = (p) => installed && p === RD;
    f.sys.fetchJson = async () => ({
      tag_name: '1.5.4',
      assets: [{ name: 'rustdesk-1.5.4-x86_64.msi', browser_download_url: 'https://github.com/rustdesk/rustdesk/releases/download/1.5.4/rustdesk-1.5.4-x86_64.msi', digest: `sha256:${o.sha ?? sha}` }],
    });
    const downloads: string[] = [];
    f.sys.download = async (url, dest) => {
      downloads.push(url);
      fs.writeFileSync(dest, body);
    };
    return { ...f, downloads };
  }

  it('安装：从官方发布页下载 MSI，校验 sha256 与签名后提权静默安装', async () => {
    const { sys, runs, downloads } = installSystem({});
    const rd = make(sys, [target]);
    rd.startAction('nM', 'install-client');
    const job = await waitJob(rd);
    expect(job).toMatchObject({ state: 'done', message: 'RustDesk 1.5.4 已安装' });
    expect(downloads).toEqual(['https://github.com/rustdesk/rustdesk/releases/download/1.5.4/rustdesk-1.5.4-x86_64.msi']);
    const msi = runs.find((c) => c.args.some((a) => a.includes('msiexec.exe')))!;
    expect(msi.args.join(' ')).toContain('-Verb RunAs');
    expect(msi.env?.CZ_FILE).toMatch(/RustDesk\.msi$/);
    expect(runs.some((c) => c.file.toLowerCase().includes('winget'))).toBe(false);
  });

  it('校验和或签名不对时不安装', async () => {
    for (const bad of [{ sha: '0'.repeat(64) }, { signer: 'CN=Someone Else' }]) {
      const { sys, runs } = installSystem(bad);
      const rd = make(sys, [target]);
      rd.startAction('nM', 'install-client');
      const job = await waitJob(rd);
      expect(job.state).toBe('failed');
      expect(runs.some((c) => c.args.some((a) => a.includes('msiexec.exe')))).toBe(false);
    }
  });

  it('取消 UAC 报「已取消授权」', async () => {
    const { sys } = installSystem({ msiCode: 1223 });
    const rd = make(sys, [target]);
    rd.startAction('nM', 'install-client');
    expect(await waitJob(rd)).toMatchObject({ state: 'failed', message: '已取消授权' });
  });
});

describe('Mac → Mac 与 SSH', () => {
  it('vnc 不需要录入凭据，直接 open vnc://', async () => {
    const t = node({ id: 'nM', os: 'macOS', ip: '100.64.0.5' });
    const { sys, launches } = fakeSystem('darwin', { ports: [5900] });
    const rd = make(sys, [t]);
    const c = await rd.check('nM', true);
    expect(c.ready).toBe(true);
    expect(c.credential.needed).toBe(false);
    await rd.connect('nM');
    expect(launches[0]).toMatchObject({ file: '/usr/bin/open', args: ['vnc://100.64.0.5'] });
  });

  it('ssh：先要账号；免密不通时给配置密钥操作；连接写脚本开终端', async () => {
    const t = node({ id: 'nL', os: 'linux', name: 'hs-hn', ip: '100.76.155.90' });
    const { sys, launches, written } = fakeSystem('win32', {
      files: ['C:\\Windows\\System32\\OpenSSH\\ssh.exe'],
      ports: [22],
      run: (c) => (c.args.includes('BatchMode=yes') ? { code: 255, stdout: '', stderr: 'Permission denied' } : undefined),
    });
    const rd = make(sys, [t]);
    let c = await rd.check('nL', true);
    expect(c.issues.map((i) => i.code)).toEqual(['credential-missing']);
    await expect(rd.saveCredential('nL', { username: 'root; reboot' })).rejects.toBeInstanceOf(RemoteError);
    await rd.saveCredential('nL', { username: 'root' });
    c = await rd.check('nL', true);
    expect(c.issues.find((i) => i.code === 'ssh-key')?.action).toBe('setup-ssh-key');
    await rd.connect('nL');
    const script = [...written.entries()].find(([p]) => p.endsWith('.cmd'))!;
    expect(script[1]).toContain('ssh -o StrictHostKeyChecking=accept-new root@100.76.155.90');
    expect(launches[0]!.args).toEqual(['/d', '/k', script[0]]);
  });
});

describe('本机作为被控端', () => {
  it('Windows：读 fDenyTSConnections 与 3389 监听', async () => {
    const self = node({ id: 'me', os: 'windows', self: true });
    const { sys } = fakeSystem('win32', {
      ports: [],
      run: (c) => (c.file === 'reg.exe' ? { code: 0, stdout: '    fDenyTSConnections    REG_DWORD    0x1\r\n', stderr: '' } : undefined),
    });
    const c = await make(sys, [self]).check('me', true);
    expect(c.hostStatus?.native.enabled).toBe(false);
    expect(c.issues[0]!.code).toBe('host-rdp-off');
  });

  it('Mac：没装 RustDesk 给安装操作', async () => {
    const self = node({ id: 'me', os: 'macOS', self: true });
    const { sys } = fakeSystem('darwin', { ports: [5900] });
    const c = await make(sys, [self]).check('me', true);
    expect(c.hostStatus?.native.enabled).toBe(true);
    expect(c.issues.find((i) => i.code === 'host-rustdesk-missing')?.action).toBe('install-host');
  });

  it('不能连接本机、不能给本机存凭据', async () => {
    const self = node({ id: 'me', os: 'windows', self: true });
    const rd = make(fakeSystem('win32').sys, [self]);
    await expect(rd.connect('me')).rejects.toBeInstanceOf(RemoteError);
    await expect(rd.saveCredential('me', { username: 'a', password: 'b' })).rejects.toBeInstanceOf(RemoteError);
  });

  it('Windows：tuning 读取（未设置 / 部分达标 / 全部达标）与 host-tuning / pendingReboot', async () => {
    const self = node({ id: 'me', os: 'windows', self: true });
    const confPath = path.join(dir, 'remote-desktop.json');
    const makeWithBoot = (sys: RemoteSystem, nowVal: number, bootVal: number) =>
      new RemoteDesktop({
        nodes: { findById: async (id) => (id === 'me' ? self : null) },
        system: sys,
        confFile: confPath,
        now: () => nowVal,
        bootTime: () => bootVal,
      });

    // 1. 全部未设置，RDP 开启 → host-tuning issue
    {
      const { sys } = fakeSystem('win32', {
        ports: [3389],
        run: (c) => {
          if (c.file === 'reg.exe' && c.args.includes('fDenyTSConnections')) {
            return { code: 0, stdout: '    fDenyTSConnections    REG_DWORD    0x0\r\n', stderr: '' };
          }
          return { code: 1, stdout: '', stderr: 'ERROR: not found' };
        },
      });
      const c = await makeWithBoot(sys, 2000, 1000).check('me', true);
      expect(c.hostStatus?.native.enabled).toBe(true);
      expect(c.hostStatus?.tuning?.ok).toBe(false);
      expect(c.hostStatus?.tuning?.items).toHaveLength(5);
      expect(c.hostStatus?.tuning?.items.every((i) => i.value === null && !i.ok)).toBe(true);
      expect(c.hostStatus?.tuning?.pendingReboot).toBe(false);
      const issue = c.issues.find((i) => i.code === 'host-tuning');
      expect(issue?.action).toBe('tune-host');
    }

    // 2. 部分达标（仅 DWMFRAMEINTERVAL=15，其余未设置或值不对）
    {
      const { sys } = fakeSystem('win32', {
        ports: [3389],
        run: (c) => {
          if (c.file !== 'reg.exe') return undefined;
          if (c.args.includes('fDenyTSConnections')) return { code: 0, stdout: '    fDenyTSConnections    REG_DWORD    0x0\r\n', stderr: '' };
          if (c.args[1]?.endsWith('WinStations')) return { code: 0, stdout: '    DWMFRAMEINTERVAL    REG_DWORD    0xf\r\n', stderr: '' };
          return { code: 0, stdout: '    AVC444ModePreferred    REG_DWORD    0x1\r\n    ImageQuality    REG_DWORD    0x3\r\n', stderr: '' };
        },
      });
      const c = await makeWithBoot(sys, 2000, 1000).check('me', true);
      const t = c.hostStatus!.tuning!;
      expect(t.ok).toBe(false);
      expect(t.items.find((i) => i.key === 'DWMFRAMEINTERVAL')).toMatchObject({ value: 15, want: 15, ok: true });
      expect(t.items.find((i) => i.key === 'AVC444ModePreferred')).toMatchObject({ value: 1, want: 1, ok: true });
      expect(t.items.find((i) => i.key === 'ImageQuality')).toMatchObject({ value: 3, want: 2, ok: false });
      expect(t.items.find((i) => i.key === 'GraphicsProfile')).toMatchObject({ value: null, want: 1, ok: false });
      expect(c.issues.find((i) => i.code === 'host-tuning')?.action).toBe('tune-host');
    }

    // 3. 全部达标 + pendingReboot
    const allTunedRun = (c: Call): RunOutput | undefined => {
      if (c.file !== 'reg.exe') return undefined;
      if (c.args.includes('fDenyTSConnections')) return { code: 0, stdout: '    fDenyTSConnections    REG_DWORD    0x0\r\n', stderr: '' };
      if (c.args[1]?.endsWith('WinStations')) return { code: 0, stdout: '    DWMFRAMEINTERVAL    REG_DWORD    0xf\r\n', stderr: '' };
      return {
        code: 0,
        stdout: [
          '    AVC444ModePreferred    REG_DWORD    0x1',
          '    AVCHardwareEncodePreferred    REG_DWORD    0x1',
          '    GraphicsProfile    REG_DWORD    0x1',
          '    ImageQuality    REG_DWORD    0x2',
        ].join('\r\n'),
        stderr: '',
      };
    };

    // 写入时间 1500 > 开机时间 1000 → pendingReboot=true
    fs.writeFileSync(confPath, JSON.stringify({ version: 1, devices: {}, hostTunedAt: 1500 }));
    {
      const { sys } = fakeSystem('win32', { ports: [3389], run: allTunedRun });
      const c = await makeWithBoot(sys, 2000, 1000).check('me', true);
      expect(c.hostStatus?.tuning?.ok).toBe(true);
      expect(c.hostStatus?.tuning?.pendingReboot).toBe(true);
      expect(c.issues.find((i) => i.code === 'host-tuning')).toBeUndefined();
      const rebootIssue = c.issues.find((i) => i.code === 'host-tuning-reboot');
      expect(rebootIssue).toBeDefined();
      expect(rebootIssue?.action).toBeUndefined();
    }

    // 重启后开机时间 3000 > 写入时间 1500 → pendingReboot=false
    {
      const { sys } = fakeSystem('win32', { ports: [3389], run: allTunedRun });
      const c = await makeWithBoot(sys, 4000, 3000).check('me', true);
      expect(c.hostStatus?.tuning?.ok).toBe(true);
      expect(c.hostStatus?.tuning?.pendingReboot).toBe(false);
      expect(c.issues).toHaveLength(0);
    }
  });

  it('tune-host：非本机 / 非 Windows 拒绝、1223 取消、成功后写 hostTunedAt', async () => {
    const selfWin = node({ id: 'me', os: 'windows', self: true });
    const otherWin = node({ id: 'other', os: 'windows', self: false });
    const waitJob = async (rd: RemoteDesktop, id: string) => {
      for (let i = 0; i < 40; i++) {
        const c = await rd.check(id, true);
        if (c.job && c.job.state !== 'running') return c.job;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error('job timeout');
    };

    // 非本机拒绝
    {
      const rd = make(fakeSystem('win32').sys, [selfWin, otherWin]);
      rd.startAction('other', 'tune-host');
      const job = await waitJob(rd, 'other');
      expect(job.state).toBe('failed');
      expect(job.message).toContain('只能在被控的 Windows 本机开启');
    }

    // 非 Windows 拒绝
    {
      const selfMac = node({ id: 'me', os: 'macOS', self: true });
      const rd = make(fakeSystem('darwin').sys, [selfMac]);
      rd.startAction('me', 'tune-host');
      const job = await waitJob(rd, 'me');
      expect(job.state).toBe('failed');
      expect(job.message).toContain('只能在被控的 Windows 本机开启');
    }

    // UAC 取消（exit 1223）
    {
      const { sys } = fakeSystem('win32', {
        run: (c) => (c.file.endsWith('powershell.exe') ? { code: 1223, stdout: '', stderr: '' } : { code: 1, stdout: '', stderr: '' }),
      });
      const rd = make(sys, [selfWin]);
      rd.startAction('me', 'tune-host');
      const job = await waitJob(rd, 'me');
      expect(job.state).toBe('failed');
      expect(job.message).toBe('已取消授权');
    }

    // 成功后校验通过并写 hostTunedAt
    {
      let tuned = false;
      const confPath = path.join(dir, 'tuned-conf.json');
      const { sys, runs } = fakeSystem('win32', {
        ports: [3389],
        run: (c) => {
          if (c.file.endsWith('powershell.exe')) {
            tuned = true;
            return { code: 0, stdout: '', stderr: '' };
          }
          if (c.file === 'reg.exe') {
            if (c.args.includes('fDenyTSConnections')) return { code: 0, stdout: '    fDenyTSConnections    REG_DWORD    0x0\r\n', stderr: '' };
            if (!tuned) return { code: 1, stdout: '', stderr: '' };
            if (c.args[1]?.endsWith('WinStations')) return { code: 0, stdout: '    DWMFRAMEINTERVAL    REG_DWORD    0xf\r\n', stderr: '' };
            return {
              code: 0,
              stdout: [
                '    AVC444ModePreferred    REG_DWORD    0x1',
                '    AVCHardwareEncodePreferred    REG_DWORD    0x1',
                '    GraphicsProfile    REG_DWORD    0x1',
                '    ImageQuality    REG_DWORD    0x2',
              ].join('\r\n'),
              stderr: '',
            };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      });
      const rd = new RemoteDesktop({
        nodes: { findById: async (id) => (id === 'me' ? selfWin : null) },
        system: sys,
        confFile: confPath,
        now: () => 5000,
        bootTime: () => 1000,
      });
      rd.startAction('me', 'tune-host');
      const job = await waitJob(rd, 'me');
      expect(job.state).toBe('done');
      expect(job.message).toBe('已开启远程桌面流畅度优化，重启电脑后生效');
      const psCall = runs.find((r) => r.file.endsWith('powershell.exe'));
      expect(psCall?.env?.CZ_CMD).toContain('DWMFRAMEINTERVAL');
      expect(psCall?.env?.CZ_CMD).toContain('ImageQuality');
      expect(psCall?.env?.CZ_CMD).not.toContain('bEnumerateHWBeforeSW');
      const saved = JSON.parse(fs.readFileSync(confPath, 'utf8')) as { hostTunedAt?: number };
      expect(saved.hostTunedAt).toBe(5000);
    }
  });
});

it('找不到设备返回 404', async () => {
  const rd = make(fakeSystem('win32').sys, []);
  await expect(rd.check('nope', true)).rejects.toMatchObject({ status: 404 });
});

describe('HTTP 路由', () => {
  it('远程页面只能检测与下载 .rdp；本机页面能拉起', async () => {
    const target = node({ id: 'nW', os: 'windows', name: 'office-win', ip: '100.64.0.9' });
    const { sys, launches } = fakeSystem('win32', { files: [MSTSC], ports: [3389], run: () => ({ code: 0, stdout: '{"exists":true,"user":"d"}', stderr: '' }) });
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
    const dots = new DotState(store);
    const pins = new Pins(store);
    const sessions = new Sessions(dots);
    let port = 0;
    const handler = createHandler({
      port: () => port, version: 'test', webDist: null, workspaces: new Workspaces(store), sessions,
      manager: new Manager({ sessionStore: testSessionStore(), dual: testDual(), dots, sessions, pins }), account: { get: async () => null }, usage: { get: async () => null },
      pricing: { table: () => ({ fetchedAt: 0, source: 'builtin', models: [] }) }, store, previews: new Previews(), pins,
      trash: new Trash(store, dots, pins), remoteDesktop: make(sys, [target]),
    });
    const server = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}/api/remote`;
    const remoteHdr = { 'Tailscale-User-Login': 'someone@example.com' };
    try {
      const rc = (await (await fetch(`${base}/nW/check`, { headers: remoteHdr })).json()) as { local: boolean };
      expect(rc.local).toBe(false);
      expect((await fetch(`${base}/nW/connect`, { method: 'POST', headers: remoteHdr })).status).toBe(403);
      expect((await fetch(`${base}/nW/credential`, { method: 'POST', headers: remoteHdr, body: '{}' })).status).toBe(403);
      const rdp = await fetch(`${base}/nW/rdp`, { headers: remoteHdr });
      expect(rdp.status).toBe(200);
      expect(rdp.headers.get('content-disposition')).toContain('office-win.rdp');
      expect(await rdp.text()).toContain('full address:s:100.64.0.9:3389');

      const lc = (await (await fetch(`${base}/nW/check`)).json()) as { local: boolean; ready: boolean };
      expect(lc).toMatchObject({ local: true, ready: true });
      expect((await fetch(`${base}/nW/connect`, { method: 'POST' })).status).toBe(200);
      expect(launches).toHaveLength(1);
      expect((await fetch(`${base}/missing/check`)).status).toBe(404);
      expect((await fetch(`${base}/bad%20id/check`)).status).toBe(400);
      expect((await fetch(`${base}/nW/action`, { method: 'POST', body: JSON.stringify({ action: 'rm' }) })).status).toBe(400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
