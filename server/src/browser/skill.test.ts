import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserInstall } from './install.js';
import { CHROME_ARGS, CHROME_DISABLE_FEATURES, CHROME_SCREEN_INFO, buildChromeArgs, chromeArgs, ensureBrowserPlugin, resolveBrowserLang, skillMarkdown, wrapperScript } from './skill.js';

function findSh(): string | null {
  if (process.platform !== 'win32') return 'sh';
  for (const p of ['C:\\Program Files\\Git\\bin\\sh.exe', 'C:\\Program Files\\Git\\usr\\bin\\sh.exe']) {
    if (fs.existsSync(p)) return p;
  }
  const probe = spawnSync('sh', ['-c', ':'], { encoding: 'utf8' });
  return probe.status === 0 ? 'sh' : null;
}

const SH_PATH = findSh();

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-skill-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** 假的 agent-browser：把参数逐行写进 args.log；eval 时像 --json 输出一样回一个 UA */
function fakeBin(): string {
  const bin = path.join(dir, 'fake-agent-browser');
  fs.writeFileSync(
    bin,
    `#!/bin/sh
printf '%s\\n' "--- AGENT_BROWSER_SKILLS_DIR=\${AGENT_BROWSER_SKILLS_DIR:-}" "$@" >> ${JSON.stringify(path.join(dir, 'args.log'))}
case " $* " in
  *" eval "*) echo '{"success":true,"data":{"result":"Mozilla/5.0 HeadlessChrome/158.0.0.0 Safari/537.36"}}' ;;
  *" get cdp-url "*) [ -n "\${FAKE_NO_CDP:-}" ] || echo '{"success":true,"data":{"cdpUrl":"ws://127.0.0.1:9999/devtools/browser/x"}}' ;;
esac
`,
    { mode: 0o755 },
  );
  return bin;
}

const install = (bin: string | null, skillsDir = path.join(dir, 'skill-data')) =>
  ({ binPath: () => bin, skillsDir: () => skillsDir }) as unknown as BrowserInstall;

function gen(bin: string | null) {
  const pluginDir = path.join(dir, 'plugin');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'profiles.json'), JSON.stringify({ profiles: [{ id: 'default', name: '默认' }, { id: 'deadbeef', name: '测试' }] }));
  ensureBrowserPlugin({ pluginDir, dataDir, install: install(bin), platform: 'darwin' });
  const wrapper = path.join(pluginDir, 'bin', 'cosyee-browser');
  const run = (...args: string[]) =>
    process.platform === 'win32'
      ? spawnSync(SH_PATH ?? 'sh', [wrapper, ...args], { encoding: 'utf8', env: { ...process.env, COSYEE_BROWSER_CALLER: '', FAKE_NO_CDP: '' } })
      : spawnSync(wrapper, args, { encoding: 'utf8', env: { ...process.env, COSYEE_BROWSER_CALLER: '', FAKE_NO_CDP: '' } });
  const calls = () =>
    fs
      .readFileSync(path.join(dir, 'args.log'), 'utf8')
      .split('--- ')
      .filter(Boolean)
      .map((c) => c.trim().split('\n'));
  return { pluginDir, dataDir, wrapper, run, calls };
}

/** 同 gen，但用 sh 显式执行包装脚本（Windows 上不能直接执行 shebang 脚本），可带额外环境变量 */
function genSh(bin: string | null) {
  const g = gen(bin);
  const sh = findSh() ?? 'sh';
  const shRun = (env: Record<string, string>, ...args: string[]) =>
    spawnSync(sh, [g.wrapper, ...args], { encoding: 'utf8', env: { ...process.env, COSYEE_BROWSER_CALLER: '', FAKE_NO_CDP: '', ...env } });
  return { ...g, shRun };
}

describe('cosyee:browser 插件', () => {
  it('生成插件清单、SKILL.md 和可执行的包装脚本，sh 语法正确', () => {
    const { pluginDir, wrapper } = gen(fakeBin());
    expect(JSON.parse(fs.readFileSync(path.join(pluginDir, '.claude-plugin', 'plugin.json'), 'utf8')).name).toBe('cosyee');
    const md = fs.readFileSync(path.join(pluginDir, 'skills', 'browser', 'SKILL.md'), 'utf8');
    expect(md).toMatch(/^---\nname: browser\ndescription: .*⟦内置浏览器元素｜/);
    expect(md).toContain(`'${wrapper}' snapshot -i`);
    expect(md).toContain('skills get core');
    expect(md).toContain('⇧⌘P');
    if (process.platform !== 'win32') {
      expect(fs.statSync(wrapper).mode & 0o777).toBe(0o755);
    }
    if (SH_PATH) execFileSync(SH_PATH, ['-n', wrapper]);
  });

  it('内容没变不重写', () => {
    const { wrapper, pluginDir, dataDir } = gen(fakeBin());
    fs.utimesSync(wrapper, new Date(0), new Date(0));
    ensureBrowserPlugin({ pluginDir, dataDir, install: install(path.join(dir, 'fake-agent-browser')), platform: 'darwin' });
    expect(fs.statSync(wrapper).mtimeMs).toBe(0);
  });

  it('Windows 路径换成正斜杠，快捷键写 Ctrl+Shift+P', () => {
    const s = wrapperScript({ bin: 'C:/Users/a/agent-browser.exe', dataDir: 'C:/Users/a/browser', skillsDir: 'C:/x' });
    expect(s).toContain("BIN='C:/Users/a/agent-browser.exe'");
    expect(skillMarkdown('C:/p/bin/cosyee-browser', 'win32')).toContain('Ctrl+Shift+P');
    const pluginDir = path.join(dir, 'p');
    ensureBrowserPlugin({ pluginDir, dataDir: 'C:\\Users\\a\\browser', install: install('C:\\a\\agent-browser.exe', 'C:\\a\\skill-data'), platform: 'win32' });
    const w = fs.readFileSync(path.join(pluginDir, 'bin', 'cosyee-browser'), 'utf8');
    expect(w).toContain("BIN='C:/a/agent-browser.exe'");
    expect(w).toContain("DATA='C:/Users/a/browser'");
    expect(w).not.toContain('\\a');
  });

  it.skipIf(!SH_PATH)('没装时提示去面板安装', () => {
    const r = gen(null).run('open', 'https://example.com');
    expect(r.status).toBe(3);
    expect(r.stderr).toContain('还没有安装');
  });

  it.skipIf(!SH_PATH)('带上和面板一致的启动参数；首次自动写 UA；--profile 选身份', () => {
    const { run, calls, dataDir } = gen(fakeBin());
    expect(run('get', 'url').status).toBe(0);
    expect(fs.readFileSync(path.join(dataDir, 'ua.txt'), 'utf8')).toBe('Mozilla/5.0 Chrome/158.0.0.0 Safari/537.36\n');
    const [boot, first] = calls();
    expect(boot).toEqual(['AGENT_BROWSER_SKILLS_DIR=', '--json', '--namespace', 'cosyee', '--session', 'cosyee', '--profile', `${dataDir}/profile`, '--idle-timeout', '1h', '--args', CHROME_ARGS, 'eval', 'navigator.userAgent']);
    expect(first).toEqual(['AGENT_BROWSER_SKILLS_DIR=', '--namespace', 'cosyee', '--session', 'cosyee', '--profile', `${dataDir}/profile`, '--idle-timeout', '1h', '--args', chromeArgs('Mozilla/5.0 Chrome/158.0.0.0 Safari/537.36'), '--input-mode', 'human', 'get', 'url']);
    expect(run('--profile', 'deadbeef', 'hover', '#a b').status).toBe(0);
    expect(run('--profile=deadbeef', 'get', 'url').status).toBe(0);
    const c = calls();
    expect(c[2]!.slice(1, 11)).toEqual(['--namespace', 'cosyee', '--session', 'cosyee-deadbeef', '--profile', `${dataDir}/profiles/deadbeef`, '--idle-timeout', '1h', '--args', chromeArgs('Mozilla/5.0 Chrome/158.0.0.0 Safari/537.36')]);
    expect(c[2]!.slice(-2)).toEqual(['hover', '#a b']);
    expect(c[3]!.slice(-2)).toEqual(['get', 'url']);
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(dataDir, 'profiles', 'deadbeef')).mode & 0o777).toBe(0o700);
    }
  });

  it.skipIf(!SH_PATH)('有官方文档时设 AGENT_BROWSER_SKILLS_DIR；skills 直接转给程序', () => {
    fs.mkdirSync(path.join(dir, 'skill-data', 'core'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'skill-data', 'core', 'SKILL.md'), '# core');
    const { run, calls } = gen(fakeBin());
    expect(run('skills', 'get', 'core').status).toBe(0);
    expect(calls()[0]).toEqual([`AGENT_BROWSER_SKILLS_DIR=${path.join(dir, 'skill-data')}`, 'skills', 'get', 'core']);
  });

  it.skipIf(!SH_PATH)('拒绝：未知身份、关闭、安装、自带启动参数', () => {
    const { run } = gen(fakeBin());
    for (const [args, text] of [
      [['--profile', '12345678', 'get', 'url'], '没有这个身份：12345678（'],
      [['--profile', '../x', 'get', 'url'], '没有这个身份'],
      [['close'], '不要关闭'],
      [['quit'], '不要关闭'],
      [['install'], '由本应用管理'],
      [['open', 'x', '--session', 's'], '不要带 --session：'],
      [['open', 'x', '--cdp=9222'], '不要带 --cdp=9222：'],
      [['open', 'x', '--headed'], '不要带 --headed：'],
      [['open', 'x', '--args', '--no-sandbox'], '不要带 --args：'],
    ] as const) {
      const r = run(...args);
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.stderr).toContain(text);
    }
    expect(fs.existsSync(path.join(dir, 'args.log'))).toBe(false);
    const u = run();
    expect(u.stdout).toContain('cosyee-browser profiles');
    expect(u.stdout).not.toContain('BIN=');
    expect(JSON.parse(run('profiles').stdout).profiles).toHaveLength(2);
  });

  it.skipIf(!SH_PATH)('身份在登录窗口里时不启动浏览器（退出码 4），其他身份照常', () => {
    const { run, dataDir } = gen(fakeBin());
    fs.mkdirSync(path.join(dataDir, 'profile'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'profile', 'CosyeeWindow'), '1\n');
    const r = run('get', 'url');
    expect(r.status).toBe(4);
    expect(r.stderr).toContain('独立的 Chrome 窗口');
    expect(fs.existsSync(path.join(dir, 'args.log'))).toBe(false);
    expect(run('--profile', 'deadbeef', 'get', 'url').status).toBe(0);
  });

  it('委派子代理（COSYEE_BROWSER_CALLER）：独立会话附着主会话的 Chrome、--pin-tab，不带启动参数，并登记子会话', () => {
    const { shRun, calls, dataDir } = genSh(fakeBin());
    expect(shRun({}, 'get', 'url').status).toBe(0); // 先让主会话写好 ua.txt
    fs.rmSync(path.join(dir, 'args.log'));
    expect(shRun({ COSYEE_BROWSER_CALLER: 'job_A-1' }, 'get', 'title').status).toBe(0);
    expect(shRun({ COSYEE_BROWSER_CALLER: 'job_A-1' }, '--profile', 'deadbeef', 'get', 'title').status).toBe(0);
    const c = calls();
    const cdp = 'ws://127.0.0.1:9999/devtools/browser/x';
    // 默认身份：先问主会话的 cdp 地址（浏览器在跑，不再拉起），再用独立会话附着
    expect(c).toHaveLength(4);
    expect(c[0]).toEqual(['AGENT_BROWSER_SKILLS_DIR=', '--json', '--namespace', 'cosyee', '--session', 'cosyee', 'get', 'cdp-url']);
    expect(c[1]).toEqual(['AGENT_BROWSER_SKILLS_DIR=', '--namespace', 'cosyee', '--session', 'cosyee-c-job_A-1', '--cdp', cdp, '--pin-tab', '--idle-timeout', '1h', '--input-mode', 'human', 'get', 'title']);
    expect(c[1]!.join(' ')).not.toMatch(/--profile|--args|--user-agent/);
    // 非默认身份：会话名带身份前缀
    expect(c[2]!.slice(0, 7)).toEqual(['AGENT_BROWSER_SKILLS_DIR=', '--json', '--namespace', 'cosyee', '--session', 'cosyee-deadbeef', 'get']);
    expect(c[3]!.slice(1, 8)).toEqual(['--namespace', 'cosyee', '--session', 'cosyee-deadbeef-c-job_A-1', '--cdp', cdp, '--pin-tab']);
    expect(fs.existsSync(path.join(dataDir, 'callers', 'cosyee-c-job_A-1'))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'callers', 'cosyee-deadbeef-c-job_A-1'))).toBe(true);
  });

  it('委派子代理：主会话浏览器没启动时先按面板的启动参数拉起；拿不到 cdp 地址就报错，不回退到共享会话', () => {
    const { shRun, calls, dataDir } = genSh(fakeBin());
    const r = shRun({ COSYEE_BROWSER_CALLER: 'x'.repeat(40) + '!/..', FAKE_NO_CDP: '1' }, 'open', 'https://example.com');
    // 默认身份没有 DevToolsActivePort：报错
    expect(r.status).toBe(5);
    expect(r.stderr).toContain('拿不到内置浏览器的调试地址');
    const all = calls().map((c) => c.join(' '));
    expect(all.some((l) => /--session cosyee --profile .* tab list$/.test(l))).toBe(true); // 拉起主会话
    expect(all.some((l) => l.includes('--pin-tab'))).toBe(false);
    expect(all.every((l) => !/ open /.test(l))).toBe(true);
    // 守护进程卡住但 Chrome 活着：从 profile 的 DevToolsActivePort 拼出调试地址，照常开独立的子会话
    fs.mkdirSync(path.join(dataDir, 'profile'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'profile', 'DevToolsActivePort'), '62086\n/devtools/browser/0b7946e4-acd8-4567-aa12-fa5c2b0d2782\n');
    const ok = shRun({ COSYEE_BROWSER_CALLER: 'job1', FAKE_NO_CDP: '1' }, 'get', 'title');
    expect(ok.status).toBe(0);
    const attach = calls().map((c) => c.join(' ')).filter((l) => l.includes('--pin-tab'));
    expect(attach.some((l) => l.includes('--cdp ws://127.0.0.1:62086/devtools/browser/0b7946e4-acd8-4567-aa12-fa5c2b0d2782'))).toBe(true);
  });

  it('委派子代理：profiles / skills / close 等命令不碰浏览器，也不开子会话；调用方 id 被净化截断', () => {
    const { shRun, calls, dataDir } = genSh(fakeBin());
    const env = { COSYEE_BROWSER_CALLER: 'a'.repeat(30) + '$(x)' };
    expect(shRun(env, 'profiles').status).toBe(0);
    expect(shRun(env, 'close').status).toBe(2);
    expect(shRun(env, 'skills', 'get', 'core').status).toBe(0);
    expect(fs.existsSync(path.join(dataDir, 'callers'))).toBe(false);
    expect(shRun(env, 'get', 'title').status).toBe(0);
    const sessions = calls().flatMap((c) => (c.includes('--pin-tab') ? [c[c.indexOf('--session') + 1]] : []));
    expect(sessions).toEqual([`cosyee-c-${'a'.repeat(24)}`]);
  });

  it('没有 COSYEE_BROWSER_CALLER（主会话）：行为不变，不附着、不登记', () => {
    const { shRun, calls, dataDir } = genSh(fakeBin());
    expect(shRun({}, 'get', 'url').status).toBe(0);
    expect(calls().flat().some((a) => a === '--pin-tab' || a === '--cdp')).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'callers'))).toBe(false);
  });

  it('拟人输入：click / fill / type / press 的简单形式改成一次 batch，失败退回原命令，带选项或 COSYEE_BROWSER_INPUT=fast 原样转发', () => {
    const g = genSh(fakeBin());
    // 换成会回应 batch 的假程序：记下 stdin 里的操作序列，FAKE_BATCH=ok 时每步都成功，fill 预备回报「原来有内容」
    const bin = path.join(dir, 'fake-agent-browser');
    fs.appendFileSync(
      bin,
      `case " $* " in
  *" batch "*) cat >> ${JSON.stringify(path.join(dir, 'batch.log'))}; echo >> ${JSON.stringify(path.join(dir, 'batch.log'))}
    if [ -n "\${FAKE_BATCH:-}" ]; then i=0; while [ $i -lt 400 ]; do printf '{"success":true}'; i=$((i+1)); done; echo '{"result":"cosyee-ok:1"}'; fi ;;
esac
`,
    );
    const plans = () => fs.readFileSync(path.join(dir, 'batch.log'), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as string[][]);
    const ok = { FAKE_BATCH: '1' };
    expect(g.shRun({}, 'get', 'url').status).toBe(0); // 先写好 ua.txt
    fs.rmSync(path.join(dir, 'args.log'));

    const r1 = g.shRun(ok, 'click', '#a "b"');
    expect(r1.status).toBe(0);
    expect(r1.stdout).toContain('✓ Done');
    const click = plans()[0]!;
    expect(click[0]).toEqual(['hover', '#a "b"']);
    expect(click.filter((s) => s[0] === 'mouse').map((s) => s[1])).toEqual(['down', 'up']);
    expect(click.every((s) => s[0] !== 'wait' || /^\d+$/.test(s[1]!))).toBe(true);
    const batchCall = g.calls().at(-1)!;
    expect(batchCall.slice(-5)).toEqual(['--input-mode', 'human', '--json', 'batch', '--bail']);
    expect(g.calls().some((c) => c.at(-2) === 'click')).toBe(false);

    expect(g.shRun(ok, 'fill', '@e1', '--', 'a 中文').status).toBe(0);
    const [prep, keys] = plans().slice(1);
    expect(prep!.at(-1)![0]).toBe('eval');
    expect(prep!.at(-1)![1]).toContain('e.select()');
    const steps = keys!.filter((s) => s[0] !== 'wait');
    expect(steps.slice(0, 2)).toEqual([['keydown', '--', 'Backspace'], ['keyup', '--', 'Backspace']]);
    expect(steps.filter((s) => s[0] === 'keydown').map((s) => s[2])).toEqual(['Backspace', 'a', ' ']);
    expect(steps.filter((s) => s[0] === 'keyboard').map((s) => s[3]).join('')).toBe('中文');

    expect(g.shRun(ok, 'press', 'Enter').status).toBe(0);
    expect(plans().at(-1)!.filter((s) => s[0] !== 'wait')).toEqual([['keydown', '--', 'Enter'], ['keyup', '--', 'Enter']]);

    // batch 没有任何一步成功（比如找不到元素）：交给原生命令给出报错
    fs.rmSync(path.join(dir, 'args.log'));
    g.shRun({}, 'click', '@e9');
    expect(g.calls().at(-1)!.slice(-2)).toEqual(['click', '@e9']);
    g.shRun({}, 'fill', '@e9', 'x');
    expect(g.calls().at(-1)!.slice(-3)).toEqual(['fill', '@e9', 'x']);

    // 带选项、组合键或显式关闭：原样转发，不走 batch
    fs.rmSync(path.join(dir, 'args.log'));
    g.shRun(ok, 'click', '--new-tab', '@e1');
    g.shRun(ok, 'press', 'Control+a');
    g.shRun(ok, 'type', '@e1', '--delay', '10', '--', 'x');
    g.shRun({ ...ok, COSYEE_BROWSER_INPUT: 'fast' }, 'fill', '@e1', 'x');
    expect(g.calls().map((c) => c.slice(c.indexOf('human') + 1))).toEqual([
      ['click', '--new-tab', '@e1'],
      ['press', 'Control+a'],
      ['type', '@e1', '--delay', '10', '--', 'x'],
      ['fill', '@e1', 'x'],
    ]);
  });

  it('CHROME_ARGS / chromeArgs：反自动化参数、系统语言解析与 UA 拼接和包装脚本一致', () => {
    expect(resolveBrowserLang({ locale: 'zh-Hans-CN', env: {}, platform: 'darwin' })).toEqual({ lang: 'zh-CN', acceptLang: 'zh-CN,zh' });
    expect(resolveBrowserLang({ locale: 'zh-TW', env: {}, platform: 'darwin' })).toEqual({ lang: 'zh-TW', acceptLang: 'zh-TW,zh' });
    expect(resolveBrowserLang({ locale: 'en-US', env: { LANG: 'zh_CN.UTF-8' }, platform: 'linux' })).toEqual({ lang: 'zh-CN', acceptLang: 'zh-CN,zh' });
    expect(resolveBrowserLang({ locale: 'en-US', env: {}, platform: 'darwin' })).toEqual({ lang: 'en-US', acceptLang: 'en-US,en' });
    expect(resolveBrowserLang({ env: {}, platform: 'win32', winLocale: () => 'zh-CN' })).toEqual({ lang: 'zh-CN', acceptLang: 'zh-CN,zh' });

    const built = buildChromeArgs({ lang: 'zh-CN', acceptLang: 'zh-CN,zh' });
    expect(built).toBe([
      CHROME_DISABLE_FEATURES,
      '--disable-blink-features=AutomationControlled',
      '--lang=zh-CN',
      '--accept-lang=zh-CN,zh',
      CHROME_SCREEN_INFO,
    ].join(','));

    const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
    expect(chromeArgs(null)).toBe(CHROME_ARGS);
    expect(chromeArgs(ua)).toBe(`${CHROME_ARGS},--user-agent=${ua}`);

    const script = wrapperScript({ bin: '/b/ab', dataDir: '/d', skillsDir: '/s' });
    expect(script).toContain('RUN_ARGS="$ARGS,--user-agent=$UA"');
    expect(script).toContain('--args "$RUN_ARGS" --input-mode human "$@"');
    expect(script).not.toContain('--args "$ARGS" --user-agent "$UA"');
  });

  it('SKILL.md 指向 social skill 与 references 读取条件，且不含品牌名', () => {
    const md = skillMarkdown('/tmp/cosyee-browser', 'darwin');
    expect(md).toContain('social skill');
    expect(md).toContain('references/grab.md');
    expect(md).toContain('references/scripting.md');
    expect(md).toContain('⟦内置浏览器元素｜');
    expect(md).not.toContain('references/social.md');
    expect(md).not.toMatch(/Cosyee/);
  });

  it('sites 与 sites block 子命令：鉴权、profile 传递、JSON 转义与错误提示', async () => {
    const sh = findSh();
    if (!sh) return;
    const pluginDir = path.join(dir, 'plugin-sites');
    const dataDir = path.join(dir, 'data-sites');
    fs.mkdirSync(dataDir, { recursive: true });
    ensureBrowserPlugin({ pluginDir, dataDir, install: install(fakeBin()), platform: process.platform });
    const wrapper = path.join(pluginDir, 'bin', 'cosyee-browser');
    execFileSync(sh, ['-n', wrapper]);

    const runSh = (args: string[], env: NodeJS.ProcessEnv = process.env) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(sh, [wrapper, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (d: string) => { stdout += d; });
        child.stderr.on('data', (d: string) => { stderr += d; });
        child.on('error', reject);
        child.on('close', (status) => resolve({ status, stdout, stderr }));
      });

    // 无参数打印用法包含 sites 且不含 BIN=
    const usage = await runSh([]);
    expect(usage.status).toBe(2);
    expect(usage.stdout).toContain('cosyee-browser [--profile <身份 id>] sites');
    expect(usage.stdout).toContain('cosyee-browser sites block');
    expect(usage.stdout).not.toContain('BIN=');

    // 缺少环境变量且无 agent-api.json 报错 exit 2
    const emptyHome = path.join(dir, 'empty-home');
    fs.mkdirSync(emptyHome, { recursive: true });
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env, HOME: emptyHome, USERPROFILE: emptyHome };
    delete cleanEnv.COSYEE_API_URL;
    delete cleanEnv.COSYEE_AGENT_TOKEN;
    const noEnv = await runSh(['sites'], cleanEnv);
    expect(noEnv.status).toBe(2);
    expect(noEnv.stderr).toContain('未找到本机服务（agent-api.json）');

    // 缺少 curl 报错 exit 2（在已启动的 shell 内清空 PATH，避免 Git Bash 启动时自动补回 /usr/bin）
    const noCurl = spawnSync(sh, ['-c', 'W="$1"; PATH=/nonexistent; set -- sites; . "$W"', '_', wrapper], {
      encoding: 'utf8',
      env: {
        ...process.env,
        COSYEE_API_URL: 'http://127.0.0.1:1',
        COSYEE_AGENT_TOKEN: 'tok',
      },
    });
    expect(noCurl.status).toBe(2);
    expect(noCurl.stderr).toContain('curl');

    // 启动本地模拟 HTTP 服务测试真实 curl 请求
    const received: Array<{ method: string; url: string; token: string | undefined; body: string }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        received.push({
          method: req.method ?? '',
          url: req.url ?? '',
          token: typeof req.headers['x-cosyee-agent-token'] === 'string' ? req.headers['x-cosyee-agent-token'] : undefined,
          body,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, echo: { url: req.url, body: body ? JSON.parse(body) : null } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const apiEnv = {
      ...process.env,
      COSYEE_API_URL: `http://127.0.0.1:${port}/`,
      COSYEE_AGENT_TOKEN: 'secret-agent-tok',
    };

    try {
      // GET sites（默认身份）
      const r1 = await runSh(['sites'], apiEnv);
      expect(r1.status, r1.stderr).toBe(0);
      expect(JSON.parse(r1.stdout)).toMatchObject({ ok: true });
      expect(received[0]).toEqual({
        method: 'GET',
        url: '/api/browser/agent/sites?profile=default',
        token: 'secret-agent-tok',
        body: '',
      });

      // GET --profile deadbeef sites
      const r2 = await runSh(['--profile', 'deadbeef', 'sites'], apiEnv);
      expect(r2.status, r2.stderr).toBe(0);
      expect(received[1]).toMatchObject({
        method: 'GET',
        url: '/api/browser/agent/sites?profile=deadbeef',
        token: 'secret-agent-tok',
      });

      // POST sites block：原因含双引号、反斜杠与多词空格，JSON 转义必须合法
      const r3 = await runSh(['sites', 'block', 'xiaohongshu', '触发', '"滑块验证码"', '路径\\test'], apiEnv);
      expect(r3.status, r3.stderr).toBe(0);
      expect(received[2]).toMatchObject({
        method: 'POST',
        url: '/api/browser/agent/sites/block',
        token: 'secret-agent-tok',
      });
      expect(JSON.parse(received[2]!.body)).toEqual({
        platform: 'xiaohongshu',
        reason: '触发 "滑块验证码" 路径\\test',
      });

      // POST sites block 缺参数报 exit 2
      const r4 = await runSh(['sites', 'block', 'bilibili'], apiEnv);
      expect(r4.status).toBe(2);
      expect(r4.stderr).toContain('原因');

      // env 缺失 + agent-api.json 存在：从 HOME/.cosyee/agent-api.json 取到 url 与 token
      const fileHome = path.join(dir, 'file-home');
      fs.mkdirSync(path.join(fileHome, '.cosyee'), { recursive: true });
      fs.writeFileSync(
        path.join(fileHome, '.cosyee', 'agent-api.json'),
        JSON.stringify({ url: `http://127.0.0.1:${port}`, token: 'file-agent-tok', pid: process.pid }),
      );
      const fromHomeEnv: NodeJS.ProcessEnv = { ...process.env, HOME: fileHome, USERPROFILE: emptyHome };
      delete fromHomeEnv.COSYEE_API_URL;
      delete fromHomeEnv.COSYEE_AGENT_TOKEN;
      const r5 = await runSh(['sites'], fromHomeEnv);
      expect(r5.status, r5.stderr).toBe(0);
      expect(received[3]).toEqual({
        method: 'GET',
        url: '/api/browser/agent/sites?profile=default',
        token: 'file-agent-tok',
        body: '',
      });

      // HOME 下无 agent-api.json 时回退到 USERPROFILE（含 Windows 反斜杠路径）
      const fromUserProfileEnv: NodeJS.ProcessEnv = { ...process.env, HOME: emptyHome, USERPROFILE: fileHome };
      delete fromUserProfileEnv.COSYEE_API_URL;
      delete fromUserProfileEnv.COSYEE_AGENT_TOKEN;
      const r6 = await runSh(['sites'], fromUserProfileEnv);
      expect(r6.status, r6.stderr).toBe(0);
      expect(received[4]).toMatchObject({
        method: 'GET',
        url: '/api/browser/agent/sites?profile=default',
        token: 'file-agent-tok',
      });

      // 环境变量优先于 agent-api.json
      const overrideEnv: NodeJS.ProcessEnv = {
        ...fromHomeEnv,
        COSYEE_API_URL: `http://127.0.0.1:${port}`,
        COSYEE_AGENT_TOKEN: 'env-wins-tok',
      };
      const r7 = await runSh(['sites'], overrideEnv);
      expect(r7.status, r7.stderr).toBe(0);
      expect(received[5]).toMatchObject({
        method: 'GET',
        url: '/api/browser/agent/sites?profile=default',
        token: 'env-wins-tok',
      });

      // HOME/USERPROFILE 指向别处时，通过 COSYEE_AGENT_API_FILE 找到 agent-api.json
      const isolatedApiFile = path.join(dir, 'isolated-data', 'agent-api.json');
      fs.mkdirSync(path.dirname(isolatedApiFile), { recursive: true });
      fs.writeFileSync(
        isolatedApiFile,
        JSON.stringify({ url: `http://127.0.0.1:${port}`, token: 'explicit-file-tok', pid: process.pid }),
      );
      const explicitPluginDir = path.join(dir, 'plugin-explicit');
      ensureBrowserPlugin({
        pluginDir: explicitPluginDir,
        dataDir,
        install: install(fakeBin()),
        platform: process.platform,
        agentApiFile: isolatedApiFile,
      });
      const explicitWrapper = path.join(explicitPluginDir, 'bin', 'cosyee-browser');
      const runExplicitSh = (args: string[], env: NodeJS.ProcessEnv) =>
        new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
          const child = spawn(sh, [explicitWrapper, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
          let stdout = '';
          let stderr = '';
          child.stdout.setEncoding('utf8');
          child.stderr.setEncoding('utf8');
          child.stdout.on('data', (d: string) => { stdout += d; });
          child.stderr.on('data', (d: string) => { stderr += d; });
          child.on('error', reject);
          child.on('close', (status) => resolve({ status, stdout, stderr }));
        });
      const r8 = await runExplicitSh(['sites'], { ...cleanEnv, COSYEE_HOME: '' });
      expect(r8.status, r8.stderr).toBe(0);
      expect(received[6]).toMatchObject({
        method: 'GET',
        url: '/api/browser/agent/sites?profile=default',
        token: 'explicit-file-tok',
      });

      // 环境变量令牌过期返回 403 时，自动用 COSYEE_AGENT_API_FILE 里的新令牌重试一次成功
      const authTokens: string[] = [];
      const authServer = http.createServer((req, res) => {
        const tok = String(req.headers['x-cosyee-agent-token'] || '');
        authTokens.push(tok);
        res.setHeader('content-type', 'application/json');
        if (tok !== 'fresh-browser-tok') {
          res.statusCode = 403;
          res.end(JSON.stringify({ error: '缺少或错误的代理访问令牌' }));
          return;
        }
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true }));
      });
      await new Promise<void>((resolve) => authServer.listen(0, '127.0.0.1', resolve));
      const authPort = (authServer.address() as { port: number }).port;
      try {
        fs.writeFileSync(
          isolatedApiFile,
          JSON.stringify({ url: `http://127.0.0.1:${authPort}`, token: 'fresh-browser-tok', pid: process.pid }),
        );
        const r9 = await runExplicitSh(['sites'], {
          ...cleanEnv,
          COSYEE_HOME: '',
          COSYEE_API_URL: `http://127.0.0.1:${authPort}`,
          COSYEE_AGENT_TOKEN: 'stale-browser-tok',
        });
        expect(r9.status, r9.stderr).toBe(0);
        expect(JSON.parse(r9.stdout)).toEqual({ ok: true });
        expect(authTokens).toEqual(['stale-browser-tok', 'fresh-browser-tok']);
      } finally {
        await new Promise<void>((resolve) => authServer.close(() => resolve()));
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 20_000);

  it('agentHome：只在调用 $BIN 时临时设置 HOME/USERPROFILE，不全局导出也不破坏 sites 分支', async () => {
    const script = wrapperScript({
      bin: 'C:/Users/real/agent-browser.exe',
      dataDir: 'C:/Users/real/browser',
      skillsDir: 'C:/Users/real/skills',
      agentHome: "C:/Users/real's home",
    });
    expect(script).toContain(`AB_HOME='C:/Users/real'\\''s home'`);
    expect(script).not.toMatch(/^\s*export\s+(?:HOME|USERPROFILE)=/m);
    // 所有调用 "$BIN" 的命令行都必须带 HOME="$AB_HOME" USERPROFILE="$AB_HOME"
    const binInvokeLines = script
      .split('\n')
      .filter((line) => line.includes('"$BIN"') && !line.includes('if [ -z "$BIN"'));
    expect(binInvokeLines.length).toBe(6);
    for (const line of binInvokeLines) {
      expect(line).toContain('HOME="$AB_HOME" USERPROFILE="$AB_HOME"');
    }

    // ensureBrowserPlugin 在 Windows 下将 agentHome 反斜杠转为正斜杠
    const winPlugin = path.join(dir, 'win-home-plugin');
    ensureBrowserPlugin({
      pluginDir: winPlugin,
      dataDir: 'C:\\Users\\real\\browser',
      install: install('C:\\Users\\real\\agent-browser.exe', 'C:\\Users\\real\\skills'),
      agentHome: 'C:\\Users\\real',
      platform: 'win32',
    });
    const winWrapper = fs.readFileSync(path.join(winPlugin, 'bin', 'cosyee-browser'), 'utf8');
    expect(winWrapper).toContain("AB_HOME='C:/Users/real'");

    // 真实 sh 执行验证：外部 HOME/USERPROFILE 被账号隔离改写后，$BIN 收到 canonical home，sites 仍读外部 HOME
    const sh = findSh();
    if (!sh) return;
    const pluginDir = path.join(dir, 'plugin-home');
    const dataDir = path.join(dir, 'data-home');
    const canonicalHome = path.join(dir, 'canonical-home');
    const isolatedHome = path.join(dir, 'isolated-home');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(canonicalHome, { recursive: true });
    fs.mkdirSync(path.join(isolatedHome, '.cosyee'), { recursive: true });
    const envLog = path.join(dir, 'env.log');
    const fakeEnvBin = path.join(dir, 'fake-ab-env');
    const toPosix = (p: string) => (process.platform === 'win32' ? p.replace(/\\/g, '/') : p);
    fs.writeFileSync(
      fakeEnvBin,
      `#!/bin/sh
printf 'HOME=%s USERPROFILE=%s ARGS=%s\\n' "$HOME" "$USERPROFILE" "$*" >> '${toPosix(envLog)}'
case " $* " in
  *" eval "*) echo '{"success":true,"data":{"result":"Mozilla/5.0 HeadlessChrome/158.0.0.0 Safari/537.36"}}' ;;
  *" get cdp-url "*) [ -n "\${FAKE_NO_CDP:-}" ] || echo '{"success":true,"data":{"cdpUrl":"ws://127.0.0.1:9999/devtools/browser/x"}}' ;;
esac
`,
      { mode: 0o755 },
    );
    ensureBrowserPlugin({
      pluginDir,
      dataDir,
      install: install(fakeEnvBin),
      agentHome: canonicalHome,
      agentApiFile: null,
      platform: process.platform,
    });
    const wrapper = path.join(pluginDir, 'bin', 'cosyee-browser');
    execFileSync(sh, ['-n', wrapper]);

    const isolatedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: toPosix(isolatedHome),
      USERPROFILE: toPosix(isolatedHome),
    };
    delete isolatedEnv.COSYEE_API_URL;
    delete isolatedEnv.COSYEE_AGENT_TOKEN;
    delete isolatedEnv.COSYEE_AGENT_API_FILE;
    delete isolatedEnv.COSYEE_HOME;
    delete isolatedEnv.COSYEE_BROWSER_CALLER;

    const r1 = spawnSync(sh, [wrapper, 'skills', 'get', 'core'], { encoding: 'utf8', env: isolatedEnv });
    expect(r1.status).toBe(0);
    const r2 = spawnSync(sh, [wrapper, 'get', 'url'], { encoding: 'utf8', env: isolatedEnv });
    expect(r2.status).toBe(0);

    const expectedHome = toPosix(canonicalHome);
    const lines = fs.readFileSync(envLog, 'utf8').trim().split('\n');
    expect(lines.length).toBe(3); // skills + 首次 eval UA + get url
    for (const line of lines) {
      expect(line).toContain(`HOME=${expectedHome} `);
      expect(line).toContain(`USERPROFILE=${expectedHome} `);
    }
  });
});

describe('官方 skill 文档下载', () => {
  const tree = {
    tree: [
      { path: 'skill-data/core/SKILL.md', type: 'blob', size: 10 },
      { path: 'skill-data/core/references/commands.md', type: 'blob', size: 10 },
      { path: 'skill-data/core', type: 'tree' },
      { path: 'skill-data/../evil/x.md', type: 'blob', size: 1 },
      { path: 'skill-data/big/SKILL.md', type: 'blob', size: 10 * 1024 * 1024 },
      { path: 'src/main.rs', type: 'blob', size: 1 },
    ],
  };
  const make = (fetchFn: typeof fetch, version = '0.44.0') => {
    const root = path.join(dir, 'ab');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'agent-browser'), '', { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({ version }));
    return new BrowserInstall({ rootDir: () => root, env: () => ({}), platform: 'darwin', fetch: fetchFn });
  };
  const okFetch = () =>
    vi.fn<typeof fetch>(async (u) => {
      const url = String(u);
      if (url.startsWith('https://api.github.com/')) return new Response(JSON.stringify(tree));
      return new Response(`内容 ${url.split('/v0.44.0/')[1]}`);
    });

  it('只下载 skill-data 下安全的路径，记下版本；版本一致不再下载', async () => {
    const f = okFetch();
    const b = make(f);
    await b.ensureSkills();
    const sd = b.skillsDir();
    expect(f.mock.calls[0]![0]).toBe('https://api.github.com/repos/vercel-labs/agent-browser/git/trees/v0.44.0?recursive=1');
    expect(fs.readFileSync(path.join(sd, 'core', 'SKILL.md'), 'utf8')).toBe('内容 skill-data/core/SKILL.md');
    expect(fs.readFileSync(path.join(sd, 'core', 'references', 'commands.md'), 'utf8')).toBe('内容 skill-data/core/references/commands.md');
    expect(fs.readFileSync(path.join(sd, '.version'), 'utf8')).toBe('0.44.0\n');
    expect(fs.existsSync(path.join(sd, 'big'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'ab', 'evil'))).toBe(false);
    expect(f.mock.calls).toHaveLength(3);
    expect(fs.readdirSync(path.join(dir, 'ab')).filter((n) => n.startsWith('.skill-data-'))).toEqual([]);
    await b.ensureSkills();
    expect(f.mock.calls).toHaveLength(3);
  });

  it('失败只记日志、不抛错，旧文档保留；没装或自定义程序时不下载', async () => {
    const f = vi.fn<typeof fetch>(async () => new Response('x', { status: 500 }));
    const b = make(f);
    fs.mkdirSync(path.join(b.skillsDir(), 'core'), { recursive: true });
    fs.writeFileSync(path.join(b.skillsDir(), 'core', 'SKILL.md'), '旧');
    await expect(b.ensureSkills()).resolves.toBeUndefined();
    expect(b.logs.read().lines.join('\n')).toContain('官方 skill 文档下载失败');
    expect(fs.readFileSync(path.join(b.skillsDir(), 'core', 'SKILL.md'), 'utf8')).toBe('旧');

    const g = okFetch();
    await new BrowserInstall({ rootDir: () => path.join(dir, 'none'), env: () => ({}), fetch: g }).ensureSkills();
    await new BrowserInstall({ rootDir: () => path.join(dir, 'ab'), env: () => ({ COSYEE_AGENT_BROWSER: '/x' }), fetch: g }).ensureSkills();
    expect(g).not.toHaveBeenCalled();
  });
});
