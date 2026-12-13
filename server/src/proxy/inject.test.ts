// 注入点：子进程环境、CDP 覆盖同步
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_DIRECT_CIDRS, DEFAULT_DIRECT_DOMAINS } from '@cosyee/shared';
import { childExtraEnv, cidrToJavaHosts, gitSshCommand, javaNonProxyHosts, resetProxyEnvForTest } from './env.js';
import { NONE_APPLIED, cdpOverrides, syncCdpOverrides } from './chrome.js';
import { resetProxyRuntimeForTest, setProxyRuntime, type ProxyRuntime } from './runtime.js';
import { cleanEnv } from '../claude/bin.js';

const rt = (over: Partial<ProxyRuntime> = {}): ProxyRuntime => ({
  mode: 'custom',
  gatewayPort: 18080,
  directCidrs: [...DEFAULT_DIRECT_CIDRS],
  directDomains: [...DEFAULT_DIRECT_DOMAINS],
  browserLang: 'auto',
  exit: { ip: '1.2.3.4', country: 'US', timezone: 'America/Los_Angeles', acceptLanguage: 'en-US,en', source: 't', at: 1 },
  ...over,
});
const OFF = rt({ mode: 'off', gatewayPort: null, exit: null });

afterEach(() => {
  resetProxyEnvForTest();
  resetProxyRuntimeForTest();
});

describe('childExtraEnv', () => {
  it('off 返回 {}', () => {
    expect(childExtraEnv({ JAVA_TOOL_OPTIONS: '-Xmx1g' }, OFF, 'linux', { nc: () => true })).toEqual({});
  });

  it('TZ 只在有出口时区时出现，且不写服务端 process.env', () => {
    const before = process.env.TZ;
    expect(childExtraEnv({}, rt(), 'linux', { nc: () => true }).TZ).toBe('America/Los_Angeles');
    expect(childExtraEnv({}, rt({ exit: null }), 'linux', { nc: () => true })).not.toHaveProperty('TZ');
    expect(childExtraEnv({}, rt({ exit: { ...rt().exit!, timezone: '' } }), 'linux', { nc: () => true })).not.toHaveProperty('TZ');
    expect(process.env.TZ).toBe(before);
  });

  it('JAVA_TOOL_OPTIONS：保留原值、追加一次、白名单含私网通配与域名', () => {
    const once = childExtraEnv({ JAVA_TOOL_OPTIONS: '-Xmx1g' }, rt(), 'linux', { nc: () => true }).JAVA_TOOL_OPTIONS!;
    expect(once.startsWith('-Xmx1g -Dhttp.proxyHost=127.0.0.1 -Dhttp.proxyPort=18080 -Dhttps.proxyHost=127.0.0.1 -Dhttps.proxyPort=18080 -Dhttp.nonProxyHosts=')).toBe(true);
    // 再叠一次（子进程又起子进程）不重复
    const twice = childExtraEnv({ JAVA_TOOL_OPTIONS: once }, rt(), 'linux', { nc: () => true }).JAVA_TOOL_OPTIONS!;
    expect(twice).toBe(once);
    const hosts = /-Dhttp\.nonProxyHosts=(\S+)/.exec(once)![1]!.split('|');
    expect(hosts).toEqual(expect.arrayContaining(['localhost', '127.*', '10.*', '192.168.*', '172.16.*', '172.31.*', '*.local', '*.ts.net']));
    expect(once).not.toMatch(/\s-Dhttp\.nonProxyHosts=\S*\s/); // 白名单里没有空格，JVM 按空白切分不会断开
  });

  it('GIT_SSH_COMMAND：已有不覆盖；找不到 nc / connect.exe 阻断；connect.exe 路径含空格正确引号', () => {
    expect(childExtraEnv({ GIT_SSH_COMMAND: 'ssh -i k' }, rt(), 'linux', { nc: () => true })).not.toHaveProperty('GIT_SSH_COMMAND');
    expect(childExtraEnv({}, rt(), 'linux', { nc: () => false }).GIT_SSH_COMMAND).toContain('exit 1');
    expect(childExtraEnv({}, rt(), 'darwin', { nc: () => true }).GIT_SSH_COMMAND).toBe('ssh -o ProxyCommand="nc -X connect -x 127.0.0.1:18080 %h %p"');
    expect(childExtraEnv({}, rt(), 'win32', { connectExe: () => null }).GIT_SSH_COMMAND).toContain('exit 1');
    expect(gitSshCommand(18080, 'win32', () => 'C:\\Program Files\\Git\\mingw64\\bin\\connect.exe')).toBe(
      `ssh -o ProxyCommand="'C:/Program Files/Git/mingw64/bin/connect.exe' -H 127.0.0.1:18080 %h %p"`,
    );
  });

  it('cidrToJavaHosts / javaNonProxyHosts', () => {
    expect(cidrToJavaHosts('10.0.0.0/8')).toEqual(['10.*']);
    expect(cidrToJavaHosts('192.168.0.0/16')).toEqual(['192.168.*']);
    expect(cidrToJavaHosts('192.168.1.0/24')).toEqual(['192.168.1.*']);
    expect(cidrToJavaHosts('172.16.0.0/12')).toHaveLength(16);
    expect(cidrToJavaHosts('1.2.3.4/32')).toEqual(['1.2.3.4']);
    expect(cidrToJavaHosts('100.64.0.0/10')).toEqual([]); // 展开 64 项，跳过
    expect(cidrToJavaHosts('fe80::/10')).toEqual([]);
    expect(javaNonProxyHosts({ directCidrs: ['10.0.0.0/8'], directDomains: ['.corp', 'host.x'] })).toBe('localhost|127.*|[::1]|10.*|*.corp|host.x');
  });

  it('cleanEnv：off 时与改动前一致（只删 CLAUDE_CODE_* / CLAUDECODE）', () => {
    const base = { PATH: '/bin', CLAUDE_CODE_X: '1', CLAUDECODE: '1', JAVA_TOOL_OPTIONS: '-Xmx1g', HTTPS_PROXY: 'http://u:1' };
    expect(cleanEnv(base)).toEqual({ PATH: '/bin', JAVA_TOOL_OPTIONS: '-Xmx1g', HTTPS_PROXY: 'http://u:1' });
    setProxyRuntime(OFF);
    expect(cleanEnv(base)).toEqual({ PATH: '/bin', JAVA_TOOL_OPTIONS: '-Xmx1g', HTTPS_PROXY: 'http://u:1' });
  });
});

describe('syncCdpOverrides', () => {
  const UA = 'Mozilla/5.0 Chrome/135';
  const run = async (ov: ReturnType<typeof cdpOverrides>, prev = NONE_APPLIED, ua: string | null = UA) => {
    const sent: [string, Record<string, unknown> | undefined][] = [];
    const next = await syncCdpOverrides(async (m, p) => { sent.push([m, p]); }, ov, prev, async () => ua);
    return { sent, next };
  };

  it('从未下发且代理关闭：不发任何命令', async () => {
    expect(cdpOverrides(OFF)).toBeNull();
    expect(await run(null)).toEqual({ sent: [], next: NONE_APPLIED });
  });

  it('全量：时区 + locale + UA(acceptLanguage)', async () => {
    const { sent, next } = await run(cdpOverrides(rt()));
    expect(sent).toEqual([
      ['Emulation.setTimezoneOverride', { timezoneId: 'America/Los_Angeles' }],
      ['Emulation.setLocaleOverride', { locale: 'en-US' }],
      ['Network.setUserAgentOverride', { userAgent: UA, acceptLanguage: 'en-US,en' }],
    ]);
    expect(next).toEqual({ tz: true, locale: true, ua: true });
  });

  it('取不到真实 UA：不发 UA 覆盖', async () => {
    const { sent, next } = await run(cdpOverrides(rt()), NONE_APPLIED, null);
    expect(sent.map((s) => s[0])).toEqual(['Emulation.setTimezoneOverride', 'Emulation.setLocaleOverride']);
    expect(next.ua).toBe(false);
  });

  it('出口未提供语言：只覆盖时区，撤销之前的 locale 与 Accept-Language', async () => {
    const { sent, next } = await run(cdpOverrides(rt({ exit: { ...rt().exit!, acceptLanguage: '' } })), { tz: true, locale: true, ua: true });
    expect(sent).toEqual([
      ['Emulation.setTimezoneOverride', { timezoneId: 'America/Los_Angeles' }],
      ['Emulation.setLocaleOverride', {}],
      ['Network.setUserAgentOverride', { userAgent: UA }],
    ]);
    expect(next).toEqual({ tz: true, locale: false, ua: false });
  });

  it('切 off：清除已下发的项', async () => {
    const { sent, next } = await run(null, { tz: true, locale: true, ua: true });
    expect(sent).toEqual([
      ['Emulation.setTimezoneOverride', { timezoneId: '' }],
      ['Emulation.setLocaleOverride', {}],
      ['Network.setUserAgentOverride', { userAgent: UA }],
    ]);
    expect(next).toEqual(NONE_APPLIED);
  });

  it('下发失败不抛出', async () => {
    const next = await syncCdpOverrides(async () => { throw new Error('No session'); }, cdpOverrides(rt()), NONE_APPLIED, async () => UA);
    expect(next).toEqual({ tz: true, locale: true, ua: true });
  });
});
