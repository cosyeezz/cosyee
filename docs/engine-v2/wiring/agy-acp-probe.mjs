#!/usr/bin/env node
// Agy ACP 请求工具表抓包探针（零依赖，Node 20+）
//
// 用法:
//   node agy-acp-probe.mjs --agy <agy 可执行文件> --gemini-dir <gemini 根目录> \
//     --app-data-dir <账号目录名> --out <输出目录> [选项]
//
// 必填参数:
//   --agy <path>              agy 可执行文件路径（如 %LOCALAPPDATA%\agy\bin\agy.exe）
//   --gemini-dir <dir>        传给 agy 的 --gemini-dir（建议使用独立临时目录）
//   --app-data-dir <name>     传给 agy 的 --app-data-dir（位于 gemini-dir 下的账号目录名；
//                             令牌文件路径为 <gemini-dir>/<app-data-dir>/antigravity-oauth-token）
//   --out <dir>               脱敏摘要 JSON 的输出目录
//
// 可选参数:
//   --agent <name>            传给 agy acp 的 --agent 名称；默认不传
//   --agent-file <path>       复制为 <gemini-dir>/config/agents/<agent>.md（需同时给 --agent）
//   --token-file <path>       复制为 <gemini-dir>/<app-data-dir>/antigravity-oauth-token；
//                             不传则要求该令牌文件已存在于隔离目录中
//   --system-append <text>    session/new 的 _meta.antigravity.systemPrompt.append
//                             （默认 COSYEE_PROBE_MARKER_9f3c）
//   --no-append               不发送 _meta.antigravity.systemPrompt.append
//   --prompt <text>           session/prompt 文本（默认 hi）
//   --new-params <file>       JSON 文件，与默认 session/new 参数浅合并（可提供 mcpServers 等）
//   --cwd <dir>               子进程工作目录和 session/new 的 cwd（默认当前目录）
//   --timeout <sec>           等待首个非 checkpoint generateContent 请求的超时秒数（默认 90）
//   --endpoint <url>          非 generateContent 请求转发的上游地址
//                             （默认 https://daily-cloudcode-pa.googleapis.com）
//   --elicitation             initialize 时带 clientCapabilities.elicitation.form = true
//   --elicitation-response <file>  --elicitation 时对 elicitation/create 的响应 JSON 文件
//                             （默认 {"action":"cancel"}）
//   --record-details          fake 模式下额外记录 elicitation 完整 schema、tool_call 更新与
//                             functionResponse（仅测试用，可能含工具返回内容）
//   --name <file>             输出摘要文件名（默认 agy-capture-<UTC 时间戳>.json）
//   --fake-text <text>        启用本地伪造响应模式：所有非 checkpoint generateContent 请求
//                             返回纯文本 <text>（checkpoint 返回 FAKE_TITLE）
//   --fake-script <file>      启用本地伪造响应模式：按 JSON 脚本依次返回文本 / functionCall；
//                             脚本格式：
//                             {
//                               "checkpoint": { "text": "FAKE_TITLE" },
//                               "responses": [
//                                 { "functionCalls": [{ "name": "read_file", "args": { "Path": "<绝对路径>" } }] },
//                                 { "text": "Done." }
//                               ],
//                               "default": { "text": "FAKE_DONE" }
//                             }
//                             每条 response 支持 text、parts、functionCalls、finishReason，
//                             以及 promptTokenCount/candidatesTokenCount/totalTokenCount
//                             或 usageMetadata 覆盖用量；脚本也可是 responses 数组本身。
//                             checkpoint 请求默认返回 {"text":"FAKE_TITLE"} 且不消耗 responses。
//
// 行为:
//   - 在 127.0.0.1 随机端口启动拦截服务；generateContent 请求返回 499 且不真正调用模型，
//     跳过 requestType === "checkpoint"，捕获首个主请求。
//   - 指定 --fake-text 或 --fake-script 时进入伪造响应模式：所有 generateContent /
//     streamGenerateContent 请求都在本地返回伪造模型响应（不转发上游），等 session/prompt
//     结束后输出摘要（含全部请求结构摘要、伪造响应记录、prompt stopReason、ACP 更新类型、
//     服务端请求方法与参数字段名）；默认抓包行为不变。
//   - 只保存脱敏摘要：工具名/数量/字符数、系统提示词与 contents 字符数、标记是否出现；
//     不保存请求头、完整请求体或凭据。系统提示中的 <mcp_servers> 块会被提取为
//     server/tool 名称摘要（不保存整段提示词）。
//   - 实测 agy 1.6.0：自定义 agent 的主请求 requestType 为 custom_agent；MCP 工具不进入
//     functionDeclarations，而是固定 meta 工具 call_mcp_tool/list_resources/read_resource
//     加系统提示词里的 <mcp_servers> 块（工具 schema 文件在 appDataDir/mcp/<server>/）。
//   - 清理子进程环境中的 CLAUDECODE、CLAUDE_CODE_*、COSYEE_*、AGY_CLI_* 等继承变量，
//     设置 AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1，并传 --disable-telemetry。
//   - 结束时结束自己启动的 agy 进程树（Windows 使用 taskkill /T）。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

const isWin = process.platform === 'win32';
const MARKER_DEFAULT = 'COSYEE_PROBE_MARKER_9f3c';

function fail(msg) {
  process.stderr.write('agy-acp-probe: ' + msg + '\n');
  process.exit(1);
}

function usage() {
  const text = fs.readFileSync(new URL(import.meta.url), 'utf8');
  const lines = text.split(/\r?\n/);
  const header = [];
  let start = 0;
  if (lines[0]?.startsWith('#!')) start = 1;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith('//')) break;
    header.push(line.replace(/^\/\/ ?/, ''));
  }
  process.stdout.write(header.join('\n') + '\n');
}

function redactText(value) {
  let s = String(value);
  const home = os.homedir();
  if (home) s = s.split(home).join('%USERPROFILE%');
  const user = process.env.USERNAME || process.env.USER || '';
  if (user) s = s.split(user).join('<user>');
  return s;
}

function isFile(p) {
  try {
    const st = fs.statSync(p);
    return st.isFile();
  } catch {
    return false;
  }
}

function parseArgs(argv) {
  const opts = {
    systemAppend: MARKER_DEFAULT,
    append: true,
    prompt: 'hi',
    timeoutSec: 90,
    endpoint: 'https://daily-cloudcode-pa.googleapis.com',
    elicitation: false,
    elicitationResponse: undefined,
    recordDetails: false,
    fakeText: undefined,
    fakeScript: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) fail(`参数 ${a} 缺少值`);
      return v;
    };
    switch (a) {
      case '--agy': opts.agy = next(); break;
      case '--gemini-dir': opts.geminiDir = next(); break;
      case '--app-data-dir': opts.appDataDir = next(); break;
      case '--out': opts.out = next(); break;
      case '--agent': opts.agent = next(); break;
      case '--agent-file': opts.agentFile = next(); break;
      case '--token-file': opts.tokenFile = next(); break;
      case '--system-append': opts.systemAppend = next(); break;
      case '--no-append': opts.append = false; break;
      case '--prompt': opts.prompt = next(); break;
      case '--new-params': opts.newParamsFile = next(); break;
      case '--cwd': opts.cwd = next(); break;
      case '--timeout': {
        const n = Number(next());
        if (!Number.isFinite(n) || n <= 0) fail('--timeout 必须是正数');
        opts.timeoutSec = n;
        break;
      }
      case '--endpoint': opts.endpoint = next(); break;
      case '--elicitation': opts.elicitation = true; break;
      case '--elicitation-response': opts.elicitationResponse = next(); break;
      case '--record-details': opts.recordDetails = true; break;
      case '--name': opts.name = next(); break;
      case '--fake-text': opts.fakeText = next(); break;
      case '--fake-script': opts.fakeScript = next(); break;
      case '-h':
      case '--help':
        usage();
        process.exit(0);
        break;
      default:
        fail(`未知参数 ${a}（用 --help 查看用法）`);
    }
  }
  return opts;
}

function spawnBin(bin, args, options) {
  const useShell = isWin && /\.(cmd|bat)$/i.test(bin);
  return spawn(bin, args, { ...options, shell: useShell, windowsHide: true });
}

function killTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  try {
    if (isWin) {
      spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      proc.kill('SIGKILL');
    }
  } catch {
    /* 进程可能已退出 */
  }
}

function createRpcClient(proc, onRequest, onNotify) {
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
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.method && msg.id !== undefined && onRequest) {
        onRequest(msg, (result) => {
          try {
            proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
          } catch {
            /* ignore */
          }
        });
      } else if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method && msg.id === undefined && onNotify) {
        onNotify(msg);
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

function forward(req, res, body, endpoint, agent) {
  let target;
  try {
    target = new URL(req.url || '/', new URL(endpoint).origin);
  } catch {
    res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end('probe_forward_error');
    return;
  }
  const mod = target.protocol === 'http:' ? http : https;
  const headers = { ...req.headers, host: target.host };
  delete headers['content-length'];
  const upstream = mod.request(
    target,
    { method: req.method, headers, ...(target.protocol === 'https:' && agent ? { agent } : {}) },
    (up) => {
      res.writeHead(up.statusCode || 502, up.headers);
      up.pipe(res);
    },
  );
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end('probe_forward_error');
  });
  if (body.length) upstream.write(body);
  upstream.end();
}

function summarize(raw, at, marker) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const req = data.request && typeof data.request === 'object' ? data.request : data;

  const funcDecls = (Array.isArray(req.tools) ? req.tools : []).flatMap((t) =>
    Array.isArray(t?.functionDeclarations) ? t.functionDeclarations : [],
  );
  const tools = funcDecls.map((t) => ({
    name: typeof t?.name === 'string' ? t.name : String(t?.name ?? ''),
    chars: JSON.stringify(t).length,
  }));

  const sysParts = Array.isArray(req.systemInstruction?.parts) ? req.systemInstruction.parts : [];
  const sysTexts = sysParts.map((p) => (typeof p?.text === 'string' ? p.text : JSON.stringify(p)));
  const systemPromptChars = sysTexts.reduce((n, t) => n + t.length, 0);

  const contents = Array.isArray(req.contents) ? req.contents : [];
  let contentsChars = 0;
  const contentTexts = [];
  for (const c of contents) {
    const parts = Array.isArray(c?.parts) ? c.parts : [];
    for (const p of parts) {
      const txt = typeof p?.text === 'string' ? p.text : JSON.stringify(p);
      contentsChars += txt.length;
      contentTexts.push(txt);
    }
  }

  const systemText = sysTexts.join('\n');
  const contentsText = contentTexts.join('\n');
  const sortedTools = [...tools].sort((a, b) => a.name.localeCompare(b.name));

  let mcpAdvertised = null;
  const mcpMatch = systemText.match(/<mcp_servers>([\s\S]*?)<\/mcp_servers>/);
  if (mcpMatch) {
    const servers = [];
    let current = null;
    let mode = null;
    for (const rawLine of mcpMatch[1].split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith('# ')) {
        current = { name: line.slice(2).trim(), eager: [], lazy: [] };
        servers.push(current);
        mode = null;
      } else if (line === 'Eager:') {
        mode = 'eager';
      } else if (line === 'Lazy:') {
        mode = 'lazy';
      } else if (
        current &&
        mode &&
        line &&
        !line.startsWith('```') &&
        !line.startsWith('Each ') &&
        !line.startsWith('The following')
      ) {
        current[mode].push(line);
      }
    }
    mcpAdvertised = { blockChars: mcpMatch[0].length, servers };
  }

  return {
    ok: true,
    capturedAt: at,
    requestType: data.requestType ?? null,
    model: typeof data.model === 'string' ? data.model : (typeof req.model === 'string' ? req.model : null),
    toolsCount: sortedTools.length,
    toolNames: sortedTools.map((t) => t.name),
    toolsTotalChars: sortedTools.reduce((n, t) => n + t.chars, 0),
    systemPromptChars,
    systemSegments: sysTexts.map((t, i) => ({ label: `systemInstruction[${i}]`, chars: t.length })),
    contentsTurns: contents.length,
    contentsChars,
    marker: marker || null,
    markerInSystem: marker ? systemText.includes(marker) : null,
    markerInContents: marker ? contentsText.includes(marker) : null,
    mcpAdvertised,
    rootKeys: Object.keys(data).sort(),
  };
}

function validateFakeSpec(spec, where, fail) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    fail(`${where} 必须是 JSON 对象`);
  }
  if (spec.text !== undefined && typeof spec.text !== 'string') fail(`${where}.text 必须是字符串`);
  if (spec.parts !== undefined && !Array.isArray(spec.parts)) fail(`${where}.parts 必须是数组`);
  if (spec.functionCalls !== undefined) {
    if (!Array.isArray(spec.functionCalls)) fail(`${where}.functionCalls 必须是数组`);
    for (const fc of spec.functionCalls) {
      if (!fc || typeof fc !== 'object' || typeof fc.name !== 'string' || !fc.name) {
        fail(`${where}.functionCalls 每项都需要字符串 name`);
      }
    }
  }
  if (spec.usageMetadata !== undefined && (typeof spec.usageMetadata !== 'object' || Array.isArray(spec.usageMetadata))) {
    fail(`${where}.usageMetadata 必须是对象`);
  }
}

function loadFakeScript(file, fail) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
  } catch (e) {
    fail(`--fake-script 读取/解析失败：${redactText(e instanceof Error ? e.message : String(e))}`);
  }
  if (Array.isArray(raw)) {
    raw.responses.forEach((spec, i) => validateFakeSpec(spec, `responses[${i}]`, fail));
    return { responses: raw.responses, checkpoint: { text: 'FAKE_TITLE' }, default: { text: 'FAKE_DONE' } };
  }
  if (!raw || typeof raw !== 'object') fail('--fake-script 必须是对象或数组');
  if (!Array.isArray(raw.responses)) fail('--fake-script 缺少 responses 数组');
  raw.responses.forEach((spec, i) => validateFakeSpec(spec, `responses[${i}]`, fail));
  if (raw.checkpoint !== undefined) validateFakeSpec(raw.checkpoint, 'checkpoint', fail);
  if (raw.default !== undefined) validateFakeSpec(raw.default, 'default', fail);
  return {
    responses: raw.responses,
    checkpoint: raw.checkpoint || { text: 'FAKE_TITLE' },
    default: raw.default || { text: 'FAKE_DONE' },
  };
}

function buildFakeGeminiResponse(spec, modelName) {
  const parts = [];
  if (typeof spec.text === 'string') parts.push({ text: spec.text });
  if (Array.isArray(spec.parts)) parts.push(...spec.parts);
  if (Array.isArray(spec.functionCalls)) {
    for (const fc of spec.functionCalls) {
      parts.push({ functionCall: { name: fc.name, args: fc.args && typeof fc.args === 'object' ? fc.args : {} } });
    }
  }
  if (parts.length === 0) parts.push({ text: 'OK' });
  const usageOverride = spec.usageMetadata || {};
  const promptTokenCount = spec.promptTokenCount ?? usageOverride.promptTokenCount ?? 100;
  const candidatesTokenCount = spec.candidatesTokenCount ?? usageOverride.candidatesTokenCount ?? 5;
  const totalTokenCount =
    spec.totalTokenCount ?? usageOverride.totalTokenCount ?? (promptTokenCount + candidatesTokenCount);
  return {
    candidates: [
      {
        content: { role: 'model', parts },
        finishReason: spec.finishReason ?? 'STOP',
        index: 0,
      },
    ],
    usageMetadata: {
      promptTokenCount,
      candidatesTokenCount,
      totalTokenCount,
      ...usageOverride,
    },
    modelVersion: modelName,
    responseId: 'fake-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
  };
}

function describeFakeSpec(spec) {
  const out = { textChars: typeof spec.text === 'string' ? spec.text.length : 0 };
  if (Array.isArray(spec.functionCalls)) {
    out.functionCalls = spec.functionCalls.map((fc) => ({
      name: fc.name,
      argKeys: fc.args && typeof fc.args === 'object' ? Object.keys(fc.args).sort() : [],
    }));
  }
  if (Array.isArray(spec.parts)) out.partsCount = spec.parts.length;
  if (spec.usageMetadata) out.usageMetadata = spec.usageMetadata;
  if (spec.promptTokenCount !== undefined) out.promptTokenCount = spec.promptTokenCount;
  if (spec.candidatesTokenCount !== undefined) out.candidatesTokenCount = spec.candidatesTokenCount;
  if (spec.totalTokenCount !== undefined) out.totalTokenCount = spec.totalTokenCount;
  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.agy) fail('缺少 --agy');
  if (!opts.geminiDir) fail('缺少 --gemini-dir');
  if (!opts.appDataDir) fail('缺少 --app-data-dir');
  if (!opts.out) fail('缺少 --out');
  if (!isFile(opts.agy)) fail(`--agy 指向的文件不存在：${redactText(opts.agy)}`);
  if (opts.agentFile && !opts.agent) fail('--agent-file 需要同时传 --agent');
  if (opts.agent && !/^[A-Za-z0-9._-]+$/.test(opts.agent)) fail('--agent 名称不合法');
  if (opts.fakeText !== undefined && opts.fakeScript !== undefined) {
    fail('--fake-text 与 --fake-script 不能同时使用');
  }
  if (opts.elicitationResponse !== undefined) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(path.resolve(opts.elicitationResponse), 'utf8'));
    } catch (e) {
      fail(`--elicitation-response 读取/解析失败：${redactText(e instanceof Error ? e.message : String(e))}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      fail('--elicitation-response 必须是 JSON 对象');
    }
    opts.elicitationResponseObj = parsed;
  }

  const agy = path.resolve(opts.agy);
  const geminiDir = path.resolve(opts.geminiDir);
  const outDir = path.resolve(opts.out);
  const cwd = path.resolve(opts.cwd || process.cwd());
  const appDataDir = opts.appDataDir;

  fs.mkdirSync(outDir, { recursive: true });

  const acctDir = path.join(geminiDir, appDataDir);
  const tokenDest = path.join(acctDir, 'antigravity-oauth-token');
  if (opts.tokenFile) {
    const src = path.resolve(opts.tokenFile);
    if (!isFile(src)) fail(`--token-file 指向的文件不存在：${redactText(src)}`);
    fs.mkdirSync(acctDir, { recursive: true });
    fs.copyFileSync(src, tokenDest);
  }
  if (!isFile(tokenDest)) {
    fail(`隔离目录中缺少令牌文件（请用 --token-file 复制，或预置到 ${redactText(tokenDest)}）`);
  }

  if (opts.agent) {
    const agentMd = path.join(geminiDir, 'config', 'agents', opts.agent + '.md');
    if (opts.agentFile) {
      const src = path.resolve(opts.agentFile);
      if (!isFile(src)) fail(`--agent-file 指向的文件不存在：${redactText(src)}`);
      fs.mkdirSync(path.dirname(agentMd), { recursive: true });
      fs.copyFileSync(src, agentMd);
    }
    if (!isFile(agentMd)) {
      fail(`未找到 agent 定义文件（请用 --agent-file 安装，或预置到 ${redactText(agentMd)}）`);
    }
  }

  const newParams = { cwd, mcpServers: [] };
  if (opts.append) {
    newParams._meta = { antigravity: { systemPrompt: { append: opts.systemAppend } } };
  }
  if (opts.newParamsFile) {
    let extra;
    try {
      extra = JSON.parse(fs.readFileSync(path.resolve(opts.newParamsFile), 'utf8'));
    } catch (e) {
      fail(`--new-params 读取/解析失败：${redactText(e instanceof Error ? e.message : String(e))}`);
    }
    if (!extra || typeof extra !== 'object' || Array.isArray(extra)) {
      fail('--new-params 必须是 JSON 对象');
    }
    Object.assign(newParams, extra);
  }

  const fakeMode = opts.fakeText !== undefined || opts.fakeScript !== undefined;
  const fakeConfig = fakeMode
    ? (opts.fakeScript !== undefined
        ? loadFakeScript(opts.fakeScript, fail)
        : { responses: [], checkpoint: { text: 'FAKE_TITLE' }, default: { text: 'FAKE_DONE' } })
    : null;
  const fakeRequestSummaries = [];
  const fakeResponseLog = [];
  const toolCallDetails = [];
  const functionResponseDetails = [];
  let fakeMainIndex = 0;
  const elicitationReply = opts.elicitationResponseObj || { action: 'cancel' };

  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(CLAUDECODE|CLAUDE_CODE_.*|COSYEE_.*|AGY_CLI_.*|ANTHROPIC_.*|OPENAI_.*)$/i.test(k)) delete env[k];
  }
  env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';

  let captureResolve;
  let captureResolved = false;
  const captured = new Promise((resolve) => {
    captureResolve = resolve;
  });
  let proxyAgent;
  const proxy = (env.HTTPS_PROXY || env.https_proxy || '').trim();
  if (proxy) {
    try {
      proxyAgent = new https.Agent({ proxyEnv: { HTTPS_PROXY: proxy } });
    } catch {
      proxyAgent = undefined;
    }
  }

  const { server, port } = await startHttpServer(async (req, res) => {
    const body = await readBody(req);
    const urlStr = req.url || '/';
    if (/generateContent/i.test(urlStr)) {
      let json = null;
      try {
        json = JSON.parse(body.toString('utf8'));
      } catch {
        /* ignore */
      }
      if (fakeMode) {
        const at = new Date().toISOString();
        const isStream = /streamGenerateContent/i.test(urlStr);
        const requestType = json && typeof json === 'object' ? (json.requestType ?? null) : null;
        const modelName =
          json && typeof json === 'object' && typeof json.model === 'string' ? json.model : 'gemini-4-neon-high';
        let spec;
        if (requestType === 'checkpoint') {
          spec = fakeConfig.checkpoint;
        } else if (opts.fakeText !== undefined) {
          spec = { text: opts.fakeText };
        } else {
          spec = fakeConfig.responses[fakeMainIndex] || fakeConfig.default;
          fakeMainIndex++;
        }
        if (json && typeof json === 'object') {
          const reqSummary = summarize(json, at, opts.append ? opts.systemAppend : '');
          reqSummary.index = fakeRequestSummaries.length;
          reqSummary.stream = isStream;
          fakeRequestSummaries.push(reqSummary);
        }
        if (opts.recordDetails && json && Array.isArray(json.request?.contents)) {
          for (const content of json.request.contents) {
            const parts = Array.isArray(content?.parts) ? content.parts : [];
            for (const part of parts) {
              if (part && part.functionResponse) {
                functionResponseDetails.push({
                  requestIndex: fakeRequestSummaries.length - 1,
                  name: part.functionResponse.name ?? null,
                  id: part.functionResponse.id ?? null,
                  response: part.functionResponse.response ?? null,
                });
              }
            }
          }
        }
        const gemini = buildFakeGeminiResponse(spec, modelName);
        fakeResponseLog.push({
          index: fakeResponseLog.length,
          at,
          requestType,
          model: modelName,
          stream: isStream,
          spec: describeFakeSpec(spec),
          usageMetadata: gemini.usageMetadata,
        });
        const wrapper = { response: gemini, traceId: 'fake-' + (fakeResponseLog.length - 1) };
        if (isStream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          res.write('data: ' + JSON.stringify(wrapper) + '\n\n');
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(wrapper));
        }
        return;
      }
      if (json && json.requestType !== 'checkpoint' && !captureResolved) {
        captureResolved = true;
        captureResolve({ body: json, at: new Date().toISOString() });
      }
      res.writeHead(499, { 'Content-Type': 'application/json' });
      res.end('{"error":{"code":499,"message":"probe_captured"}}');
      return;
    }
    forward(req, res, body, opts.endpoint, proxyAgent);
  });

  const seenUpdates = new Set();
  const availableCommands = new Set();
  const agentChunks = [];
  const serverRequestSummaries = [];
  const onNotify = (msg) => {
    if (msg.method !== 'session/update') return;
    const u = msg.params?.update;
    if (typeof u?.sessionUpdate === 'string') seenUpdates.add(u.sessionUpdate);
    if (u?.sessionUpdate === 'agent_message_chunk') {
      const content = u.content;
      const text =
        typeof content?.text === 'string'
          ? content.text
          : Array.isArray(content?.parts)
            ? content.parts.map((p) => (typeof p?.text === 'string' ? p.text : JSON.stringify(p))).join('')
            : '';
      if (text) agentChunks.push(text);
    }
    if (u?.sessionUpdate === 'available_commands_update' && Array.isArray(u.availableCommands)) {
      for (const c of u.availableCommands) {
        if (c && typeof c.name === 'string') availableCommands.add(c.name);
      }
    }
    if (opts.recordDetails && (u?.sessionUpdate === 'tool_call' || u?.sessionUpdate === 'tool_call_update')) {
      const item = {
        sessionUpdate: u.sessionUpdate,
        toolCallId: u.toolCallId ?? null,
        title: u.title ?? null,
        kind: u.kind ?? null,
        status: u.status ?? null,
      };
      if (u.rawOutput !== undefined) {
        item.rawOutput = redactText(typeof u.rawOutput === 'string' ? u.rawOutput : JSON.stringify(u.rawOutput));
      }
      if (u.content !== undefined) {
        item.content = redactText(typeof u.content === 'string' ? u.content : JSON.stringify(u.content));
      }
      toolCallDetails.push(item);
    }
  };
  const onRequest = (msg, respond) => {
    const entry = {
      method: msg.method,
      paramKeys: msg.params && typeof msg.params === 'object' ? Object.keys(msg.params).sort() : [],
    };
    if (msg.method === 'session/request_permission') {
      entry.toolCallName = msg.params?.toolCall?.name ?? null;
      entry.optionKinds = Array.isArray(msg.params?.options) ? msg.params.options.map((o) => o?.kind ?? null) : [];
      entry.response = { outcome: { outcome: 'cancelled' } };
      serverRequestSummaries.push(entry);
      respond({ outcome: { outcome: 'cancelled' } });
    } else if (msg.method === 'elicitation/create') {
      entry.mode = msg.params?.mode ?? null;
      entry.messageChars = typeof msg.params?.message === 'string' ? msg.params.message.length : 0;
      entry.schemaPropertyKeys =
        msg.params?.requestedSchema?.properties && typeof msg.params.requestedSchema.properties === 'object'
          ? Object.keys(msg.params.requestedSchema.properties).sort()
          : [];
      entry.response = elicitationReply;
      if (opts.recordDetails) {
        entry.message = typeof msg.params?.message === 'string' ? msg.params.message : null;
        entry.requestedSchema = msg.params?.requestedSchema ?? null;
        entry.hasSessionId = typeof msg.params?.sessionId === 'string';
        entry.hasToolCallId = typeof msg.params?.toolCallId === 'string';
      }
      serverRequestSummaries.push(entry);
      respond(elicitationReply);
    } else {
      entry.response = {};
      serverRequestSummaries.push(entry);
      respond({});
    }
  };

  const cliArgs = ['acp', '--dangerously-skip-permissions', '--disable-telemetry'];
  if (opts.agent) cliArgs.push('--agent', opts.agent);
  cliArgs.push(
    '--gemini-dir', geminiDir,
    '--app-data-dir', appDataDir,
    '--cloud_code_endpoint', `http://127.0.0.1:${port}`,
  );

  let proc;
  let timer;
  let exitCode = 0;
  try {
    proc = spawnBin(agy, cliArgs, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderrBytes = 0;
    proc.stderr.on('data', (d) => {
      stderrBytes += d.length;
    });

    const rpc = createRpcClient(proc, onRequest, onNotify);
    await rpc.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: opts.elicitation ? { elicitation: { form: true } } : {},
    });
    const sess = await rpc.request('session/new', newParams);
    if (!sess || typeof sess.sessionId !== 'string' || !sess.sessionId) {
      throw new Error('session/new 未返回 sessionId');
    }
    const promptPromise = rpc
      .request('session/prompt', {
        sessionId: sess.sessionId,
        prompt: [{ type: 'text', text: opts.prompt }],
      })
      .then(
        (result) => ({ ok: true, result }),
        (error) => ({ ok: false, error: redactText(error instanceof Error ? error.message : String(error)) }),
      );

    const timeout = new Promise((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              fakeMode
                ? `等待 session/prompt 结束超时（${opts.timeoutSec}s）`
                : `等待 generateContent 超时（${opts.timeoutSec}s）`,
            ),
          ),
        opts.timeoutSec * 1000,
      );
    });
    const exited = new Promise((_, reject) => {
      proc.once('exit', (code) => {
        reject(new Error(`agy 提前退出（exit=${code}，stderr ${stderrBytes} 字节）`));
      });
    });

    let summary;
    if (fakeMode) {
      const promptOutcome = await Promise.race([promptPromise, timeout, exited]);
      await new Promise((resolve) => setTimeout(resolve, 200));
      const mainSummary =
        fakeRequestSummaries.find((r) => r.requestType !== 'checkpoint') ||
        fakeRequestSummaries[0] ||
        summarize({}, new Date().toISOString(), opts.append ? opts.systemAppend : '');
      const { index: _index, stream: _stream, ...mainFields } = mainSummary;
      summary = {
        ...mainFields,
        mode: 'fake',
        capturedAt: new Date().toISOString(),
        agyPid: proc.pid,
        requests: fakeRequestSummaries,
        fakeResponses: fakeResponseLog,
        promptResult: promptOutcome,
        agentMessageText: redactText(agentChunks.join('')),
        sessionUpdateKinds: [...seenUpdates].sort(),
        availableCommands: [...availableCommands].sort(),
        serverRequests: serverRequestSummaries,
      };
      if (opts.recordDetails) {
        summary.toolCallUpdates = toolCallDetails;
        summary.functionResponses = functionResponseDetails;
      }
      if (!promptOutcome.ok) exitCode = 1;
    } else {
      const raw = await Promise.race([captured, timeout, exited]);
      summary = summarize(raw.body, raw.at, opts.append ? opts.systemAppend : '');
      summary.agyPid = proc.pid;
      summary.sessionUpdateKinds = [...seenUpdates].sort();
      summary.availableCommands = [...availableCommands].sort();
    }
    const fileName = opts.name
      ? path.basename(opts.name)
      : `agy-capture-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    const outFile = path.join(outDir, fileName);
    fs.writeFileSync(outFile, JSON.stringify(summary, null, 2) + '\n', 'utf8');
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    process.stderr.write(`已写入 ${redactText(outFile)}\n`);
    if (fakeMode && summary.promptResult && !summary.promptResult.ok) {
      process.stderr.write('伪造回合失败: ' + summary.promptResult.error + '\n');
    }
  } catch (e) {
    exitCode = 1;
    process.stderr.write('抓取失败: ' + redactText(e instanceof Error ? e.message : String(e)) + '\n');
  } finally {
    clearTimeout(timer);
    killTree(proc);
    await new Promise((resolve) => server.close(() => resolve()));
  }
  process.exit(exitCode);
}

main().catch((e) => {
  process.stderr.write('抓取失败: ' + redactText(e instanceof Error ? e.message : String(e)) + '\n');
  process.exit(1);
});
