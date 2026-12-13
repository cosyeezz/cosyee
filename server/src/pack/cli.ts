// 管理包的命令行与插件文件，在本地插件目录里生成：
//   bin/cosyee-<包>        POSIX sh 包装脚本，用当前 Node（Electron 下加 ELECTRON_RUN_AS_NODE=1）执行 cosyee-<包>.mjs
//   bin/cosyee-<包>.mjs    零依赖 CLI，通过 COSYEE_API_URL + COSYEE_AGENT_TOKEN 访问 /api/<包>/agent/*
//   skills/<包>/SKILL.md   入口 skill（子 skill 另在 packs/<包>/ 下，由 PackManager 下载）
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_DIRECT_DOMAINS } from '@cosyee/shared';
import { agentCommand } from '../agentCommand.js';
import { agentApiCliHelperSource, agentApiFileExportLine, defaultAgentApiFile } from '../agentApiCli.js';
import { cliEnvelopeSource, REDACT_FLAGS } from '../cliEnvelope.js';
import { PLUGIN_NAME, shq } from '../browser/skill.js';
import { renderSkillDir, writeIfChanged } from '../skillAssets.js';

const PACK_NAME_RE = /^[a-z][a-z0-9-]{0,40}$/;

function assertPackName(pack: string): void {
  if (!PACK_NAME_RE.test(pack)) throw new Error(`包名不合法: ${pack}`);
}

// 下面是生成脚本的原文（String.raw：反斜杠原样保留）。里面不要用反引号和模板插值。
const CLI_TEMPLATE = String.raw`#!/usr/bin/env node
// 管理包命令行（自动生成，零依赖）
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const PACK = '__PACK__';
const NAME = 'cosyee-' + PACK;
const WIN = process.platform === 'win32';

const MAX_WAIT_MS = 30 * 60 * 1000;
const REBUILD_TIMEOUT_MS = 20 * 60 * 1000;
const POLL_WAIT_MS = 10000;
const HEARTBEAT_MS = 30000;
const DRAINING_NOTICE = '已开始排空与重启，本轮将结束，重启后会自动续接。';

__AGENT_API_HELPER__

__ENVELOPE__

const api = loadAgentApi();

const args = process.argv.slice(2);
const cmd = args[0];
// run 的 stdout 留给子进程，env 的 stdout 会被 eval：这两个命令的错误写到 stderr，也不加信封字段
const errorStream = cmd === 'run' || cmd === 'env' ? process.stderr : process.stdout;
const NOENV = cmd === 'run' || cmd === 'env' || cmd === 'rebuild';
// 信封对象：install 的目标；执行日志与经验库按它归类
const OBJECT = cmd === 'install' ? (args[1] || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '') : '';
const ENVELOPE = createEnvelope({
  skill: PACK,
  bin: envCommand(NAME),
  api: () => api,
  redactPos: { run: 'all' },
  redactFlags: [...__REDACT_FLAGS__, '--summary'],
  noteTypes: ['route', 'quirk'],
  longCmds: ['install', 'wait', 'run', 'rebuild'],
  exempt: ['doctor', 'wait', 'env', 'notes', 'note'],
  // 任意程序的退出码不算 CLI 失败，不通知服务端
  noPost: ['run', 'rebuild'],
});
let T0 = 0;
function finishEnvelope(result, rc) {
  return ENVELOPE.finish(result, { cmd, args: args.slice(1), object: OBJECT, rc, t0: T0 });
}

class CliError extends Error {
  constructor(code, message, hint) {
    super(message);
    this.code = code;
    this.hint = hint;
  }
}

function fail(code, message, hint) {
  throw new CliError(code, message, hint);
}

// JSON 输出统一过信封（补 next / read / notes / learn 并写执行日志）；run / env / rebuild 的 stdout 不加信封
function outJson(obj) {
  const out = NOENV ? obj : finishEnvelope(obj, obj.ok === false ? 1 : 0);
  process.stdout.write(JSON.stringify(out) + '\n');
}

function usage(exitCode) {
  const lines = [
    '用法: ' + NAME + ' <命令> [参数]',
    '  doctor                          查看子 skill、依赖与工具状态',
    '  install <目标>                  安装或更新子 skill、依赖、工具，并等到结束',
    '  wait <jobId>                    继续等待安装任务',
    '  run [--] <命令> [参数...]       按需补装依赖后，在托管环境里运行命令',
    '  env [--shell sh|powershell]     输出可 eval 的环境变量设置语句',
    '  notes [对象]                    查看该对象的历史经验',
    '  note add <对象> --type <类型> --step "<动作 目标>"   记一条经验（note mark <对象> <id> ok|fail 标记成败）',
  ];
  if (PACK === 'toolkit') {
    lines.push('  rebuild                         在源码仓库改完代码后，触发拉取、编译、排空并重启本服务');
    lines.push('  schedule <子命令>               管理持久化定时任务（schedule help 查看用法）');
  }
  process.stderr.write(lines.join('\n') + '\n');
  process.exit(exitCode);
}

async function callApi(method, pathname, body) {
  if (!api.apiUrl || !api.token) {
    fail('INTERNAL', '未找到本机服务（agent-api.json），也未设置 COSYEE_API_URL / COSYEE_AGENT_TOKEN。');
  }
  const bodyText = body !== undefined ? JSON.stringify(body) : undefined;
  let res;
  let text;
  try {
    res = await fetchAgentApi(api, '/api/' + PACK + '/agent/' + pathname, (tok) => {
      const headers = {
        'x-cosyee-agent-token': tok,
        accept: 'application/json',
      };
      const init = { method, headers };
      if (bodyText !== undefined) {
        headers['content-type'] = 'application/json';
        init.body = bodyText;
      }
      return init;
    });
    text = await res.text();
  } catch (e) {
    fail('NETWORK', '无法连接本地服务：' + (e instanceof Error ? e.message : String(e)));
  }
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (data && typeof data === 'object' && data.ok === false && data.error) {
    const err = data.error;
    if (typeof err === 'object' && err.code && err.message) fail(err.code, err.message, err.hint);
    fail('INTERNAL', String(err));
  }
  if (!res.ok || !data || data.ok !== true) {
    fail('INTERNAL', data && typeof data.error === 'string' ? data.error : '请求失败（HTTP ' + res.status + '）');
  }
  return data.data;
}

// 轮询到任务结束或超时，进度写 stderr
async function waitForJob(initial) {
  let job = initial;
  const started = Date.now();
  let lastLine = '';
  let printedAt = 0;
  const report = (detail) => {
    const line = detail || '正在安装 ' + job.target;
    const now = Date.now();
    if (line === lastLine && now - printedAt < HEARTBEAT_MS) return;
    lastLine = line;
    printedAt = now;
    process.stderr.write(line + '（已等待 ' + Math.round((now - started) / 1000) + ' 秒）\n');
  };
  if (job.state === 'running') report(null);
  while (job.state === 'running') {
    const remain = started + MAX_WAIT_MS - Date.now();
    if (remain <= 0) break;
    const asked = Date.now();
    const data = await callApi('GET', 'job?id=' + encodeURIComponent(job.id) + '&wait=' + Math.min(POLL_WAIT_MS, remain));
    if (!data || !data.job) fail('EMPTY_RESULT', '未获取到任务状态');
    job = data.job;
    if (job.state === 'running') {
      report(data.detail);
      // 服务没按 wait 挂起时别空转
      if (Date.now() - asked < 200) await new Promise((r) => setTimeout(r, 500));
    }
  }
  return job;
}

function installFailed(job) {
  fail('INSTALL_FAILED', job.error || '安装失败', '用 ' + NAME + ' doctor 查看依赖状态');
}

function reportJob(job) {
  if (job.state === 'error') installFailed(job);
  const data = { jobId: job.id, target: job.target, state: job.state };
  if (job.state === 'running') data.message = '仍在安装，稍后用 ' + NAME + ' wait ' + job.id + ' 继续等待';
  outJson({ ok: true, data });
}

// ---- 环境变量 ----

function sameName(a, b) {
  return WIN ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function envKey(env, name) {
  const hit = Object.keys(env).find((k) => sameName(k, name));
  return hit === undefined ? name : hit;
}

// 服务给的目录排在前面，本地多出来的目录接在后面（当前 shell 里常有服务进程没有的目录）
function mergePath(front, local) {
  const seen = new Set();
  const out = [];
  for (const dir of (front + path.delimiter + local).split(path.delimiter)) {
    if (!dir) continue;
    const key = WIN ? dir.replace(/[\\/]+$/, '').toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out.join(path.delimiter);
}

// changes 里的空串表示去掉这个变量；返回合并后的环境和实际要改的项（null = 去掉）
function mergeEnv(base, changes) {
  const env = { ...base };
  const changed = new Map();
  const remove = (name) => {
    for (const k of Object.keys(env)) if (sameName(k, name)) delete env[k];
    changed.set(name, null);
  };
  for (const [name, value] of Object.entries(changes || {})) {
    if (typeof value !== 'string') continue;
    if (value === '') {
      remove(name);
      continue;
    }
    const key = envKey(env, name);
    env[key] = sameName(name, 'PATH') ? mergePath(value, env[key] || '') : value;
    changed.set(name, env[key]);
  }
  // 用托管的虚拟环境时，本地的 PYTHONHOME 会让它找错标准库
  if (changes && changes.VIRTUAL_ENV && Object.keys(env).some((k) => sameName(k, 'PYTHONHOME'))) remove('PYTHONHOME');
  return { env, changed };
}

// Windows 上用 sh 的是 Git Bash：PATH 要写成 /c/dir:/d/dir
function shPathList(value) {
  if (!WIN) return value;
  return value
    .split(';')
    .filter(Boolean)
    .map((dir) => dir.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, drive) => '/' + drive.toLowerCase()))
    .join(':');
}

function envStatements(changed, shell) {
  const lines = [];
  for (const [name, value] of changed) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    if (shell === 'powershell') {
      // PowerShell 把弯引号也当单引号
      lines.push(
        value === null
          ? 'Remove-Item Env:' + name + ' -ErrorAction SilentlyContinue'
          : '$env:' + name + " = '" + value.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&') + "'",
      );
    } else {
      const isPath = sameName(name, 'PATH');
      const key = isPath ? 'PATH' : name;
      if (value === null) lines.push('unset ' + key);
      else lines.push('export ' + key + "='" + (isPath ? shPathList(value) : value).replace(/'/g, "'\\''") + "'");
    }
  }
  return lines.join('\n') + (lines.length ? '\n' : '');
}

// ---- 运行命令 ----

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

// Windows：按合并后的 PATH + PATHEXT 找可执行文件（不找当前目录）
function resolveWindows(program, env) {
  const exts = (env[envKey(env, 'PATHEXT')] || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const hasExt = exts.some((e) => program.toLowerCase().endsWith(e.toLowerCase()));
  const candidates = (base) => (hasExt ? [base] : []).concat(exts.map((e) => base + e.toLowerCase()));
  if (/[\\/]/.test(program)) return candidates(path.resolve(program)).find(isFile) || null;
  for (const raw of (env[envKey(env, 'PATH')] || '').split(';')) {
    const dir = raw.replace(/^"(.*)"$/, '$1');
    if (!dir || !path.isAbsolute(dir)) continue;
    const hit = candidates(path.join(dir, program)).find(isFile);
    if (hit) return hit;
  }
  return null;
}

const CMD_META = /([()\][%!^"` + '`' + String.raw`<>&|;, *?])/g;

function escapeBatchArg(arg, twice) {
  let v = '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1') + '"';
  v = v.replace(CMD_META, '^$1');
  // 批处理用 %* 转给别的程序时，这一行会被 cmd 再解析一次
  return twice ? v.replace(CMD_META, '^$1') : v;
}

// .cmd / .bat 只能经 cmd.exe 运行，参数要按 cmd 的规则转义
function batchSpawn(file, programArgs, env) {
  if (programArgs.some((a) => /[\r\n]/.test(a))) fail('BAD_REQUEST', '批处理命令的参数里不能有换行');
  let forwards = true;
  try {
    forwards = fs.readFileSync(file, 'utf8').includes('%*');
  } catch {
    // 读不了按会转发处理（更严的转义）
  }
  const line = [path.normalize(file).replace(CMD_META, '^$1')].concat(programArgs.map((a) => escapeBatchArg(a, forwards))).join(' ');
  const comspec = env[envKey(env, 'ComSpec')] || path.join(env[envKey(env, 'SystemRoot')] || 'C:\\Windows', 'System32', 'cmd.exe');
  return { command: comspec, argv: ['/d', '/s', '/c', '"' + line + '"'], verbatim: true };
}

function execute(program, programArgs, env) {
  let target = { command: program, argv: programArgs, verbatim: false };
  if (WIN) {
    const file = resolveWindows(program, env);
    if (!file) {
      process.stderr.write('找不到命令：' + program + '\n');
      process.exitCode = 127;
      return Promise.resolve();
    }
    target = /\.(cmd|bat)$/i.test(file) ? batchSpawn(file, programArgs, env) : { command: file, argv: programArgs, verbatim: false };
  }
  return new Promise((resolve) => {
    const onError = (e) => {
      const missing = e && e.code === 'ENOENT';
      process.stderr.write((missing ? '找不到命令：' + program : '无法运行 ' + program + '：' + (e && e.message)) + '\n');
      process.exitCode = missing ? 127 : 126;
      resolve();
    };
    let child;
    try {
      child = spawn(target.command, target.argv, { stdio: 'inherit', env, windowsVerbatimArguments: target.verbatim });
    } catch (e) {
      onError(e);
      return;
    }
    // Ctrl+C 子进程自己会收到，这里别抢先退出
    process.on('SIGINT', () => {});
    for (const sig of ['SIGTERM', 'SIGHUP']) process.on(sig, () => child.kill(sig));
    child.on('error', onError);
    child.on('exit', (code, signal) => {
      process.exitCode = code !== null ? code : 128 + (os.constants.signals[signal] || 0);
      resolve();
    });
  });
}

async function runCommand() {
  let rest = args.slice(1);
  if (rest[0] === '--') rest = rest.slice(1);
  const program = rest[0];
  if (!program) fail('BAD_REQUEST', '请给出要运行的命令', '用法: ' + NAME + ' run -- <命令> [参数...]');
  // 带路径的是指定好的文件，不做补装
  if (/^[A-Za-z0-9][A-Za-z0-9._+-]{0,80}$/.test(program)) {
    const prepared = await callApi('POST', 'prepare', { cmd: program });
    if (prepared && prepared.job) {
      const job = await waitForJob(prepared.job);
      if (job.state === 'error') installFailed(job);
      if (job.state === 'running') {
        fail('TIMEOUT', '依赖还没装完', '先用 ' + NAME + ' wait ' + job.id + ' 等安装结束，再重新运行命令');
      }
    }
  }
  const { env } = mergeEnv(process.env, await callApi('GET', 'env'));
  // 包装脚本为了用 Electron 跑本脚本设的变量，不传给子进程
  if (process.versions.electron) delete env.ELECTRON_RUN_AS_NODE;
  await execute(program, rest.slice(1), env);
}

// 独立 CLI 只信任默认域名与服务端 NO_PROXY 中的网段，用户域名由网关登记。
function rebuildAgent(target, mod) {
  if (process.env.NODE_USE_ENV_PROXY !== '1') return false;
  const key = mod === https ? 'HTTPS_PROXY' : 'HTTP_PROXY';
  const proxy = (process.env[key] || process.env[key.toLowerCase()] || '').trim();
  const port = /^http:\/\/127\.0\.0\.1:(\d+)\/?$/.exec(proxy)?.[1];
  if (!port || Number(port) <= 1 || Number(port) > 65535) {
    throw new Error(key + ' 网关未就绪');
  }
  const host = target.hostname.replace(/^\[|\]$/g, '');
  if (__DIRECT_DOMAINS__.some(d => host === d || host.endsWith('.' + d))) return false;
  if (isIP(host)) {
    const ranges = new BlockList();
    for (const entry of (process.env.NO_PROXY || process.env.no_proxy || '').split(',')) {
      const [ip, prefix] = entry.trim().split('/');
      if (prefix && isIP(ip)) ranges.addSubnet(ip, Number(prefix), isIP(ip) === 6 ? 'ipv6' : 'ipv4');
    }
    if (ranges.check(host, isIP(host) === 6 ? 'ipv6' : 'ipv4')) return false;
  }
  if (!http.setGlobalProxyFromEnv) throw new Error('Node does not support proxyEnv');
  return new mod.Agent({ proxyEnv: { [key]: proxy } });
}

// 编译可能耗时几分钟：用 http/https，避开 fetch 默认 5 分钟 headersTimeout，单独放宽到 20 分钟
function postRebuild(body) {
  return new Promise((resolve, reject) => {
    const target = new URL(api.apiUrl + '/api/' + PACK + '/agent/rebuild');
    const mod = target.protocol === 'https:' ? https : http;
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    let settled = false;
    let connected = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      fn(val);
    };
    const req = mod.request(
      target,
      {
        method: 'POST',
        headers: {
          'x-cosyee-agent-token': api.token,
          accept: 'application/json',
          'content-type': 'application/json',
          'content-length': String(payload.length),
        },
        agent: rebuildAgent(target, mod),
        timeout: REBUILD_TIMEOUT_MS,
      },
      (res) => {
        connected = true;
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('error', (err) => done(resolve, { disconnected: true, err }));
        res.on('close', () => {
          if (!res.complete) done(resolve, { disconnected: true });
        });
        res.on('end', () => {
          if (!res.complete) {
            done(resolve, { disconnected: true });
            return;
          }
          done(resolve, { disconnected: false, status: res.statusCode || 0, text: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('socket', (sock) => {
      sock.on('connect', () => {
        connected = true;
      });
    });
    req.on('timeout', () => {
      const err = new Error('编译重启请求超时');
      err.code = 'REBUILD_TIMEOUT';
      req.destroy(err);
    });
    req.on('error', (err) => {
      if (err && err.code !== 'REBUILD_TIMEOUT' && (connected || err.code === 'ECONNRESET' || err.code === 'EPIPE')) {
        done(resolve, { disconnected: true, err });
        return;
      }
      done(reject, err);
    });
    req.end(payload);
  });
}

async function rebuildCommand() {
  if (!api.apiUrl || !api.token) {
    fail('INTERNAL', '未找到本机服务（agent-api.json），也未设置 COSYEE_API_URL / COSYEE_AGENT_TOKEN。');
  }
  const body = {
    sessionId: process.env.COSYEE_SESSION_ID || undefined,
    cwd: process.cwd(),
  };
  let res;
  try {
    res = await postRebuild(body);
    if (!res.disconnected && (res.status === 401 || res.status === 403)) {
      const retry = resolveRetryAgentApi(api);
      if (retry) {
        api.apiUrl = retry.apiUrl;
        api.token = retry.token;
        api.tokenFromEnv = false;
        res = await postRebuild(body);
      }
    }
  } catch (e) {
    if (e && e.code === 'REBUILD_TIMEOUT') fail('TIMEOUT', e.message);
    fail('NETWORK', '无法连接本地服务：' + (e instanceof Error ? e.message : String(e)));
  }
  if (res.disconnected) {
    process.stdout.write(DRAINING_NOTICE + '\n');
    return;
  }
  let data = null;
  try {
    data = res.text ? JSON.parse(res.text) : null;
  } catch {
    data = null;
  }
  if (data && typeof data === 'object' && typeof data.ok === 'boolean' && typeof data.message === 'string') {
    if (data.message) {
      process.stdout.write(data.message.endsWith('\n') ? data.message : data.message + '\n');
    }
    if (data.ok && data.stage === 'draining') {
      process.stdout.write(DRAINING_NOTICE + '\n');
    }
    if (!data.ok) process.exitCode = 1;
    return;
  }
  if (data && typeof data === 'object' && data.error) {
    const err = data.error;
    if (typeof err === 'object' && err.code && err.message) fail(err.code, err.message, err.hint);
    fail('INTERNAL', String(err));
  }
  fail('INTERNAL', '请求失败（HTTP ' + res.status + '）');
}

async function scheduleCommand() {
  const [, action, ...rest] = args;
  function positional(label) {
    const value = rest.shift();
    if (!value || value.startsWith('--')) fail('BAD_REQUEST', '请提供' + label);
    return value;
  }
  function flags(allowed) {
    const values = {};
    while (rest.length) {
      const flag = rest.shift();
      if (!allowed.includes(flag) || Object.hasOwn(values, flag)) fail('BAD_REQUEST', '未知或重复参数：' + flag);
      values[flag] = positional(flag + ' 的值');
    }
    return values;
  }
  let method = 'GET';
  let route;
  let body;
  if (action === 'help' || action === '--help' || !action) {
    outJson({ ok: true, data: { commands: [
      'list', 'get <id>', 'create --json <文件路径|-> [--origin-session <id>]',
      'update <id> --json <文件路径|->', 'delete <id>', 'pause <id>', 'resume <id>', 'run <id>',
      'runs <id> [--limit n]', 'report --run <id> --status ok|fail|attention [--summary 文本]',
      'internal', 'preview "<cron>"',
    ] } });
    return;
  }
  if (action === 'list' || action === 'internal') {
    route = action === 'list' ? 'tasks' : 'internal';
  } else if (action === 'create' || action === 'update') {
    const id = action === 'update' ? encodeURIComponent(positional('任务 ID')) : '';
    const opts = flags(action === 'create' ? ['--json', '--origin-session'] : ['--json']);
    if (!opts['--json']) fail('BAD_REQUEST', '请提供 --json <文件路径|->');
    let spec;
    try {
      spec = JSON.parse(fs.readFileSync(opts['--json'] === '-' ? 0 : opts['--json'], 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      fail('BAD_REQUEST', '无法读取定时任务 JSON，请检查路径和文件内容');
    }
    method = action === 'create' ? 'POST' : 'PUT';
    route = id ? 'tasks/' + id : 'tasks';
    const origin = action === 'create' ? (opts['--origin-session'] || process.env.COSYEE_SESSION_ID) : undefined;
    if (origin && !spec?.originSessionId && opts['--origin-session']) spec = { ...spec, originSessionId: origin };
    body = { spec, originSessionId: origin };
  } else if (action === 'report') {
    const opts = flags(['--run', '--status', '--summary']);
    if (!opts['--run'] || !['ok', 'fail', 'attention'].includes(opts['--status'])) {
      fail('BAD_REQUEST', '请提供 --run <id> --status ok|fail|attention');
    }
    method = 'POST';
    route = 'runs/' + encodeURIComponent(opts['--run']) + '/report';
    body = { status: opts['--status'], summary: opts['--summary'] };
  } else if (action === 'preview') {
    method = 'POST';
    route = 'cron/preview';
    body = { expr: positional('cron 表达式') };
  } else if (['get', 'delete', 'pause', 'resume', 'run', 'runs'].includes(action)) {
    route = 'tasks/' + encodeURIComponent(positional('任务 ID'));
    if (action === 'delete') method = 'DELETE';
    if (action === 'pause' || action === 'resume' || action === 'run') {
      method = 'POST';
      route += '/' + action;
    }
    if (action === 'runs') {
      const opts = flags(['--limit']);
      route += '/runs' + (opts['--limit'] ? '?limit=' + encodeURIComponent(opts['--limit']) : '');
    }
  } else {
    fail('BAD_REQUEST', '未知定时任务子命令：' + action);
  }
  if (rest.length) fail('BAD_REQUEST', '未知参数：' + rest[0]);
  outJson({ ok: true, data: await callApi(method, 'schedule/' + route, body) });
}

async function main() {
  if (cmd === 'doctor') {
    outJson({ ok: true, data: await callApi('GET', 'doctor') });
    return;
  }

  if (cmd === 'install') {
    const target = (args[1] || '').trim();
    if (!target) fail('BAD_REQUEST', '请提供要安装的目标', '用 ' + NAME + ' doctor 查看可用目标');
    const data = await callApi('POST', 'install', { target });
    if (!data || !data.job) fail('EMPTY_RESULT', '未创建安装任务');
    reportJob(await waitForJob(data.job));
    return;
  }

  if (cmd === 'wait') {
    const id = (args[1] || '').trim();
    if (!id) fail('BAD_REQUEST', '请提供 jobId');
    const data = await callApi('GET', 'job?id=' + encodeURIComponent(id) + '&wait=0');
    if (!data || !data.job) fail('EMPTY_RESULT', '任务不存在');
    reportJob(await waitForJob(data.job));
    return;
  }

  if (cmd === 'env') {
    let shell = 'sh';
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--shell') shell = args[++i] || '';
      else if (args[i].startsWith('--shell=')) shell = args[i].slice(8);
      else fail('BAD_REQUEST', '未知参数：' + args[i]);
    }
    if (shell !== 'sh' && shell !== 'powershell') fail('BAD_REQUEST', 'shell 只支持 sh 或 powershell');
    const { changed } = mergeEnv(process.env, await callApi('GET', 'env'));
    process.stdout.write(envStatements(changed, shell));
    return;
  }

  if (cmd === 'run') {
    await runCommand();
    // 子进程的输出不加信封；只记执行日志（参数只记长度）
    finishEnvelope(process.exitCode ? { ok: false, error: { code: 'EXIT', message: '退出码 ' + process.exitCode } } : { ok: true, data: null }, process.exitCode || 0);
    return;
  }

  if (PACK === 'toolkit' && cmd === 'rebuild') {
    await rebuildCommand();
    return;
  }

  if (PACK === 'toolkit' && cmd === 'schedule') {
    await scheduleCommand();
    return;
  }

  fail('BAD_REQUEST', '未知命令：' + cmd);
}

if (!cmd || cmd === '-h' || cmd === '--help') usage(cmd ? 0 : 2);

// 经验库：notes 查看、note add / mark 记录（不经过冷却与执行日志）
if (cmd === 'notes' || cmd === 'note') {
  const res = ENVELOPE.handleNotes(cmd, args.slice(1), ENVELOPE.currentObject());
  process.stdout.write(JSON.stringify(res) + '\n');
  process.exit(res.ok ? 0 : 1);
}

// 冷却期内的对象：命令不执行，直接返回 COOLDOWN 信封
{
  const gate = ENVELOPE.begin(cmd, args.slice(1), OBJECT);
  if (gate.blocked) {
    (NOENV ? process.stderr : process.stdout).write(JSON.stringify(gate.envelope) + '\n');
    process.exit(1);
  }
  T0 = gate.t0;
}

// 用 exitCode 而不是 process.exit：让输出写完、连接自己收尾
main().catch((e) => {
  const error = { code: e instanceof CliError ? e.code : 'INTERNAL', message: e instanceof Error ? e.message : String(e) };
  if (e instanceof CliError && e.hint) error.hint = e.hint;
  const result = { ok: false, error };
  // run / env / rebuild：错误原样写（run 写 stderr），只记执行日志；其余命令的错误也过信封
  const out = finishEnvelope(result, 1);
  errorStream.write(JSON.stringify(NOENV ? result : out) + '\n');
  process.exitCode = 1;
});
`;

/** 零依赖 CLI（cosyee-<包>.mjs）源码 */
export function packCliSource(pack: string, agentApiFile?: string | null): string {
  assertPackName(pack);
  return CLI_TEMPLATE.replace('__PACK__', pack)
    .replace('__DIRECT_DOMAINS__', () => JSON.stringify(DEFAULT_DIRECT_DOMAINS.map(d => d.replace(/^\./, ''))))
    .replace('__AGENT_API_HELPER__', () => agentApiCliHelperSource(agentApiFile))
    .replace('__ENVELOPE__', () => cliEnvelopeSource())
    .replace('__REDACT_FLAGS__', () => JSON.stringify(REDACT_FLAGS));
}

/** POSIX sh 包装脚本 */
export function packWrapperScript(opts: {
  nodeBin: string;
  cliScript: string;
  isElectron: boolean;
  agentApiFile?: string | null;
}): string {
  const electronLine = opts.isElectron ? 'export ELECTRON_RUN_AS_NODE=1\n' : '';
  const apiFileLine = agentApiFileExportLine(opts.agentApiFile);
  return `#!/bin/sh
# 自动生成，每次启动会话时刷新，不要手改。
${electronLine}${apiFileLine}exec ${shq(opts.nodeBin)} ${shq(opts.cliScript)} "$@"
`;
}

export interface PackPluginOptions {
  /** 共享插件目录（<数据目录>/claude-plugin） */
  pluginDir: string;
  pack: string;
  /** 入口 skill 的模板：绝对路径，或内置 skill 资源目录名（按 skillAssets 的规则定位） */
  assetDir: string;
  /** 额外模板变量（W、PACKS_DIR 由这里提供，不能覆盖） */
  vars?: Record<string, string>;
  /** 仅源码模式：追加到 SKILL.md 末尾的自我优化复盘段落 */
  evolveFooter?: string;
  platform?: NodeJS.Platform;
  /** Node / Electron 可执行文件路径，默认 process.execPath */
  nodePath?: string;
  /** 当前是否运行在 Electron 下（需要 ELECTRON_RUN_AS_NODE=1） */
  isElectron?: boolean;
  /** agent-api.json 绝对路径覆盖（默认取 cosyeeHome()/agent-api.json，传 null 不写入） */
  agentApiFile?: string | null;
}

/** 生成（或刷新）一个管理包的命令行与入口 skill 到共享插件目录 */
export function ensurePackPlugin(o: PackPluginOptions): string {
  assertPackName(o.pack);
  const platform = o.platform ?? process.platform;
  // 写进脚本 / 文档里的路径：Windows 上换成正斜杠（Git Bash 认）
  const posixPath = (p: string) => (platform === 'win32' ? p.replace(/\\/g, '/') : p);
  const pluginDir = path.resolve(o.pluginDir);
  const cliScript = path.join(pluginDir, 'bin', `cosyee-${o.pack}.mjs`);
  const wrapper = path.join(pluginDir, 'bin', `cosyee-${o.pack}`);
  const rawApiFile = o.agentApiFile !== undefined ? o.agentApiFile : defaultAgentApiFile();
  const agentApiFile = rawApiFile ? posixPath(rawApiFile) : null;

  writeIfChanged(cliScript, packCliSource(o.pack, agentApiFile), 0o644);
  writeIfChanged(
    wrapper,
    packWrapperScript({
      nodeBin: posixPath(o.nodePath ?? process.execPath),
      cliScript: posixPath(cliScript),
      isElectron: o.isElectron ?? Boolean(process.versions.electron),
      agentApiFile,
    }),
    0o755,
  );

  // 如果 plugin.json 还没由浏览器插件写入（如独立调用），补写一份
  const manifestPath = path.join(pluginDir, '.claude-plugin', 'plugin.json');
  if (!fs.existsSync(manifestPath)) {
    writeIfChanged(
      manifestPath,
      JSON.stringify({ name: PLUGIN_NAME, description: '内置工具', version: '1.0.0' }, null, 2) + '\n',
      0o644,
    );
  }

  renderSkillDir({
    dir: o.assetDir,
    ...(path.isAbsolute(o.assetDir) ? { sourceDir: o.assetDir } : {}),
    target: path.join(pluginDir, 'skills', o.pack),
    vars: {
      ...o.vars,
      W: agentCommand({ mjs: cliScript, fallback: shq(posixPath(wrapper)) }),
      PACKS_DIR: posixPath(path.join(pluginDir, 'packs', o.pack)),
    },
    footer: o.evolveFooter,
  });
  return o.pluginDir;
}
