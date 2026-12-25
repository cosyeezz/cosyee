// 委派后端首请求探测的共享工具与纯函数解析/对比模块（零依赖，Node 20+）
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

// 插件命令继承父 CLI 的网关环境，端口 1 是服务端的阻断占位。
export function googleAgent(env) {
  const proxy = (env.HTTPS_PROXY || env.https_proxy || '').trim();
  const port = /^http:\/\/127\.0\.0\.1:(\d+)\/?$/.exec(proxy)?.[1];
  if (env.NODE_USE_ENV_PROXY === '1' && (!port || Number(port) <= 1 || Number(port) > 65535)) {
    throw new Error('HTTPS_PROXY 网关未就绪');
  }
  if (!proxy) return false;
  if (!http.setGlobalProxyFromEnv) throw new Error('Node does not support proxyEnv');
  return new https.Agent({ proxyEnv: { HTTPS_PROXY: proxy } });
}

export const BACKENDS = ['claude', 'codex', 'agy', 'codebuddy', 'dsh', 'kirocli', 'pi'];
export const TUNABLE_BACKENDS = ['claude', 'codex', 'agy', 'codebuddy', 'dsh', 'kirocli'];

export const NATIVE_SUBAGENT_TOOLS = [
  'Agent',
  'Task',
  'SendMessage',
  'ListAgents',
  'ListPeers',
  'TeamCreate',
  'TeamDelete',
];

/** 与服务端代码保持一致的默认禁用/白名单（仅当本地服务不可达时回退使用） */
export const FALLBACK_TUNING_DEFAULTS = {
  claude: {
    kind: 'deny',
    unit: 'tool',
    defaults: [
      'Workflow',
      'ScheduleWakeup',
      'ReportFindings',
      'Skill',
      'CronCreate',
      'CronDelete',
      'CronList',
      'DesignSync',
      'EnterWorktree',
      'ExitWorktree',
      'McpTaskCheck',
      'PushNotification',
      'RemoteTrigger',
    ],
    locked: [...NATIVE_SUBAGENT_TOOLS],
  },
  codex: {
    kind: 'deny',
    unit: 'feature',
    defaults: [
      'computer_use',
      'multi_agent',
      'goals',
      'sleep_tool',
      'plugins',
      'apps',
      'tool_suggest',
      'image_generation',
      'browser_use',
    ],
    locked: ['multi_agent'],
  },
  agy: {
    kind: 'allow',
    unit: 'tool',
    defaults: ['read_file', 'write_file', 'edit_file', 'run_command', 'search_web'],
    locked: [
      'invoke_subagent',
      'define_subagent',
      'manage_subagents',
      'send_message',
      'swarm',
      'run_workflow',
      'enter_plan_mode',
      'exit_plan_mode',
      'submit_plan',
      'ask_question',
    ],
  },
  codebuddy: {
    kind: 'deny',
    unit: 'tool',
    defaults: [
      'Agent', 'Task', 'TeamCreate', 'TeamDelete', 'SendMessage',
      'TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList', 'TaskStop', 'TaskOutput',
      'CronCreate', 'CronDelete', 'CronList',
      'Workflow', 'WorkflowDone',
      'EnterPlanMode', 'ExitPlanMode', 'EnterWorktree', 'LeaveWorktree',
      'PushNotification', 'AskUserQuestion', 'ReportFindings',
      'ImageGen', 'VideoGen', 'Artifact', 'ArtifactControl', 'LibraryUpload',
      'Skill',
      'ListAgents', 'InterruptAgent',
      'CreateColleague', 'ManageColleague', 'DeleteColleague', 'ListColleagues', 'MessageColleague',
      'CreateChannel', 'ManageChannel', 'SpeakInChannel', 'ChannelTasks',
      'A2AGetAgentCard', 'A2ASendMessage', 'A2AGetTask', 'A2ACancelTask',
      'SkillManage', 'REPL',
    ],
    locked: [
      'Agent', 'Task', 'TeamCreate', 'TeamDelete', 'SendMessage',
      'Workflow', 'WorkflowDone',
      'EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion',
      'Skill',
      'ListAgents', 'InterruptAgent',
      'CreateColleague', 'ManageColleague', 'DeleteColleague', 'ListColleagues', 'MessageColleague',
      'CreateChannel', 'ManageChannel', 'SpeakInChannel', 'ChannelTasks',
      'A2AGetAgentCard', 'A2ASendMessage', 'A2AGetTask', 'A2ACancelTask',
      'SkillManage', 'REPL',
    ],
  },
  dsh: {
    kind: 'deny',
    unit: 'plugin',
    defaults: [
      'subagent',
      'agent-team',
      'tool-agent-team',
      'subagent-spawn-in-process',
      'subagent-fork-in-process',
      'tool-subagent-control',
      'tool-subagent',
      'tool-subagent-fork',
      'workflow-ptc',
      'tool-workflow',
      'session-log-deepseek',
      'session-telemetry-otel',
      'otel',
      'goal',
      'tool-goal',
      'goal-round-driver',
      'command-goal',
      'plan-mode',
      'user-questions',
      'skill',
      'skill-filesystem',
      'tool-skill',
      'tool-todo',
      'upstream-skills',
    ],
    locked: [
      'subagent',
      'agent-team',
      'tool-agent-team',
      'subagent-spawn-in-process',
      'subagent-fork-in-process',
      'tool-subagent-control',
      'tool-subagent',
      'tool-subagent-fork',
      'workflow-ptc',
      'tool-workflow',
      'plan-mode',
      'user-questions',
      'upstream-skills',
    ],
  },
  kirocli: {
    kind: 'deny',
    unit: 'tool',
    defaults: [
      'invoke_sub_agent',
      'delegate',
      'run_workflow',
      'subagent_*',
      'update_session_information',
      'ask_user_question',
      'enter_plan_mode',
      'exit_plan_mode',
      'skill',
    ],
    locked: [
      'invoke_sub_agent',
      'delegate',
      'run_workflow',
      'subagent_*',
      'ask_user_question',
      'enter_plan_mode',
      'exit_plan_mode',
      'skill',
    ],
  },
};

export const DELEGATE_ROLE_PROMPT =
  '你是被上级会话委派的子代理（subagent / 执行者），不是主会话，也不是编排者。请直接使用现有工具完成分配的任务。';

/** 从本机 agent-api.json 读取地址与令牌（优先 COSYEE_AGENT_API_FILE，其次 COSYEE_HOME / homedir / USERPROFILE） */
export function readAgentApiFile(env = process.env, homedir = os.homedir()) {
  const candidates = [];
  const explicit = (env.COSYEE_AGENT_API_FILE || '').trim();
  if (explicit) candidates.push(explicit);
  const dataHome = (env.COSYEE_HOME || '').trim();
  if (dataHome) candidates.push(path.join(dataHome, 'agent-api.json'));
  if (homedir) candidates.push(path.join(homedir, '.cosyee', 'agent-api.json'));
  const up = (env.USERPROFILE || '').trim();
  if (up && up !== homedir) candidates.push(path.join(up, '.cosyee', 'agent-api.json'));
  let url = '';
  let token = '';
  for (const file of candidates) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const data = JSON.parse(raw);
      if (!url && typeof data?.url === 'string') url = data.url.trim().replace(/\/+$/, '');
      if (!token && typeof data?.token === 'string') token = data.token.trim();
      if (url && token) break;
    } catch {
      // 文件不存在或损坏，继续尝试下一个位置
    }
  }
  return { apiUrl: url, token };
}

/** 读取本机 API 地址与令牌：环境变量优先，缺失时读 agent-api.json */
export function loadAgentApi(env = process.env, homedir = os.homedir()) {
  const envUrl = (env.COSYEE_API_URL || '').trim().replace(/\/+$/, '');
  const envTok = (env.COSYEE_AGENT_TOKEN || '').trim();
  let apiUrl = envUrl;
  let token = envTok;
  if (!apiUrl || !token) {
    const file = readAgentApiFile(env, homedir);
    if (!apiUrl) apiUrl = file.apiUrl;
    if (!token) token = file.token;
  }
  return { apiUrl, token, tokenFromEnv: Boolean(envTok) };
}

/** 调用本机代理 API；返回解析后的 JSON */
export async function callAgentApi(method, pathname, body) {
  const api = loadAgentApi();
  if (!api.apiUrl || !api.token) {
    throw new Error('未找到本机服务配置（agent-api.json），且未设置 COSYEE_API_URL / COSYEE_AGENT_TOKEN');
  }
  const bodyText = body !== undefined ? JSON.stringify(body) : undefined;
  const makeInit = (tok) => {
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
  };
  let res;
  try {
    res = await fetch(api.apiUrl + pathname, makeInit(api.token));
    if ((res.status === 401 || res.status === 403) && api.tokenFromEnv) {
      const fresh = readAgentApiFile();
      if (fresh.apiUrl && fresh.token && (fresh.apiUrl !== api.apiUrl || fresh.token !== api.token)) {
        await res.body?.cancel?.().catch(() => {});
        res = await fetch(fresh.apiUrl + pathname, makeInit(fresh.token));
      }
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`无法连接本地服务：${msg}`);
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const errMsg =
      (data && typeof data.error === 'string' && data.error) ||
      (data && data.error && typeof data.error.message === 'string' && data.error.message) ||
      `请求失败（HTTP ${res.status}）`;
    throw new Error(errMsg);
  }
  return data;
}

/** 读取某个后端当前生效的禁用/白名单；服务不可达时回退到内置默认值 */
export async function resolveEffectiveTuning(backend) {
  const fallback = FALLBACK_TUNING_DEFAULTS[backend];
  if (!fallback) {
    return { source: 'none', kind: null, unit: null, effective: [], locked: [] };
  }
  try {
    const res = await callAgentApi('GET', '/api/delegate/agent/tuning');
    const info = res?.data?.backends?.[backend];
    if (info && Array.isArray(info.effective)) {
      return {
        source: 'api',
        kind: info.kind ?? fallback.kind,
        unit: info.unit ?? fallback.unit,
        effective: info.effective.filter((x) => typeof x === 'string'),
        locked: Array.isArray(info.locked) ? info.locked.filter((x) => typeof x === 'string') : [],
      };
    }
  } catch {
    // 服务未启动或不可达，使用内置默认名单
  }
  return {
    source: 'fallback',
    kind: fallback.kind,
    unit: fallback.unit,
    effective: [...fallback.defaults],
    locked: [...(fallback.locked ?? [])],
  };
}

/** 杀掉子进程及整个进程树（Windows 用 taskkill /T /F） */
export function killProcessTree(pid) {
  if (!pid || typeof pid !== 'number') return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      });
    } catch {
      // 忽略已退出的进程
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // 已退出
    }
  }
}

export function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** 在 PATH 与给定候选路径中查找可执行文件 */
export function findInPath(names, extraCandidates = [], platform = process.platform) {
  const nameList = Array.isArray(names) ? names : [names];
  const isWin = platform === 'win32';
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts = isWin ? ['.exe', '.cmd', '.bat', ''] : [''];

  for (const name of nameList) {
    if (path.isAbsolute(name) && isFile(name)) return name;
    for (const dir of dirs) {
      const hasExt = /\.[a-z0-9]+$/i.test(name);
      const tryExts = hasExt ? [''] : exts;
      for (const ext of tryExts) {
        const full = path.join(dir, name + ext);
        if (isFile(full)) return full;
      }
    }
  }
  for (const cand of extraCandidates) {
    if (cand && isFile(cand)) return cand;
  }
  return null;
}

/** 估算 token 数（中文按 1.5 字/token，其余按 3.5 字/token） */
export function estimateTokens(text) {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
  }
  const other = text.length - cjk;
  return Math.round(other / 3.5 + cjk / 1.5);
}

/** 统一把工具条目整理成 { name, chars, descChars, schemaChars, desc } */
function makeToolEntry(name, rawObj, descText, schemaObj) {
  const fullStr = JSON.stringify(rawObj);
  const desc = typeof descText === 'string' ? descText : '';
  const schemaStr = schemaObj !== undefined ? JSON.stringify(schemaObj) : '';
  const firstLine = desc.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
  return {
    name: String(name || '(unnamed)'),
    chars: fullStr.length,
    descChars: desc.length,
    schemaChars: schemaStr.length,
    desc: firstLine,
  };
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          if (typeof part.text === 'string') return part.text;
          if (typeof part.content === 'string') return part.content;
        }
        return JSON.stringify(part);
      })
      .join('\n');
  }
  if (content == null) return '';
  return JSON.stringify(content);
}

function finalizeSummary({ backend, model, tools, systemSegments, firstMessageSegments }) {
  const sortedTools = [...tools].sort((a, b) => b.chars - a.chars || a.name.localeCompare(b.name));
  const toolsTotalChars = sortedTools.reduce((sum, t) => sum + t.chars, 0);
  const systemPromptChars = systemSegments.reduce((sum, s) => sum + s.chars, 0);
  const firstMessageChars = firstMessageSegments.reduce((sum, s) => sum + s.chars, 0);
  const totalChars = toolsTotalChars + systemPromptChars + firstMessageChars;
  return {
    ok: true,
    backend,
    model: model || null,
    tools: sortedTools,
    toolsCount: sortedTools.length,
    toolsTotalChars,
    systemPromptChars,
    systemSegments,
    firstMessageChars,
    firstMessageSegments,
    totalChars,
    estimatedTokens: Math.round(totalChars / 3.5),
  };
}

/** 解析 Claude (/v1/messages) 首请求 */
export function summarizeClaude(req) {
  const body = req && typeof req === 'object' ? req : {};
  const tools = (Array.isArray(body.tools) ? body.tools : []).map((t) =>
    makeToolEntry(t?.name || t?.type, t, t?.description, t?.input_schema ?? t?.inputSchema),
  );

  const systemSegments = [];
  if (typeof body.system === 'string' && body.system) {
    systemSegments.push({ label: 'system', chars: body.system.length });
  } else if (Array.isArray(body.system)) {
    body.system.forEach((blk, idx) => {
      const txt = typeof blk === 'string' ? blk : (typeof blk?.text === 'string' ? blk.text : JSON.stringify(blk));
      systemSegments.push({ label: `system[${idx}]`, chars: txt.length });
    });
  }

  const firstMessageSegments = [];
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  if (msgs.length > 0) {
    const first = msgs[0];
    if (Array.isArray(first?.content)) {
      first.content.forEach((blk, idx) => {
        const txt = typeof blk === 'string' ? blk : (typeof blk?.text === 'string' ? blk.text : JSON.stringify(blk));
        let label = `${first.role || 'user'}[${idx}]`;
        if (txt.includes('available-deferred-tools') || txt.includes('deferred tools')) label += ':deferred-tools';
        else if (txt.includes('<system-reminder>')) label += ':system-reminder';
        firstMessageSegments.push({ label, chars: txt.length });
      });
    } else {
      const txt = contentToText(first?.content);
      firstMessageSegments.push({ label: first?.role || 'user', chars: txt.length });
    }
  }

  return finalizeSummary({
    backend: 'claude',
    model: typeof body.model === 'string' ? body.model : null,
    tools,
    systemSegments,
    firstMessageSegments,
  });
}

/** 解析 Codex (OpenAI Responses API) 首请求 */
export function summarizeCodex(req) {
  const body = req && typeof req === 'object' ? req : {};
  const tools = [];

  for (const t of Array.isArray(body.tools) ? body.tools : []) {
    tools.push(makeToolEntry(t?.name || t?.type, t, t?.description, t?.parameters ?? t?.format));
  }

  const systemSegments = [];
  if (typeof body.instructions === 'string' && body.instructions) {
    systemSegments.push({ label: 'instructions', chars: body.instructions.length });
  }

  const firstMessageSegments = [];
  const input = Array.isArray(body.input) ? body.input : [];
  input.forEach((item, idx) => {
    if (item?.type === 'additional_tools') {
      for (const ns of Array.isArray(item.tools) ? item.tools : []) {
        if (ns?.type === 'namespace' && Array.isArray(ns.tools)) {
          for (const t of ns.tools) {
            const fullName = ns.name ? `${ns.name}.${t?.name || t?.type}` : (t?.name || t?.type);
            tools.push(makeToolEntry(fullName, t, t?.description, t?.parameters));
          }
        } else {
          tools.push(makeToolEntry(ns?.name || ns?.type, ns, ns?.description, ns?.parameters));
        }
      }
      return;
    }
    const txt = contentToText(item?.content);
    const role = item?.role || item?.type || `item[${idx}]`;
    if (role === 'developer' || role === 'system') {
      systemSegments.push({ label: `${role}[${idx}]`, chars: txt.length });
    } else {
      firstMessageSegments.push({ label: `${role}[${idx}]`, chars: txt.length });
    }
  });

  return finalizeSummary({
    backend: 'codex',
    model: typeof body.model === 'string' ? body.model : null,
    tools,
    systemSegments,
    firstMessageSegments,
  });
}

/** 解析 Antigravity (Gemini generateContent) 首请求 */
export function summarizeAgy(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const req = data.request && typeof data.request === 'object' ? data.request : data;

  const funcDecls = (Array.isArray(req.tools) ? req.tools : []).flatMap((t) =>
    Array.isArray(t?.functionDeclarations) ? t.functionDeclarations : [],
  );
  const tools = funcDecls.map((t) =>
    makeToolEntry(t?.name, t, t?.description, t?.parameters ?? t?.parametersJsonSchema),
  );

  const systemSegments = [];
  const sysParts = Array.isArray(req.systemInstruction?.parts) ? req.systemInstruction.parts : [];
  sysParts.forEach((p, idx) => {
    const txt = typeof p?.text === 'string' ? p.text : JSON.stringify(p);
    systemSegments.push({ label: `systemInstruction[${idx}]`, chars: txt.length });
  });

  const firstMessageSegments = [];
  const contents = Array.isArray(req.contents) ? req.contents : [];
  if (contents.length > 0) {
    const first = contents[0];
    const parts = Array.isArray(first?.parts) ? first.parts : [];
    parts.forEach((p, idx) => {
      const txt = typeof p?.text === 'string' ? p.text : JSON.stringify(p);
      firstMessageSegments.push({ label: `${first?.role || 'user'}[${idx}]`, chars: txt.length });
    });
  }

  return finalizeSummary({
    backend: 'agy',
    model: typeof data.model === 'string' ? data.model : (typeof req.model === 'string' ? req.model : null),
    tools,
    systemSegments,
    firstMessageSegments,
  });
}

/** 解析 Chat Completions / Anthropic-Messages 形态的首请求（codebuddy / dsh / pi 共用） */
export function summarizeOpenAiChat(backend, req) {
  const body = req && typeof req === 'object' ? req : {};
  const tools = (Array.isArray(body.tools) ? body.tools : []).map((t) => {
    const fn = t?.function && typeof t.function === 'object' ? t.function : t;
    return makeToolEntry(
      fn?.name || t?.name || t?.type,
      t,
      fn?.description,
      fn?.parameters ?? fn?.input_schema ?? fn?.inputSchema ?? t?.input_schema,
    );
  });

  const systemSegments = [];
  if (typeof body.system === 'string' && body.system) {
    systemSegments.push({ label: 'system', chars: body.system.length });
  } else if (Array.isArray(body.system)) {
    body.system.forEach((blk, idx) => {
      const txt = typeof blk === 'string' ? blk : (typeof blk?.text === 'string' ? blk.text : JSON.stringify(blk));
      systemSegments.push({ label: `system[${idx}]`, chars: txt.length });
    });
  }

  const firstMessageSegments = [];
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  msgs.forEach((m, idx) => {
    const role = m?.role || `msg[${idx}]`;
    const isSys = role === 'system' || role === 'developer';
    const target = isSys ? systemSegments : firstMessageSegments;
    if (Array.isArray(m?.content)) {
      m.content.forEach((blk, ci) => {
        const txt = typeof blk === 'string' ? blk : (typeof blk?.text === 'string' ? blk.text : JSON.stringify(blk));
        target.push({ label: `${role}[${idx}.${ci}]`, chars: txt.length });
      });
    } else {
      const txt = contentToText(m?.content);
      target.push({ label: `${role}[${idx}]`, chars: txt.length });
    }
  });

  return finalizeSummary({
    backend,
    model: typeof body.model === 'string' ? body.model : null,
    tools,
    systemSegments,
    firstMessageSegments,
  });
}

export const summarizeCodebuddy = (req) => summarizeOpenAiChat('codebuddy', req);
export const summarizeDsh = (req) => summarizeOpenAiChat('dsh', req);
export const summarizePi = (req) => summarizeOpenAiChat('pi', req);

/** 解析 Kiro CLI (KIRO_DUMP_REQUESTS) 首请求 */
export function summarizeKirocli(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const cs = data.request?.conversationState || data.conversationState || data;
  const curUser = cs?.currentMessage?.userInputMessage || {};
  const ctx = curUser.userInputMessageContext || {};
  const rawTools = Array.isArray(ctx.tools) ? ctx.tools : [];

  const tools = rawTools.map((t) => {
    const spec = t?.toolSpecification || t;
    return makeToolEntry(spec?.name, t, spec?.description, spec?.inputSchema);
  });

  const systemSegments = [];
  const firstMessageSegments = [];
  const hist = Array.isArray(cs?.history) ? cs.history : [];
  hist.forEach((h, idx) => {
    const u = h?.userInputMessage?.content;
    const a = h?.assistantResponseMessage?.content;
    if (typeof u === 'string' && u.length) {
      const target = idx === 0 ? systemSegments : firstMessageSegments;
      target.push({ label: `history[${idx}].user`, chars: u.length });
    }
    if (typeof a === 'string' && a.length) {
      firstMessageSegments.push({ label: `history[${idx}].assistant`, chars: a.length });
    }
  });

  const curContent = typeof curUser.content === 'string' ? curUser.content : '';
  if (hist.length === 0) {
    systemSegments.push({ label: 'currentMessage', chars: curContent.length });
  } else {
    firstMessageSegments.push({ label: 'currentMessage', chars: curContent.length });
  }

  return finalizeSummary({
    backend: 'kirocli',
    model: typeof curUser.modelId === 'string' ? curUser.modelId : null,
    tools,
    systemSegments,
    firstMessageSegments,
  });
}

/** 按后端名分发解析 */
export function summarizeRequest(backend, rawReq) {
  switch (backend) {
    case 'claude':
      return summarizeClaude(rawReq);
    case 'codex':
      return summarizeCodex(rawReq);
    case 'agy':
      return summarizeAgy(rawReq);
    case 'codebuddy':
      return summarizeCodebuddy(rawReq);
    case 'dsh':
      return summarizeDsh(rawReq);
    case 'kirocli':
      return summarizeKirocli(rawReq);
    case 'pi':
      return summarizePi(rawReq);
    default:
      throw new Error(`未知后端: ${backend}`);
  }
}

/** 基线文件路径：默认 ~/.cosyee/delegate-probe/<backend>.json */
export function baselinePath(backend, baseDir = path.join(os.homedir(), '.cosyee', 'delegate-probe')) {
  return path.join(baseDir, `${backend}.json`);
}

/** 纯函数对比：基线摘要 vs 当前摘要 */
export function diffSummaries(baseline, current) {
  const curTools = Array.isArray(current?.tools) ? current.tools : [];
  const baseTools = Array.isArray(baseline?.tools) ? baseline.tools : [];

  const curMap = new Map(curTools.map((t) => [t.name, t]));
  const baseMap = new Map(baseTools.map((t) => [t.name, t]));

  const hasBaseline = Boolean(baseline && typeof baseline === 'object');
  const addedTools = [];
  const removedTools = [];
  const changedTools = [];
  let unchangedToolsCount = 0;

  for (const [name, cur] of curMap) {
    const prev = baseMap.get(name);
    if (!prev) {
      addedTools.push({ name, chars: cur.chars, desc: cur.desc || '' });
    } else if (prev.chars !== cur.chars || (prev.desc || '') !== (cur.desc || '')) {
      changedTools.push({
        name,
        beforeChars: prev.chars,
        afterChars: cur.chars,
        deltaChars: cur.chars - prev.chars,
      });
    } else {
      unchangedToolsCount++;
    }
  }

  for (const [name, prev] of baseMap) {
    if (!curMap.has(name)) {
      removedTools.push({ name, chars: prev.chars, desc: prev.desc || '' });
    }
  }

  addedTools.sort((a, b) => b.chars - a.chars || a.name.localeCompare(b.name));
  removedTools.sort((a, b) => b.chars - a.chars || a.name.localeCompare(b.name));
  changedTools.sort((a, b) => Math.abs(b.deltaChars) - Math.abs(a.deltaChars) || a.name.localeCompare(b.name));

  const delta = (before, after) => {
    const b = typeof before === 'number' ? before : 0;
    const a = typeof after === 'number' ? after : 0;
    return { before: b, after: a, delta: a - b };
  };

  return {
    ok: true,
    backend: current?.backend || baseline?.backend || null,
    hasBaseline,
    toolsCount: delta(baseline?.toolsCount, current?.toolsCount),
    toolsTotalChars: delta(baseline?.toolsTotalChars, current?.toolsTotalChars),
    systemPromptChars: delta(baseline?.systemPromptChars, current?.systemPromptChars),
    firstMessageChars: delta(baseline?.firstMessageChars, current?.firstMessageChars),
    totalChars: delta(baseline?.totalChars, current?.totalChars),
    addedTools,
    removedTools,
    changedTools,
    unchangedToolsCount,
  };
}
