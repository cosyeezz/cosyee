import { agentApiCliHelperSource } from '../agentApiCli.js';
import type { WrapperPaths } from './skill.js';

/** 与旧 sh 入口共用安装路径、焦点检查和信封协议。 */
export function browserCliSource(paths: WrapperPaths, fill: string, type: string): string {
  return String.raw`#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

${agentApiCliHelperSource(paths.agentApiFile)}
const { bin, dataDir, skillsDir, agentHome, envelope } = ${JSON.stringify(paths)};
const focus = ${JSON.stringify({ fill, type })};
const env = process.env;
const argv = process.argv.slice(2);
const caller = (env.COSYEE_BROWSER_CALLER || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);

function fail(message, code = 2) {
  console.error(message);
  process.exit(code);
}

function run(file, args, options = {}) {
  const result = spawnSync(file, args, { stdio: 'inherit', windowsHide: true, encoding: 'utf8', ...options });
  if (result.error) console.error(result.error.message);
  return result;
}

// 仅在外层执行信封钩子。内层 stdout 直接继承，stderr 回放后交给 post。
function withEnvelope(cmd) {
  if (!envelope || env.COSYEE_ENV_INNER || !fs.existsSync(envelope.script)) return;
  const hook = (args, opts) => run(process.execPath, [envelope.script, ...args], opts);
  if (cmd === 'notes' || cmd === 'note') {
    if (cmd !== argv[0]) fail('notes / note 不带 --profile');
    process.exit(hook(argv).status ?? 1);
  }
  if (!cmd || ['-h','--help','profiles','who','sites','tabs','skills','close','quit','exit','install','upgrade'].includes(cmd)) return;
  const pre = hook(['pre', '--', ...argv], { stdio: ['ignore', 'pipe', 'inherit'] });
  if (pre.status === 6) process.exit(6);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-browser-'));
  const err = path.join(dir, 'stderr');
  let rc = 1;
  try {
    const fd = fs.openSync(err, 'w');
    try {
      rc = run(process.execPath, [process.argv[1], ...argv], {
        env: { ...env, COSYEE_ENV_INNER: '1' }, stdio: ['inherit', 'inherit', fd],
      }).status ?? 1;
    } finally {
      fs.closeSync(fd);
    }
    fs.writeSync(2, fs.readFileSync(err));
    hook(['post', '--rc', String(rc), '--t0', pre.stdout?.trim() || '', '--err', err, '--', ...argv]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  process.exit(rc);
}

async function api(route, query, body) {
  const hint = route === 'profiles/resolve' && query.hint === '1';
  const auth = loadAgentApi();
  if (hint && (!auth.apiUrl || !auth.token)) return;
  if (!auth.apiUrl || !auth.token) fail('未找到本机服务（agent-api.json），也未设置 COSYEE_API_URL / COSYEE_AGENT_TOKEN。');
  const suffix = (route === 'handoff' ? '/api/browser/' : '/api/browser/agent/') + route + (query ? '?' + new URLSearchParams(query) : '');
  const request = ({ apiUrl, token }) => fetch(apiUrl + suffix, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-cosyee-agent-token': token, ...(body && { 'content-type': 'application/json' }) },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(hint ? 400 : route === 'vm' ? 1500000 : 60000),
  });
  let response, text;
  try {
    const progress = route === 'vm' ? setTimeout(() => console.error('正在等待虚拟机浏览器，首次安装运行环境可能需要几分钟。'), 3000) : undefined;
    response = await request(auth).finally(() => clearTimeout(progress));
    if (!hint && [401, 403].includes(response.status)) {
      const fresh = resolveRetryAgentApi(auth);
      if (fresh) {
        await response.body?.cancel();
        response = await request(fresh);
      }
    }
    text = await response.text();
    if (hint) {
      if (response.ok && text.startsWith('[profile] ')) process.stderr.write(text);
      return;
    }
  } catch (e) {
    if (hint) return;
    if (route === 'cdp') fail('连接本机服务失败，拿不到内置浏览器的调试地址。', 5);
    fail(e.message, 7);
  }
  if (route === 'vm') {
    if (!response.ok) fail(text, 22);
    return JSON.parse(text);
  }
  if (route === 'handoff') {
    if (response.status === 409) fail(text, 7);
    if (response.ok) return console.log('已交给用户处理，请结束本轮回复，等待用户点「继续」');
  }
  if (route !== 'cdp') {
    (response.ok ? process.stdout : process.stderr).write(text);
    process.exitCode = response.ok ? 0 : 22;
    return;
  }
  if (response.status !== 200) {
    if (text) console.error(text.trimEnd());
    if (response.status === 409) process.exit(7);
    fail('拿不到内置浏览器的调试地址（HTTP ' + response.status + '）。', 5);
  }
  const url = text.replace(/[ \r\n]/g, '');
  if (!/^ws:\/\/(127\.0\.0\.1|localhost):/.test(url)) fail('拿不到内置浏览器的调试地址（返回值异常）。', 5);
  return url;
}

const clean = s => s.replace(/[\r\n\t]/g, ' ');
function tabs(profile, [action, id, arg, file, ...extra]) {
  const owner = caller || 'main';
  const data = { profile: clean(profile), caller: owner, targetId: clean(id || '') };
  const usage = '用法：cosyee-browser [--profile <身份 id>] tabs ';
  switch (action) {
    case 'list':
      if ((id !== undefined && id !== '--json') || arg !== undefined) fail(usage + 'list [--json]');
      return api('tabs', { profile, caller: owner, format: id ? 'json' : 'text' });
    case 'give':
      if (!id || !arg || file !== undefined) fail(usage + 'give <targetId> <目标(主会话id|委派id|parent|user)>');
      return api('tabs/give', null, { ...data, to: clean(arg) });
    case 'take':
      if (!id || arg !== undefined) fail(usage + 'take <targetId>');
      return api('tabs/take', null, data);
    case 'view': {
      if (!id || extra.length) fail(usage + 'view <targetId> [text|snapshot|screenshot] [路径]');
      const mode = arg || 'text';
      if (!['text','snapshot','screenshot'].includes(mode)) fail('view 模式必须是 text、snapshot 或 screenshot');
      if (file && mode !== 'screenshot') fail('只有 screenshot 支持输出路径');
      if (file) data.path = path.resolve(file).split(path.sep).join('/');
      return api('tabs/view', null, { ...data, mode });
    }
    default: fail(usage + '<list|give|take|view> …');
  }
}

function plan(mode, sel, text = '') {
  const steps = [];
  const add = (...args) => steps.push(args.map(String));
  const random = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
  const wait = (min, max) => add('wait', random(min, max));
  function key(k) {
    add('keydown', '--', k);
    wait(35, 110);
    add('keyup', '--', k);
  }
  if (mode === 'press') key(sel);
  else if (mode === 'scroll') {
    let left = Number(text);
    while (left > 0) {
      const step = left <= 140 ? left : random(60, Math.min(140, left - 60));
      left -= step;
      if (sel === 'down' || sel === 'up') add('mouse', 'wheel', sel === 'down' ? step : -step);
      else add('mouse', 'wheel', 0, sel === 'right' ? step : -step);
      if (left) wait(...(left <= 140 ? [45,70] : left <= 280 ? [35,60] : [20,45]));
    }
  } else if (mode === 'keys' || mode === 'keys-clear') {
    if (mode === 'keys-clear') {
      key('Backspace');
      wait(120, 300);
    }
    const insert = value => add('keyboard', 'inserttext', '--', value);
    if (Buffer.byteLength(text) > 240) {
      wait(200, 500);
      insert(text);
    } else {
      const chars = Array.from(text);
      for (let i = 0; i < chars.length;) {
        const ch = chars[i++];
        if (ch >= '\x7f') {
          const start = i - 1, end = start + random(2, 4);
          while (i < end && chars[i] >= '\x7f') i++;
          wait(250, 750);
          insert(chars.slice(start, i).join(''));
          wait(60, 200);
        } else if (ch >= ' ' || ch === '\n' || ch === '\t') {
          key(ch === '\n' ? 'Enter' : ch === '\t' ? 'Tab' : ch);
          if (ch === ' ') wait(80, 260);
          else wait(45, 170);
          if (Math.random() < 0.07) wait(250, 700);
        }
      }
    }
  } else {
    add('hover', sel);
    if (mode === 'hover') wait(80, 250);
    else {
      wait(40, 160);
      add('mouse', 'down');
      wait(55, 140);
      add('mouse', 'up');
      if (mode === 'fill' || mode === 'type') {
        wait(120, 320);
        add('eval', focus[mode]);
      }
    }
  }
  return steps;
}

function input(args, ab) {
  const native = (rest = args) => ab(rest).status ?? 1;
  const [cmd] = args;
  if (env.COSYEE_BROWSER_INPUT === 'fast' || !['click','fill','type','press','hover','scroll'].includes(cmd)) return native();
  const end = args.indexOf('--');
  args = args.filter((a, i) => a !== '--human' || (end >= 0 && i > end));
  const [, sel, value] = args;
  const simple = sel && !sel.startsWith('-');
  function batch(...params) {
    const result = ab(['--json', 'batch', '--bail'], { stdio: 'pipe', input: JSON.stringify(plan(...params)) + '\n' });
    const out = (result.stdout || '') + (result.stderr || '');
    const n = (out.match(/"success":true/g) || []).length;
    return { out, n, ok: n > 0 && !out.includes('"success":false') };
  }
  const error = out => fail('✗ ' + (/"error":"([^"]*)"/.exec(out)?.[1] || out.slice(0, 400)), 1);
  const release = n => {
    if (n >= 3 && n < 5) ab(['mouse', 'up'], { stdio: 'ignore' });
  };
  if ((cmd === 'click' || cmd === 'hover') && simple && args.length === 2) {
    const { ok, n, out } = batch(cmd, sel);
    if (!ok || n < (cmd === 'click' ? 5 : 2)) {
      if (cmd === 'click') release(n);
      if (n < (cmd === 'click' ? 3 : 1)) return native();
      error(out);
    }
  } else if ((cmd === 'fill' || cmd === 'type') && simple &&
      (args.length === 3 || (args.length === 4 && value === '--'))) {
    const { ok, n, out } = batch(cmd, sel);
    if (!ok || n < 7 || !out.includes('"result":"cosyee-ok:')) {
      release(n);
      return native();
    }
    const clear = out.includes('"result":"cosyee-ok:1"');
    const text = args.at(-1);
    if (text || clear) {
      const keys = batch(clear ? 'keys-clear' : 'keys', '', text);
      if (!keys.ok) error(keys.out);
    }
  } else if (cmd === 'press') {
    const key = args.length === 2 && simple ? sel : args.length === 3 && sel === '--' ? value : '';
    if (!key || key.includes('+')) return native();
    const { ok, n, out } = batch(cmd, key);
    if (!ok || n < 3) {
      if (!n) return native(['press', '--', key]);
      ab(['keyup', '--', key], { stdio: 'ignore' });
      error(out);
    }
  } else if (cmd === 'scroll' && args.length <= 3) {
    const dir = sel || 'down', px = value || '300';
    if (!['down','up','left','right'].includes(dir) || !/^[1-9]\d*$/.test(px) || !Number.isSafeInteger(+px)) return native();
    const { ok, n, out } = batch(cmd, dir, px);
    if (!n) return native();
    if (!ok) error(out);
  } else return native();
  console.log('✓ Done');
  return 0;
}

async function vmCommand(profile, [cmd, sub, arg, extra]) {
  if (!caller || caller !== env.COSYEE_BROWSER_CALLER) fail('虚拟机浏览器需要有效的会话标识');
  const send = (action, fields) => api('vm', null, { profile, caller, action, ...fields });
  let result;
  if (cmd === 'open' && sub) result = await send('open', { url: sub });
  else if (cmd === 'tabs' && sub === 'list') result = await send('list');
  else if (cmd === 'tabs' && sub === 'give') result = await send('give', { targetId: arg, to: extra });
  else if (cmd === 'tab' && sub === 'new') result = await send('new', { url: arg });
  else if (cmd === 'tab' && sub === 'close') result = await send('close', { targetId: arg });
  else if (cmd === 'tab' && sub) result = await send('switch', { targetId: sub });
  else if (cmd === 'click' && sub && arg) {
    for (const eventType of ['mousePressed', 'mouseReleased']) {
      result = await send('input', { targetId: result?.targetId, input: { type: 'input_mouse', button: 'left', eventType,
        clickCount: 1, x: Number(sub), y: Number(arg) } });
    }
  } else if (cmd === 'keyboard' && sub === 'inserttext' && arg) {
    result = await send('input', { input: { type: 'input_text', text: arg } });
  } else if (cmd === 'screenshot' && sub) {
    const frame = await send('screenshot');
    fs.writeFileSync(sub, Buffer.from(frame.data, 'base64'), { flag: 'wx' });
    result = { path: sub };
  } else fail('虚拟机浏览器仅支持 open <网址>、tabs list、tabs give <页签> <目标>、tab new [网址]、tab <页签>、tab close [页签]、click <x> <y>、keyboard inserttext <文字>、screenshot <新文件.jpg>');
  console.log(JSON.stringify(result));
}

async function main() {
  if (fs.existsSync(path.join(skillsDir, 'core/SKILL.md'))) env.AGENT_BROWSER_SKILLS_DIR ||= skillsDir;
  delete env.AGENT_BROWSER_NAMESPACE;
  delete env.AGENT_BROWSER_SESSION;
  const args = argv.slice();
  let profile = 'default';
  if (args[0] === '--profile') {
    if (args.length < 2) fail('--profile 后面要写身份 id');
    profile = args.splice(0, 2)[1];
  } else if (args[0]?.startsWith('--profile=')) profile = args.shift().slice(10);
  const [cmd, sub, platform, ...rest] = args;
  withEnvelope(cmd);
  if (caller && cmd && !['--help', '-h', 'profiles', 'who', 'sites', 'handoff', 'skills', 'close', 'quit', 'exit'].includes(cmd)
      && (await api('vm', null, { action: 'location', profile })).guest) return vmCommand(profile, args);
  try { fs.accessSync(bin, fs.constants.X_OK); }
  catch { fail('内置浏览器还没有安装：请用户在浏览器面板（Mac ⇧⌘P / Windows Ctrl+Shift+P）里点「安装」。', 3); }
  const profiles = path.join(dataDir, 'profiles.json');
  const home = agentHome || os.homedir();
  const execute = (params, opts) => run(bin, params, { env: { ...env, HOME: home, USERPROFILE: home }, ...opts });
  if (!cmd) {
    console.log('cosyee-browser [--profile <身份 id>] <agent-browser 命令…>\n' +
      'cosyee-browser profiles\ncosyee-browser who <url> [--account x]\ncosyee-browser [--profile <身份 id>] sites\n' +
      'cosyee-browser sites block <平台> <原因…>\ncosyee-browser [--profile <身份 id>] tabs list|give|take|view\n' +
      'cosyee-browser [--profile <身份 id>] handoff "<步骤1>" ["<步骤2>"...]\n' +
      'cosyee-browser skills get core [--ref commands | --full]');
    return 2;
  }
  switch (cmd) {
    case 'handoff':
      if (!caller || !sub) fail('请在主会话提供要用户做的具体步骤');
      return api('handoff', null, { profile, caller, steps: args.slice(1) });
    case 'profiles':
      if (fs.existsSync(profiles)) process.stdout.write(fs.readFileSync(profiles));
      else console.log('{ "profiles": [ { "id": "default", "name": "默认" } ] }');
      return;
    case 'who':
      if (!sub || !(args.length === 2 || (platform === '--account' && rest.length === 1 && rest[0]))) {
        fail('用法：cosyee-browser who <url> [--account x]');
      }
      return api('profiles/resolve', { url: sub, ...(platform && { account: rest[0] }), format: 'text' });
    case 'sites':
      if (args.length === 1) return api('sites', { profile });
      if (sub !== 'block') fail('用法：cosyee-browser [--profile <身份 id>] sites | cosyee-browser sites block <平台> <原因…>');
      if (!platform) fail('用法：cosyee-browser sites block <平台> <原因…>');
      if (!rest.join(' ')) fail('请提供触发风控的原因：cosyee-browser sites block <平台> <原因…>');
      return api('sites/block', null, { platform: clean(platform), reason: clean(rest.join(' ')) });
    case 'tabs': return tabs(profile, args.slice(1));
    case 'skills': return execute(args).status ?? 1;
    case 'close': case 'quit': case 'exit':
      fail('不要关闭内置浏览器：用户正在浏览器面板里看着它。用完留着即可（空闲 1 小时自动退出）。');
    case 'install': case 'upgrade':
      fail('内置浏览器的安装和更新由本应用管理，请让用户在应用里操作。');
  }
  for (const a of args) {
    if (/^--(session|namespace|profile|user-agent|idle-timeout|cdp|executable-path|restore|args)(=|$)|^--(auto-connect|headed)$/.test(a)) {
      fail('不要带 ' + a + '：会话、身份和启动参数由 cosyee-browser 固定（换身份用开头的 --profile <id>）。');
    }
  }
  let session = 'cosyee';
  if (profile !== 'default') {
    if (!/^[0-9a-f]{8}$/.test(profile) || !fs.existsSync(profiles) || !fs.readFileSync(profiles, 'utf8').includes(JSON.stringify(profile))) {
      fail('没有这个身份：' + profile + '（cosyee-browser profiles 列出可用的；新身份只能由用户在面板里建）');
    }
    session += '-' + profile;
  }
  const url = cmd === 'open' ? sub : cmd === 'tab' && sub === 'new' ? platform : null;
  if (url && args.length === argv.length) await api('profiles/resolve', { url, format: 'text', hint: '1' });
  const cdp = await api('cdp', { profile, caller });
  if (caller) {
    session += '-c-' + caller;
    try {
      fs.mkdirSync(path.join(dataDir, 'callers'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dataDir, 'callers', session), '', { mode: 0o600 });
    } catch { /* 标记失败不阻断命令 */ }
  }
  const prefix = ['--namespace','cosyee','--session',session,'--cdp',cdp,
    ...(caller ? ['--pin-tab'] : []),'--idle-timeout','1h','--input-mode','human'];
  return input(args, (params, opts) => execute([...prefix, ...params], opts));
}
process.exitCode = (await main()) ?? process.exitCode ?? 0;
`;
}
