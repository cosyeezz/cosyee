#!/usr/bin/env node
// 对单个委派后端抓取首个模型请求并输出 JSON 摘要（零依赖，Node 20+）
// 用法: node probe.mjs <backend> [--out <dir>] [--timeout <sec>] [--cwd <dir>]
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import {
  BACKENDS,
  DELEGATE_ROLE_PROMPT,
  NATIVE_SUBAGENT_TOOLS,
  findInPath,
  isFile,
  killProcessTree,
  resolveEffectiveTuning,
  summarizeRequest,
} from './lib.mjs';

const isWin = process.platform === 'win32';
const HOME = os.homedir();

function emit(obj, exitCode = 0) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
  process.exit(exitCode);
}

// ───────────── 参数解析 ─────────────

const args = process.argv.slice(2);
let backend = '';
let outDir = null;
let timeoutSec = 90;
let workCwd = process.cwd();

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--out') outDir = args[++i] || null;
  else if (a === '--timeout') timeoutSec = Math.max(10, Number(args[++i]) || 90);
  else if (a === '--cwd') workCwd = args[++i] || process.cwd();
  else if (a === '-h' || a === '--help') {
    process.stderr.write(`用法: node probe.mjs <${BACKENDS.join('|')}> [--out <dir>] [--timeout <sec>] [--cwd <dir>]\n`);
    process.exit(0);
  } else if (!backend) {
    backend = a;
  }
}

if (!backend || !BACKENDS.includes(backend)) {
  emit({ ok: false, backend: backend || null, reason: `无效后端 "${backend}"，可选值：${BACKENDS.join(', ')}` }, 1);
}

// ───────────── 可执行文件解析 ─────────────

function npmGlobalDirs() {
  const dirs = [];
  if (isWin) {
    if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'npm'));
    dirs.push(path.join(HOME, 'AppData', 'Roaming', 'npm'));
  } else {
    dirs.push('/usr/local/bin', '/opt/homebrew/bin', path.join(HOME, '.npm-global', 'bin'), path.join(HOME, '.local', 'bin'));
  }
  return [...new Set(dirs)];
}

function resolveNpmNodeEntry(rawPath, pkgParts, relEntries) {
  const dirsToCheck = [];
  if (rawPath) {
    const dir = path.dirname(rawPath);
    dirsToCheck.push(
      path.join(dir, 'node_modules', ...pkgParts),
      path.join(dir, '..', 'lib', 'node_modules', ...pkgParts),
    );
    try {
      const real = fs.realpathSync(rawPath);
      if (isFile(real) && /\.(m|c)?js$|[/\\]bin[/\\][^/\\]+$/i.test(real) && !/\.(cmd|bat|ps1|exe)$/i.test(real)) {
        return real;
      }
    } catch { /* ignore */ }
  }
  for (const g of npmGlobalDirs()) {
    dirsToCheck.push(
      path.join(g, 'node_modules', ...pkgParts),
      path.join(g, '..', 'lib', 'node_modules', ...pkgParts),
    );
  }
  for (const pkgRoot of dirsToCheck) {
    const pjPath = path.join(pkgRoot, 'package.json');
    if (isFile(pjPath)) {
      try {
        const pj = JSON.parse(fs.readFileSync(pjPath, 'utf8'));
        const bin = typeof pj.bin === 'string'
          ? pj.bin
          : (pj.bin && typeof pj.bin === 'object' ? Object.values(pj.bin)[0] : null);
        if (typeof bin === 'string') {
          const cand = path.join(pkgRoot, bin);
          if (isFile(cand)) return cand;
        }
      } catch { /* ignore */ }
    }
    for (const rel of relEntries) {
      const cand = path.join(pkgRoot, ...rel);
      if (isFile(cand)) return cand;
    }
  }
  return null;
}

function resolveBackendBin(name) {
  const envMap = {
    claude: process.env.COSYEE_CLAUDE,
    codex: process.env.COSYEE_CODEX,
    agy: process.env.COSYEE_AGY,
    codebuddy: process.env.COSYEE_CODEBUDDY,
    dsh: process.env.COSYEE_DSH,
    kirocli: process.env.COSYEE_KIROCLI,
    pi: process.env.COSYEE_PI,
  };
  const envPath = (envMap[name] || '').trim();
  if (envPath && isFile(envPath)) return envPath;

  const localApp = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
  const roamingNpm = path.join(process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming'), 'npm');

  switch (name) {
    case 'claude':
      return findInPath('claude', [
        path.join(HOME, '.local', 'bin', isWin ? 'claude.exe' : 'claude'),
        path.join(HOME, '.claude', 'local', isWin ? 'claude.exe' : 'claude'),
        path.join(roamingNpm, isWin ? 'claude.cmd' : 'claude'),
      ]);
    case 'codex': {
      const raw = findInPath('codex', [
        path.join(roamingNpm, isWin ? 'codex.cmd' : 'codex'),
        path.join(HOME, '.local', 'bin', isWin ? 'codex.exe' : 'codex'),
      ]);
      const entry = resolveNpmNodeEntry(raw, ['@openai', 'codex'], [['bin', 'codex.js']]);
      return entry || raw;
    }
    case 'agy':
      return findInPath('agy', [
        path.join(localApp, 'agy', 'bin', 'agy.exe'),
        path.join(HOME, '.local', 'bin', isWin ? 'agy.exe' : 'agy'),
      ]);
    case 'codebuddy': {
      const raw = findInPath(['codebuddy', 'cbc'], [path.join(roamingNpm, isWin ? 'codebuddy.cmd' : 'codebuddy')]);
      const entry = resolveNpmNodeEntry(raw, ['@tencent-ai', 'codebuddy-code'], [['bin', 'codebuddy']]);
      return entry || raw;
    }
    case 'dsh': {
      const raw = findInPath('dsh', [path.join(roamingNpm, isWin ? 'dsh.cmd' : 'dsh')]);
      const entry = resolveNpmNodeEntry(raw, ['@deepseek-ai', 'dsh'], [['lib', 'bin.js']]);
      return entry || raw;
    }
    case 'kirocli':
      return findInPath('kiro-cli', [
        path.join(localApp, 'Kiro-Cli', 'kiro-cli.exe'),
        path.join(HOME, '.local', 'bin', isWin ? 'kiro-cli.exe' : 'kiro-cli'),
      ]);
    case 'pi': {
      const raw = findInPath('pi', [path.join(roamingNpm, isWin ? 'pi.cmd' : 'pi')]);
      const entry = resolveNpmNodeEntry(raw, ['@earendil-works', 'pi-coding-agent'], [['dist', 'bundle', 'cli.js'], ['dist', 'cli.js']]);
      return entry || raw;
    }
    default:
      return null;
  }
}

function isNodeEntry(p) {
  if (!p) return false;
  if (/\.(m|c)?js$/i.test(p)) return true;
  if (/\.(exe|cmd|bat|ps1)$/i.test(p)) return false;
  try {
    const fd = fs.openSync(p, 'r');
    try {
      const buf = Buffer.alloc(64);
      const n = fs.readSync(fd, buf, 0, 64, 0);
      return /^#!.*\bnode\b/.test(buf.subarray(0, n).toString('utf8'));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function spawnBin(bin, binArgs, opts) {
  if (isNodeEntry(bin)) {
    return spawn(process.execPath, [bin, ...binArgs], { ...opts, windowsHide: true });
  }
  const useShell = isWin && /\.(cmd|bat)$/i.test(bin);
  return spawn(bin, binArgs, { ...opts, shell: useShell, windowsHide: true });
}

// ───────────── 通用 JSON-RPC / 清理助手 ─────────────

function createRpcClient(proc, onRequest) {
  let buf = '';
  let nextId = 1;
  const pending = new Map();

  proc.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.method && msg.id !== undefined && onRequest) {
        onRequest(msg, (result) => {
          try {
            proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
          } catch { /* ignore */ }
        });
      } else if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    }
  });

  proc.on('exit', () => {
    for (const { reject } of pending.values()) reject(new Error('子进程已提前退出'));
    pending.clear();
  });

  return {
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        try {
          proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        } catch (e) {
          pending.delete(id);
          reject(e);
        }
      });
    },
    notify(method, params) {
      try {
        proc.stdin.write(JSON.stringify(params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params }) + '\n');
      } catch { /* ignore */ }
    },
  };
}

function startHttpServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function writeOpenAiSseDone(res, model = 'mock-model') {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const c1 = { id: 'chatcmpl-probe', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] };
  const c2 = { id: 'chatcmpl-probe', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } };
  res.write(`data: ${JSON.stringify(c1)}\n\n`);
  res.write(`data: ${JSON.stringify(c2)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

function writeResponsesSseDone(res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const respId = 'resp_probe_1';
  const msgId = 'msg_probe_1';
  const events = [
    { type: 'response.created', response: { id: respId, object: 'response', status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { id: msgId, type: 'message', role: 'assistant', status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', item_id: msgId, output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } },
    { type: 'response.output_text.delta', item_id: msgId, output_index: 0, content_index: 0, delta: 'ok' },
    { type: 'response.output_text.done', item_id: msgId, output_index: 0, content_index: 0, text: 'ok' },
    { type: 'response.content_part.done', item_id: msgId, output_index: 0, content_index: 0, part: { type: 'output_text', text: 'ok' } },
    { type: 'response.output_item.done', output_index: 0, item: { id: msgId, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] } },
    { type: 'response.completed', response: { id: respId, object: 'response', status: 'completed', output: [{ id: msgId, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } } },
  ];
  for (const ev of events) res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
  res.end();
}

function deleteEnvKeys(env, predicate) {
  for (const k of Object.keys(env)) {
    if (predicate(k)) delete env[k];
  }
}

// ───────────── 各后端抓取实现 ─────────────

async function probeClaude(ctx) {
  let resolveCap;
  const captured = new Promise((r) => { resolveCap = r; });

  const { server, port } = await startHttpServer(async (req, res) => {
    const raw = (await readBody(req)).toString('utf8');
    if (req.method === 'POST') {
      let json = null;
      try { json = JSON.parse(raw); } catch { /* ignore */ }
      if (json && (Array.isArray(json.tools) || Array.isArray(json.messages))) {
        resolveCap(json);
      }
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end('{"type":"error","error":{"type":"invalid_request_error","message":"probe_captured"}}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  ctx.server = server;

  const cfgDir = path.join(ctx.tmpDir, 'claude-cfg');
  fs.mkdirSync(cfgDir, { recursive: true });

  const disallowed = [...new Set([...NATIVE_SUBAGENT_TOOLS, ...ctx.tuning.effective])];
  const cliArgs = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--disable-slash-commands',
    '--disallowedTools', disallowed.join(','),
    '--allow-dangerously-skip-permissions',
    '--permission-mode', 'bypassPermissions',
    '--no-session-persistence',
    '--append-system-prompt', DELEGATE_ROLE_PROMPT,
  ];

  const env = { ...process.env };
  deleteEnvKeys(env, (k) => /^(ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL|CLAUDE_CONFIG_DIR)$/i.test(k));
  env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}`;
  env.ANTHROPIC_API_KEY = 'sk-ant-probe-mock';
  env.CLAUDE_CONFIG_DIR = cfgDir;

  const proc = spawnBin(ctx.bin, cliArgs, { cwd: workCwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  ctx.proc = proc;
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-2000); });
  proc.stdin.end('hi\n');

  const exited = new Promise((resolve) => proc.on('exit', (code) => resolve(code)));
  const raw = await Promise.race([
    captured,
    exited.then(() => new Promise((r) => setTimeout(() => r(null), 150))),
  ]);
  if (!raw) throw new Error(`未捕获到首请求${stderr.trim() ? `：${stderr.trim().slice(0, 300)}` : ''}`);
  return raw;
}

async function probeCodex(ctx) {
  let resolveCap;
  const captured = new Promise((r) => { resolveCap = r; });

  const { server, port } = await startHttpServer(async (req, res) => {
    const raw = (await readBody(req)).toString('utf8');
    let json = null;
    try { json = JSON.parse(raw); } catch { /* ignore */ }
    if (json && typeof json === 'object' && (json.input || json.tools || json.instructions)) {
      resolveCap(json);
    }
    writeResponsesSseDone(res);
  });
  ctx.server = server;

  const codexHome = path.join(ctx.tmpDir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, 'config.toml'),
    [
      'model_provider = "mock"',
      '[model_providers.mock]',
      'name = "mock"',
      `base_url = "http://127.0.0.1:${port}/v1"`,
      'wire_api = "responses"',
      'requires_openai_auth = false',
    ].join('\n') + '\n',
    'utf8',
  );

  const cliArgs = ['-c', 'cli_auth_credentials_store="file"'];
  for (const f of ctx.tuning.effective) {
    if (/^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/.test(f)) cliArgs.push('-c', `features.${f}=false`);
  }
  cliArgs.push(
    '-c', 'features.multi_agent_v2.max_concurrent_threads_per_session=1',
    '-c', 'skills.include_instructions=false',
    '-c', 'skills.bundled.enabled=false',
    '-c', 'tools.experimental_request_user_input.enabled=false',
    '-c', 'model_auto_compact_token_limit=190000',
    '-c', 'model_auto_compact_token_limit_scope="total"',
    'app-server', '--listen', 'stdio://',
  );

  const env = { ...process.env };
  deleteEnvKeys(env, (k) => /^(OPENAI_BASE_URL|CODEX_API_KEY|CODEX_HOME)$/i.test(k));
  env.CODEX_HOME = codexHome;
  env.OPENAI_API_KEY = 'sk-probe-mock';

  const proc = spawnBin(ctx.bin, cliArgs, { cwd: workCwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  ctx.proc = proc;
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-2000); });

  const rpc = createRpcClient(proc);
  await rpc.request('initialize', {
    clientInfo: { name: 'delegate-probe', title: 'delegate-probe', version: '1' },
    capabilities: { experimentalApi: false, requestAttestation: false },
  });
  rpc.notify('initialized');
  const thread = await rpc.request('thread/start', {
    cwd: workCwd,
    approvalPolicy: 'never',
    sandbox: 'read-only',
    developerInstructions: DELEGATE_ROLE_PROMPT,
  });
  const tid = thread?.thread?.id || thread?.threadId;
  if (!tid) throw new Error(`thread/start 未返回 threadId${stderr.trim() ? `：${stderr.trim().slice(0, 300)}` : ''}`);

  rpc.request('turn/start', {
    threadId: tid,
    input: [{ type: 'text', text: 'hi' }],
    sandboxPolicy: { type: 'dangerFullAccess' },
  }).catch(() => {});

  return await captured;
}

function findAgyOauthToken() {
  const accountsRoot = path.join(HOME, '.cosyee', 'agy-accounts');
  try {
    for (const entry of fs.readdirSync(accountsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const cand = path.join(accountsRoot, entry.name, 'antigravity-oauth-token');
      if (isFile(cand)) return cand;
    }
  } catch { /* ignore */ }
  const defaultCand = path.join(HOME, '.gemini', 'antigravity-oauth-token');
  if (isFile(defaultCand)) return defaultCand;
  return null;
}

async function probeAgy(ctx) {
  const tokenSrc = findAgyOauthToken();
  if (!tokenSrc) {
    throw new Error('未找到可用的 Antigravity OAuth 凭据（需先登录一个账号）');
  }
  const acctDir = path.join(ctx.tmpDir, 'acct1');
  const agentsDir = path.join(ctx.tmpDir, 'config', 'agents');
  fs.mkdirSync(acctDir, { recursive: true });
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.copyFileSync(tokenSrc, path.join(acctDir, 'antigravity-oauth-token'));

  const agentMd = [
    '---',
    'name: delegate',
    'description: General-purpose delegated task agent.',
    `tools: [${ctx.tuning.effective.join(', ')}]`,
    '---',
    '',
    'Execute the assigned task directly using the available tools.',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(agentsDir, 'delegate.md'), agentMd, 'utf8');

  let resolveCap;
  const captured = new Promise((r) => { resolveCap = r; });

  const { server, port } = await startHttpServer(async (req, res) => {
    const body = await readBody(req);
    const urlStr = req.url || '/';
    if (/generateContent/i.test(urlStr)) {
      let json = null;
      try { json = JSON.parse(body.toString('utf8')); } catch { /* ignore */ }
      // 会话标题生成（requestType: checkpoint）和主代理请求并发发出，只截主代理那条
      if (json && json.requestType !== 'checkpoint') resolveCap(json);
      res.writeHead(499, { 'Content-Type': 'application/json' });
      res.end('{"error":{"code":499,"message":"probe_captured"}}');
      return;
    }
    const headers = { ...req.headers, host: 'daily-cloudcode-pa.googleapis.com' };
    delete headers['content-length'];
    const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
    if (proxy && !http.setGlobalProxyFromEnv) {
      res.writeHead(502);
      res.end('Node does not support proxyEnv');
      return;
    }
    const agent = proxy ? new https.Agent({ proxyEnv: { HTTPS_PROXY: proxy } }) : undefined;
    const proxyReq = https.request(
      'https://daily-cloudcode-pa.googleapis.com' + urlStr,
      { method: req.method, headers, agent },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );
    proxyReq.on('error', (e) => {
      res.writeHead(502);
      res.end(String(e));
    });
    if (body.length) proxyReq.write(body);
    proxyReq.end();
  });
  ctx.server = server;

  const cliArgs = [
    'acp',
    '--dangerously-skip-permissions',
    '--agent', 'delegate',
    '--gemini-dir', ctx.tmpDir,
    '--app-data-dir', 'acct1',
    '--cloud_code_endpoint', `http://127.0.0.1:${port}`,
  ];
  const env = { ...process.env, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' };
  const proc = spawnBin(ctx.bin, cliArgs, { cwd: workCwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  ctx.proc = proc;

  const rpc = createRpcClient(proc);
  await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const sess = await rpc.request('session/new', {
    cwd: workCwd,
    mcpServers: [],
    _meta: { antigravity: { systemPrompt: { append: DELEGATE_ROLE_PROMPT } } },
  });
  rpc.request('session/prompt', {
    sessionId: sess.sessionId,
    prompt: [{ type: 'text', text: 'hi' }],
  }).catch(() => {});

  return await captured;
}

function codebuddyCredRel() {
  if (process.platform === 'win32') return path.join('AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'Tencent-Cloud.coding-copilot.info');
  if (process.platform === 'darwin') return path.join('Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'Tencent-Cloud.coding-copilot.info');
  return path.join('.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'Tencent-Cloud.coding-copilot.info');
}

function findCodebuddyCred() {
  const rel = codebuddyCredRel();
  const root = path.join(HOME, '.cosyee', 'codebuddy-accounts');
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const cand = path.join(root, entry.name, rel);
      if (isFile(cand)) return cand;
    }
  } catch { /* ignore */ }
  const homeCand = path.join(HOME, rel);
  if (isFile(homeCand)) return homeCand;
  return null;
}

async function probeCodebuddy(ctx) {
  const credSrc = findCodebuddyCred();
  if (!credSrc) {
    throw new Error('未找到可用的 CodeBuddy 登录凭据（需先登录一个账号）');
  }
  const fakeHome = path.join(ctx.tmpDir, 'cb-home');
  const credDst = path.join(fakeHome, codebuddyCredRel());
  fs.mkdirSync(path.dirname(credDst), { recursive: true });
  fs.copyFileSync(credSrc, credDst);

  const cfgDir = path.join(fakeHome, '.codebuddy');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(
    path.join(cfgDir, 'settings.json'),
    JSON.stringify({ permissions: { deny: ctx.tuning.effective } }, null, 2) + '\n',
    'utf8',
  );

  let resolveCap;
  const captured = new Promise((r) => { resolveCap = r; });

  const { server, port } = await startHttpServer(async (req, res) => {
    const raw = (await readBody(req)).toString('utf8');
    if (req.method === 'POST') {
      let json = null;
      try { json = JSON.parse(raw); } catch { /* ignore */ }
      // 标题生成等辅助请求会先于主请求（interactionType=prompt）到达，跳过它们只抓主请求
      const interaction = String(json?.extra_vars?.interactionType ?? '');
      const isAux = /title|summar|compact|suggest/i.test(interaction);
      if (json && !isAux && (Array.isArray(json.tools) || Array.isArray(json.messages))) {
        resolveCap(json);
      }
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end('{"error":{"message":"probe_captured","type":"invalid_request_error"}}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  ctx.server = server;

  const env = { ...process.env };
  deleteEnvKeys(env, (k) => /^(CODEBUDDY_API_KEY|CODEBUDDY_AUTH_TOKEN|CODEBUDDY_HOME|CODEBUDDY_CONFIG_DIR|CODEBUDDY_BASE_URL|CODEBUDDY_INTERNET_ENVIRONMENT)$/i.test(k));
  if (isWin) {
    deleteEnvKeys(env, (k) => k.toUpperCase() === 'USERPROFILE');
    env.USERPROFILE = fakeHome;
  } else {
    deleteEnvKeys(env, (k) => k.toUpperCase() === 'HOME');
    env.HOME = fakeHome;
  }
  env.CODEBUDDY_CONFIG_DIR = cfgDir;
  env.CODEBUDDY_BASE_URL = `http://127.0.0.1:${port}`;
  env.CODEBUDDY_DISABLE_AUTO_MEMORY = '1';

  const proc = spawnBin(ctx.bin, ['--acp'], { cwd: workCwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  ctx.proc = proc;

  const rpc = createRpcClient(proc);
  await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const sess = await rpc.request('session/new', { cwd: workCwd, mcpServers: [] });
  await rpc.request('session/set_mode', { sessionId: sess.sessionId, modeId: 'fullAccess' }).catch(() => {});
  rpc.request('session/prompt', {
    sessionId: sess.sessionId,
    prompt: [{ type: 'text', text: `<system-instructions>\n${DELEGATE_ROLE_PROMPT}\n</system-instructions>\n\nhi` }],
  }).catch(() => {});

  return await captured;
}

async function probeDsh(ctx) {
  let resolveCap;
  const captured = new Promise((r) => { resolveCap = r; });

  const { server, port } = await startHttpServer(async (req, res) => {
    const raw = (await readBody(req)).toString('utf8');
    let json = null;
    try { json = JSON.parse(raw); } catch { /* ignore */ }
    if (json && (Array.isArray(json.tools) || Array.isArray(json.messages))) {
      resolveCap(json);
    }
    writeOpenAiSseDone(res, 'deepseek-chat');
  });
  ctx.server = server;

  const dshHome = path.join(ctx.tmpDir, 'dsh-home');
  fs.mkdirSync(path.join(dshHome, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(dshHome, '.credentials.yaml'), 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: "sk-probe-mock"\n', 'utf8');

  const patchLines = [
    '- id: llm-deepseek',
    '  name: "@deepseek-ai/dsh-llm-deepseek-api-key"',
    '  config:',
    `    baseURL: "http://127.0.0.1:${port}/v1"`,
  ];
  for (const id of ctx.tuning.effective) {
    patchLines.push(`- id: ${id}`, '  disabled: true');
  }
  const patchPath = path.join(dshHome, 'probe.patch.yml');
  fs.writeFileSync(patchPath, patchLines.join('\n') + '\n', 'utf8');

  const env = { ...process.env };
  deleteEnvKeys(env, (k) => /^(DSH_|DEEPSEEK_)/i.test(k));
  env.DSH_HOME = dshHome;
  env.DSH_AGENTS_HOME = path.join(dshHome, 'agents');
  env.DSH_TELEMETRY_DISABLED = '1';
  env.DSH_PERMISSION_MODE = 'danger-full-access';

  const proc = spawnBin(ctx.bin, ['--profile', 'acp', '--patch', patchPath], { cwd: workCwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  ctx.proc = proc;

  const rpc = createRpcClient(proc);
  await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const sess = await rpc.request('session/new', { cwd: workCwd, mcpServers: [] });
  rpc.request('session/prompt', {
    sessionId: sess.sessionId,
    prompt: [{ type: 'text', text: `${DELEGATE_ROLE_PROMPT}\n\nhi` }],
  }).catch(() => {});

  return await captured;
}

function findKiroTokenReply() {
  const credPath = path.join(HOME, '.cosyee', 'kiro-rs', 'service', 'credentials.json');
  if (!isFile(credPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.credentials) ? raw.credentials : Object.values(raw || {}));
    const cred = list.find((c) => c && typeof c === 'object' && c.accessToken && !c.disabled) || list[0];
    if (!cred?.accessToken) return null;
    return {
      accessToken: cred.accessToken,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      ...(cred.profileArn ? { profileArn: cred.profileArn } : {}),
      authMethod: cred.authMethod === 'idc' || cred.authMethod === 'IdC' ? 'IdC' : 'social',
      provider: cred.provider || 'Google',
    };
  } catch {
    return null;
  }
}

async function probeKirocli(ctx) {
  const tokenReply = findKiroTokenReply();
  if (!tokenReply) {
    throw new Error('未找到可用的 Kiro 凭据（需先登录一个 Kiro 账号）');
  }

  const kiroHome = path.join(ctx.tmpDir, 'kiro-home');
  const dumpDir = path.join(ctx.tmpDir, 'kiro-dump');
  fs.mkdirSync(kiroHome, { recursive: true });
  fs.mkdirSync(dumpDir, { recursive: true });

  const env = { ...process.env };
  deleteEnvKeys(env, (k) => /^(KIRO_API_KEY|KIRO_HOME|KIRO_TEST_DB_PATH)$/i.test(k));
  env.KIRO_HOME = kiroHome;
  env.KIRO_TEST_DB_PATH = path.join(kiroHome, 'data.sqlite3');
  env.KIRO_DUMP_REQUESTS = '1';
  env.KIRO_DUMP_REQUESTS_DIR = dumpDir;
  env.KIRO_DISABLE_SESSION_TITLE_LLM = '1';

  const proc = spawnBin(ctx.bin, ['acp', '--agent-engine', 'v3', '--auth-method', 'client'], {
    cwd: workCwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  ctx.proc = proc;

  const rpc = createRpcClient(proc, (msg, reply) => {
    if (msg.method === '_kiro/auth/getAccessToken') reply(tokenReply);
  });

  const dumped = new Promise((resolve) => {
    const poller = setInterval(() => {
      try {
        for (const sub of fs.readdirSync(dumpDir)) {
          const sp = path.join(dumpDir, sub);
          if (!fs.statSync(sp).isDirectory()) continue;
          for (const f of fs.readdirSync(sp)) {
            const fp = path.join(sp, f);
            if (fs.statSync(fp).size > 5000) {
              clearInterval(poller);
              setTimeout(() => {
                try {
                  resolve(JSON.parse(fs.readFileSync(fp, 'utf8')));
                } catch {
                  resolve(null);
                }
              }, 100);
              return;
            }
          }
        }
      } catch { /* ignore */ }
    }, 30);
    ctx.onCleanup.push(() => clearInterval(poller));
  });

  await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const excluded = ctx.tuning.effective;
  const sess = await rpc.request('session/new', {
    cwd: workCwd,
    mcpServers: [],
    _meta: {
      kiro: {
        modeId: 'probe-delegate',
        customAgents: [{
          id: 'probe-delegate',
          description: 'Delegated sub-agent',
          prompt: DELEGATE_ROLE_PROMPT,
          tools: '*',
          model: 'auto',
          ...(excluded.length ? { excludedTools: excluded } : {}),
        }],
      },
    },
  });
  rpc.request('session/prompt', {
    sessionId: sess.sessionId,
    prompt: [{ type: 'text', text: 'hi' }],
  }).catch(() => {});

  const raw = await dumped;
  if (!raw) throw new Error('未能解析 Kiro 请求转储文件');
  return raw;
}

async function probePi(ctx) {
  let resolveCap;
  const captured = new Promise((r) => { resolveCap = r; });

  const { server, port } = await startHttpServer(async (req, res) => {
    const raw = (await readBody(req)).toString('utf8');
    let json = null;
    try { json = JSON.parse(raw); } catch { /* ignore */ }
    if (json && (Array.isArray(json.tools) || Array.isArray(json.messages))) {
      resolveCap(json);
    }
    writeOpenAiSseDone(res, 'mock-model');
  });
  ctx.server = server;

  const piDir = path.join(ctx.tmpDir, 'pi-home');
  fs.mkdirSync(path.join(piDir, 'sessions'), { recursive: true });
  fs.writeFileSync(
    path.join(piDir, 'models.json'),
    JSON.stringify({
      providers: {
        mockprov: {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          api: 'openai-completions',
          apiKey: 'sk-probe-mock',
          models: [{ id: 'mock-model', name: 'Mock Model', contextWindow: 200000, maxTokens: 16384 }],
        },
      },
    }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(piDir, 'auth.json'),
    JSON.stringify({ mockprov: { type: 'api_key', key: 'sk-probe-mock' } }, null, 2),
    'utf8',
  );
  const promptFile = path.join(piDir, 'prompt.md');
  fs.writeFileSync(promptFile, DELEGATE_ROLE_PROMPT, 'utf8');

  const tools = ['read', 'grep', 'find', 'ls', 'bash', 'edit', 'write', ...(isWin ? ['powershell'] : [])];
  const cliArgs = [
    '--mode', 'rpc',
    '--session-dir', path.join(piDir, 'sessions'),
    '--session-id', randomUUID(),
    '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-mcp', '--no-approve',
    '--tools', tools.join(','),
    '--provider', 'mockprov', '--model', 'mock-model',
    '--append-system-prompt', promptFile,
  ];
  const env = { ...process.env, PI_CODING_AGENT_DIR: piDir, PI_SKIP_VERSION_CHECK: '1', PI_TELEMETRY: '0' };
  const proc = spawnBin(ctx.bin, cliArgs, { cwd: workCwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  ctx.proc = proc;
  proc.stdin.write(JSON.stringify({ id: '1', type: 'prompt', message: 'hi' }) + '\n');

  return await captured;
}

// ───────────── 主流程 ─────────────

const bin = resolveBackendBin(backend);
if (!bin) {
  emit({ ok: false, backend, reason: `未找到 ${backend} 可执行文件（未安装或不在 PATH 中）` }, 1);
}

const tuning = await resolveEffectiveTuning(backend);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `delegate-probe-${backend}-`));
const ctx = { bin, tuning, tmpDir, proc: null, server: null, onCleanup: [] };

function cleanup() {
  for (const fn of ctx.onCleanup.splice(0)) {
    try { fn(); } catch { /* ignore */ }
  }
  if (ctx.proc?.pid) {
    killProcessTree(ctx.proc.pid);
    ctx.proc = null;
  }
  if (ctx.server) {
    try { ctx.server.close(); } catch { /* ignore */ }
    ctx.server = null;
  }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

const runners = {
  claude: probeClaude,
  codex: probeCodex,
  agy: probeAgy,
  codebuddy: probeCodebuddy,
  dsh: probeDsh,
  kirocli: probeKirocli,
  pi: probePi,
};

let timer;
try {
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`探测超时（>${timeoutSec}s）`)), timeoutSec * 1000);
  });
  const rawReq = await Promise.race([runners[backend](ctx), timeoutPromise]);
  clearTimeout(timer);

  const summary = summarizeRequest(backend, rawReq);
  summary.tuningSource = tuning.source;
  summary.effectiveTuningCount = tuning.effective.length;
  summary.probedAt = new Date().toISOString();

  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, `${backend}.raw.json`), JSON.stringify(rawReq, null, 2) + '\n', 'utf8');
    fs.writeFileSync(path.join(outDir, `${backend}.summary.json`), JSON.stringify(summary, null, 2) + '\n', 'utf8');
  }
  cleanup();
  emit(summary, 0);
} catch (e) {
  clearTimeout(timer);
  cleanup();
  emit({ ok: false, backend, reason: e instanceof Error ? e.message : String(e) }, 1);
}
