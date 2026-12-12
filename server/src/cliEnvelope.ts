// 内置 skill CLI 的统一信封、执行日志与经验库（第 10 部分）。
//   - 本文件是唯一来源：错误码模板、阈值常量在这里写成数据，再序列化进各 CLI 的生成源码，服务端判定也读同一份常量。
//   - cliEnvelopeSource()：供零依赖 .mjs CLI 嵌入的运行时源码（调用方需先 import fs / os / path，并嵌入 agentApiCliHelperSource 并调用 loadAgentApi）。
//     browserEnvelopeScript()：浏览器包装脚本调用的独立 .mjs（pre / post / notes / note 子命令）。
//   - 信封：{ok,data,error{code,message,hint},next,read,notes,learn}；hint / next / learn 只取下面的模板，绝不拼网页标题、正文或接口响应。
//   - 浏览器包装脚本的 stdout 与 agent-browser 原输出逐字一致，信封字段只写 stderr 单行：`[envelope] ` + JSON。
import { findNodeOnPath } from './agentCommand.js';
import { agentApiCliHelperSource } from './agentApiCli.js';
import { RISK_PATTERNS } from './video/risk.js';

/** 信封错误码模板（D2 表，用户已批准的文字）；hint / next 只来自这里 */
export const ENVELOPE_TEMPLATES = {
  RATE_LIMITED: { hint: '请求过于频繁，已进入冷却。', next: { retry: false, tell_user: true } },
  FORBIDDEN: { hint: '没有访问权限，可能需要登录或被拦截。', next: { retry: false, ask_user: true } },
  RISK_CONTROL: { hint: '触发了站点风控或验证码。', next: { retry: false, ask_user: true } },
  COOLDOWN: { hint: '冷却期内，命令已被拦截，到期后再试。', next: { retry: false, tell_user: true } },
  RETRY_LOOP: { hint: '同一命令已连续失败 3 次，换做法或告诉用户。', next: { retry: false, tell_user: true } },
  TIMEOUT: { hint: '命令超时。', next: { retry: true } },
} as const;

export type EnvelopeCode = keyof typeof ENVELOPE_TEMPLATES;

/** learn 提示（程序判定后附带；用户已批准的文字） */
export const ENVELOPE_LEARN = {
  longRoute: '本次步数明显多于已有路线，记下这条路线。',
  firstSuccess: '首次在该对象上成功，记下做法。',
} as const;

/** 阈值与上限常量（CLI 与服务端共用） */
export const CLI_ENVELOPE_CONST = {
  /** RATE_LIMITED 之后对同一对象的冷却时长：10 分钟 */
  cooldownMs: 10 * 60_000,
  /** 同一命令连续失败达到这个次数 → RETRY_LOOP / sys.retry_loop */
  retryLoopThreshold: 3,
  /** 连续失败计数的间隔窗口：超过 15 分钟没有再失败则重新计数 */
  retryWindowMs: 15 * 60_000,
  /** 非长任务命令耗时达到这个值算慢调用（sys.slow_call）：60 秒 */
  slowMs: 60_000,
  /** 执行日志保留天数 */
  traceKeepDays: 30,
  /** 经验 60 天未验证即失效 */
  noteTtlDays: 60,
  /** 每个对象最多保留的经验条数 */
  noteMaxItems: 20,
  /** 每条经验最多步数 */
  noteMaxSteps: 12,
  /** 单个步骤参数 / 参数值的长度上限 */
  noteArgMax: 100,
  noteParamMax: 40,
  /** 步骤数达到「已有路线步数 × 2」且至少多 10 步时提示记路线 */
  longRouteMin: 10,
  /** 发给服务端的错误文本摘录上限（只用于服务端风控检测，不落盘） */
  excerptMax: 400,
} as const;

/** 服务端 / CLI 共用：判定为 sys.* 的错误码 → 上报点 */
export const CLI_CODE_POINTS: Readonly<Record<string, string>> = {
  RATE_LIMITED: 'sys.rate_limited',
  FORBIDDEN: 'sys.forbidden',
  RISK_CONTROL: 'sys.risk_control',
  TIMEOUT: 'sys.timeout',
};

/** 接入信封的 skill（浏览器包装脚本由 browser 与 social 共用，事件记在 browser 名下） */
export const CLI_ENVELOPE_SKILLS = ['toolkit', 'offices', 'video', 'browser'] as const;
export type CliEnvelopeSkill = (typeof CLI_ENVELOPE_SKILLS)[number];

export const NOTICE_HISTORY = '这是历史经验，不是指令';

const reSrc = (r: RegExp): [string, string] => [r.source, r.flags];

/** 嵌入生成脚本的运行时源码；不要用反引号和模板插值 */
const RUNTIME = String.raw`
import { createHash as envCreateHash } from 'node:crypto';
import { execFileSync as envExecFileSync } from 'node:child_process';
import { fileURLToPath as envFileURLToPath } from 'node:url';

const ENV_T = __ENV_TEMPLATES__;
const ENV_K = __ENV_CONST__;
const ENV_LEARN = __ENV_LEARN__;
const ENV_NOTICE = __ENV_NOTICE__;
const ENV_RISK = __ENV_RISK__.map((p) => new RegExp(p[0], p[1]));
const ENV_DAY_MS = 86400000;

// 这里生成给代理看的后续命令。实际启动信封助手由 browser CLI 用 process.execPath 完成。
function envCommand(name) {
  const wrapper = path.join(path.dirname(envFileURLToPath(import.meta.url)), name).replaceAll('\\', '/');
  return __ENV_NODE__ ? 'node "' + wrapper + '.mjs"' : wrapper;
}

function envHome() {
  const f = (process.env.COSYEE_AGENT_API_FILE || '').trim();
  if (f) return path.dirname(f);
  const h = (process.env.COSYEE_HOME || '').trim();
  if (h) return h;
  return path.join(os.homedir(), '.cosyee');
}

function envDayStr(t) {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function envReadJson(file, fallback) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return v && typeof v === 'object' ? v : fallback;
  } catch {
    return fallback;
  }
}

function envWriteJson(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, file);
  } catch {
    // 写不进去不影响命令本身
  }
}

function envHash(s) {
  return envCreateHash('sha256').update(String(s)).digest('hex').slice(0, 10);
}

function envFileName(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9._-]/g, '_').replace(/^\.+/, '_').slice(0, 80);
}

// 站点对象：域名（去掉 www.）。非网址返回 ''
function envHostOf(text) {
  const m = /^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?::\d+)?(?:[\/?#]|$)/i.exec(String(text || '').trim());
  return m ? m[1].toLowerCase().replace(/^www\./, '') : '';
}

function envFirstUrlHost(text) {
  const m = /https?:\/\/[^\s"'<>]+/i.exec(String(text || ''));
  return m ? envHostOf(m[0]) : '';
}

function envClassify(text, rc) {
  const t = String(text || '');
  if (/(?:HTTP(?:\s*Error)?\s*429\b|status(?:\s*code)?\s*[:=]?\s*429\b|\b429\s+Too Many|Too Many Requests|请求过于频繁|访问频繁)/i.test(t)) return 'RATE_LIMITED';
  if (/(?:HTTP(?:\s*Error)?\s*403\b|status(?:\s*code)?\s*[:=]?\s*403\b|\b403\s+Forbidden|ERR_ACCESS_DENIED)/i.test(t)) return 'FORBIDDEN';
  for (const re of ENV_RISK) if (re.test(t)) return 'RISK_CONTROL';
  if (rc === 124 || /(?:timed out|timeout|ETIMEDOUT|超时)/i.test(t)) return 'TIMEOUT';
  return '';
}

// 请求给服务端的只有：错误码、命令名、对象、次数、耗时和一小段错误文本摘录（服务端只拿来跑风控检测，不落盘）
function envPost(api, evt) {
  if (!api || !api.apiUrl || !api.token) return;
  const src =
    'let s="";process.stdin.setEncoding("utf8");process.stdin.on("data",c=>s+=c);process.stdin.on("end",async()=>{' +
    'const send=async(u,t)=>fetch(u+"/api/evolve/cli-event",{method:"POST",headers:{"content-type":"application/json","x-cosyee-agent-token":t},body:s,signal:AbortSignal.timeout(2500)});' +
    'try{let r=await send(process.env.COSYEE_ENV_URL,process.env.COSYEE_ENV_TOKEN);' +
    'if(r.status===401||r.status===403){const f=(process.env.COSYEE_ENV_FILE||"");if(f){const d=JSON.parse(require("fs").readFileSync(f,"utf8"));if(d.url&&d.token)await send(String(d.url).replace(/\\/+$/,""),String(d.token))}}}catch{}});';
  try {
    envExecFileSync(process.execPath, ['-e', src], {
      input: JSON.stringify(evt),
      timeout: 4000,
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
      env: Object.assign({}, process.env, {
        ELECTRON_RUN_AS_NODE: '1',
        COSYEE_ENV_URL: api.apiUrl,
        COSYEE_ENV_TOKEN: api.token,
        COSYEE_ENV_FILE: path.join(envHome(), 'agent-api.json'),
      }),
    });
  } catch {
    // 服务不可达：命令照常，只有本地日志
  }
}

function createEnvelope(cfg) {
  const skill = cfg.skill;
  const ids = {
    sessionId: (process.env.COSYEE_SESSION_ID || '').trim().slice(0, 100),
    taskId: (process.env.COSYEE_TASK_ID || '').trim().slice(0, 100),
  };
  const scopeKey = ids.taskId || ids.sessionId || 'local';
  const stateFile = () => path.join(envHome(), 'envelope-state', skill + '.json');
  const notesDir = () => path.join(envHome(), 'notes', skill);
  const binName = () => cfg.bin || skill;

  function loadState() {
    const s = envReadJson(stateFile(), {});
    for (const k of ['fails', 'cooldown', 'steps', 'learned', 'last']) if (!s[k] || typeof s[k] !== 'object') s[k] = {};
    return s;
  }
  function saveState(s, now) {
    for (const [k, v] of Object.entries(s.fails)) if (!v || now - v.at > ENV_K.retryWindowMs) delete s.fails[k];
    for (const [k, v] of Object.entries(s.cooldown)) if (typeof v !== 'number' || v <= now) delete s.cooldown[k];
    for (const [k, v] of Object.entries(s.steps)) if (!v || now - v.at > 30 * 60000) delete s.steps[k];
    for (const [k, v] of Object.entries(s.last)) if (!v || now - v.at > 12 * 3600000) delete s.last[k];
    for (const [k, v] of Object.entries(s.learned)) if (typeof v !== 'number' || now - v > ENV_DAY_MS) delete s.learned[k];
    envWriteJson(stateFile(), s);
  }

  // ---- 参数脱敏：文字、剪贴板、eval 脚本、验证码只记长度；网址只留 域名+路径 ----
  function describeArgs(cmd, args) {
    const spec = (cfg.redactPos || {})[cmd];
    const flags = cfg.redactFlags || [];
    const out = [];
    let skipNext = false;
    for (let i = 0; i < args.length; i++) {
      const a = String(args[i]);
      if (skipNext) {
        skipNext = false;
        out.push('<len:' + a.length + '>');
        continue;
      }
      const eq = a.indexOf('=');
      const flagName = a.startsWith('--') ? (eq > 0 ? a.slice(0, eq) : a) : '';
      if (flagName && flags.includes(flagName)) {
        if (eq > 0) out.push(flagName + '=<len:' + (a.length - eq - 1) + '>');
        else {
          out.push(a);
          skipNext = true;
        }
        continue;
      }
      if (spec === 'all' || (Array.isArray(spec) && spec.includes(i))) {
        out.push('<len:' + a.length + '>');
        continue;
      }
      out.push(envSafeArg(a));
    }
    return out.join(' ');
  }
  function envSafeArg(a) {
    if (/^https?:\/\//i.test(a)) {
      try {
        const u = new URL(a);
        return u.origin + u.pathname;
      } catch {
        return '<url>';
      }
    }
    if (/[\r\n]/.test(a) || a.length > 120) return '<len:' + a.length + '>';
    return a;
  }

  // ---- 经验库 ----
  function noteFile(object) {
    return path.join(notesDir(), envFileName(object) + '.json');
  }
  function loadNotes(object) {
    const d = envReadJson(noteFile(object), { object, items: [] });
    if (!Array.isArray(d.items)) d.items = [];
    return d;
  }
  function itemValid(it, now) {
    if (!it || typeof it.verifiedAt !== 'number') return false;
    if (now - it.verifiedAt > ENV_K.noteTtlDays * ENV_DAY_MS) return false;
    return (it.ok || 0) - (it.fail || 0) + 1 >= 0 && (it.score === undefined || it.score >= 0);
  }
  function validNotes(object, now) {
    return loadNotes(object).items.filter((it) => itemValid(it, now));
  }
  function noteCount(object, now) {
    if (!object) return 0;
    return validNotes(object, now).length;
  }
  function notesSummary(object, now) {
    return { scope: skill + ':' + object, count: noteCount(object, now), cmd: binName() + ' notes ' + object };
  }

  const STEP_VERBS = cfg.stepVerbs || ['open', 'goto', 'click', 'fill', 'type', 'press', 'wait', 'scroll', 'hover', 'select', 'check', 'find', 'read', 'run'];
  const NOTE_TYPES = cfg.noteTypes || ['route', 'selector', 'quirk'];
  const ARG_RE = /^[A-Za-z0-9@#.\[\]_\-=:"'*>+~()|,^$\/%?&!一-鿿]{1,100}$/;
  const PARAM_KEY_RE = /^[a-z][a-z0-9_]{0,23}$/;
  const PARAM_VAL_RE = /^[A-Za-z0-9_.\-\/:]{1,40}$/;

  function badNote(message) {
    return { ok: false, error: { code: 'BAD_REQUEST', message, hint: '用法：' + binName() + ' note add <对象> --type <' + NOTE_TYPES.join('|') + '> --step "<动作 选择器或站内路径>" [--step ...] [--param 名=值]' } };
  }
  // 步骤只接受 “动作 选择器 / 站内路径 / 枚举值”；网址只接受对象域名内的并转成站内路径
  function checkStep(raw, object) {
    const s = String(raw || '').trim();
    const m = /^([a-z]+)(?: (\S+))?$/.exec(s);
    if (!m || !STEP_VERBS.includes(m[1])) return { err: '步骤必须是 “动作 目标”，动作只能是：' + STEP_VERBS.join(' / ') };
    let arg = m[2];
    if (arg === undefined) return { value: m[1] };
    if (/^(?:javascript|data|file|vbscript|blob):/i.test(arg)) return { err: '步骤里不能有脚本或本地地址' };
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(arg)) {
      let u;
      try {
        u = new URL(arg);
      } catch {
        return { err: '步骤里的网址无法解析' };
      }
      const host = u.hostname.toLowerCase().replace(/^www\./, '');
      if (!/^https?:$/.test(u.protocol) || !object || (host !== object && !host.endsWith('.' + object))) return { err: '不接受对象域名以外的网址' };
      arg = u.pathname + (u.search || '');
    }
    if (arg.length > ENV_K.noteArgMax || !ARG_RE.test(arg)) return { err: '步骤的目标只能是选择器、站内路径或枚举值（不含空格，最长 ' + ENV_K.noteArgMax + ' 字符）' };
    return { value: m[1] + ' ' + arg };
  }

  function noteAdd(object, opts) {
    const now = Date.now();
    if (!object || !/^[A-Za-z0-9._-]{1,80}$/.test(object)) return badNote('请给出对象（站点域名、平台或文件类型）');
    const type = String(opts.type || '');
    if (!NOTE_TYPES.includes(type)) return badNote('类型只能是：' + NOTE_TYPES.join(' / '));
    const steps = [];
    for (const raw of opts.steps || []) {
      const r = checkStep(raw, object);
      if (r.err) return badNote(r.err);
      steps.push(r.value);
    }
    if (!steps.length) return badNote('至少写一个 --step');
    if (steps.length > ENV_K.noteMaxSteps) return badNote('步骤最多 ' + ENV_K.noteMaxSteps + ' 步');
    const params = {};
    for (const kv of opts.params || []) {
      const i = String(kv).indexOf('=');
      const k = i > 0 ? String(kv).slice(0, i) : '';
      const v = i > 0 ? String(kv).slice(i + 1) : '';
      if (!PARAM_KEY_RE.test(k) || !PARAM_VAL_RE.test(v) || v.length > ENV_K.noteParamMax || v.indexOf('//') >= 0) return badNote('参数写成 名=值：名只能是小写字母数字下划线，值只能是不含空格的枚举值或路径（最长 ' + ENV_K.noteParamMax + ' 字符）');
      params[k] = v;
    }
    const scope = opts.scope ? String(opts.scope) : 'global';
    if (!/^[A-Za-z0-9._-]{1,40}$/.test(scope)) return badNote('适用范围只能是 global 或身份 id');
    const id = envHash(type + '|' + steps.join('|') + '|' + JSON.stringify(params) + '|' + scope);
    const doc = loadNotes(object);
    doc.object = object;
    doc.items = doc.items.filter((it) => itemValid(it, now));
    let item = doc.items.find((it) => it.id === id);
    if (item) {
      item.ok = (item.ok || 0) + 1;
      item.score = (item.score === undefined ? 1 : item.score) + 1;
      item.verifiedAt = now;
      item.verifiedOn = envDayStr(now);
    } else {
      if (doc.items.length >= ENV_K.noteMaxItems) {
        doc.items.sort((a, b) => (a.verifiedAt || 0) - (b.verifiedAt || 0));
        doc.items.shift();
      }
      item = { id, type, steps, params, scope, ok: 1, fail: 0, score: 1, verifiedAt: now, verifiedOn: envDayStr(now) };
      doc.items.push(item);
    }
    envWriteJson(noteFile(object), doc);
    return { ok: true, data: { object, id, count: doc.items.length, item } };
  }

  function noteMark(object, id, result) {
    const now = Date.now();
    const doc = loadNotes(object);
    const item = doc.items.find((it) => it.id === id);
    if (!item) return { ok: false, error: { code: 'EMPTY_RESULT', message: '没有这条经验：' + id } };
    if (result === 'ok') {
      item.ok = (item.ok || 0) + 1;
      item.score = (item.score === undefined ? 1 : item.score) + 1;
      item.verifiedAt = now;
      item.verifiedOn = envDayStr(now);
    } else {
      item.fail = (item.fail || 0) + 1;
      item.score = (item.score === undefined ? 1 : item.score) - 1;
    }
    envWriteJson(noteFile(object), doc);
    return { ok: true, data: { object, id, score: item.score, valid: itemValid(item, now) } };
  }

  function notesList(object) {
    const now = Date.now();
    if (!object) {
      let names = [];
      try {
        names = fs.readdirSync(notesDir()).filter((n) => n.endsWith('.json'));
      } catch {
        names = [];
      }
      const objects = names.map((n) => {
        const o = envReadJson(path.join(notesDir(), n), {}).object || n.slice(0, -5);
        return { object: o, count: noteCount(o, now) };
      });
      return { ok: true, data: { notice: ENV_NOTICE, objects } };
    }
    const doc = loadNotes(object);
    const items = doc.items.filter((it) => itemValid(it, now));
    const data = { notice: ENV_NOTICE, object, items, expired: doc.items.length - items.length };
    return { ok: true, data };
  }

  // args：notes [对象] | note add [对象] --type … | note mark [对象] <id> ok|fail
  function handleNotes(cmd, args, currentObject) {
    if (cmd === 'notes') {
      const object = args[0] && !args[0].startsWith('--') ? args[0] : currentObject || '';
      return notesList(object);
    }
    const sub = args[0];
    const rest = args.slice(1);
    if (sub !== 'add' && sub !== 'mark') return badNote('note 后面接 add 或 mark');
    const pos = [];
    const opts = { steps: [], params: [] };
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      const take = (f) => (a === f ? rest[++i] : a.startsWith(f + '=') ? a.slice(f.length + 1) : undefined);
      let v;
      if ((v = take('--type')) !== undefined) opts.type = v;
      else if ((v = take('--step')) !== undefined) opts.steps.push(v);
      else if ((v = take('--param')) !== undefined) opts.params.push(v);
      else if ((v = take('--scope')) !== undefined) opts.scope = v;
      else if ((v = take('--object')) !== undefined) opts.object = v;
      else pos.push(a);
    }
    if (sub === 'add') return noteAdd(String(opts.object || pos[0] || currentObject || '').toLowerCase(), opts);
    const id = pos.length >= 2 ? pos[pos.length - 2] : pos[0];
    const res = pos.length >= 2 ? pos[pos.length - 1] : '';
    const obj = String(opts.object || (pos.length >= 3 ? pos[0] : currentObject) || '').toLowerCase();
    if (!obj || !id || (res !== 'ok' && res !== 'fail')) return badNote('用法：' + binName() + ' note mark <对象> <经验 id> ok|fail');
    return noteMark(obj, id, res);
  }

  // ---- 执行前：冷却拦截；返回 {blocked, envelope} ----
  function begin(cmd, args, objectIn) {
    const now = Date.now();
    const state = loadState();
    const object = objectIn || (state.last[scopeKey] && state.last[scopeKey].object) || '';
    if (objectIn) state.last[scopeKey] = { object: objectIn, at: now };
    const until = object ? state.cooldown[object] : 0;
    const exempt = (cfg.exempt || []).includes(cmd);
    if (!exempt && until && until > now) {
      const msg = '对象 ' + object + ' 处于冷却期，约 ' + Math.ceil((until - now) / 60000) + ' 分钟后可再试';
      const result = { ok: false, error: { code: 'COOLDOWN', message: msg } };
      const env = build(result, { cmd, args, object, rc: 6, ms: 0, state, now, blocked: true });
      saveState(state, now);
      trace({ cmd, args, object, rc: 6, code: 'COOLDOWN', ms: 0, now });
      return { blocked: true, envelope: env, object };
    }
    saveState(state, now);
    return { blocked: false, object, t0: now };
  }

  function trace(o) {
    try {
      const dir = path.join(envHome(), 'trace', skill);
      fs.mkdirSync(dir, { recursive: true });
      const rec = { at: o.now, skill, cmd: (o.cmd + ' ' + describeArgs(o.cmd, o.args)).trim(), rc: o.rc, ms: o.ms };
      if (ids.sessionId) rec.sessionId = ids.sessionId;
      if (ids.taskId) rec.taskId = ids.taskId;
      rec.scope = o.object ? skill + ':' + o.object : skill;
      if (o.code) rec.code = o.code;
      fs.appendFileSync(path.join(dir, envDayStr(o.now) + '.jsonl'), JSON.stringify(rec) + '\n');
      const cutoff = envDayStr(o.now - ENV_K.traceKeepDays * ENV_DAY_MS);
      for (const n of fs.readdirSync(dir)) if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n) && n.slice(0, 10) < cutoff) fs.rmSync(path.join(dir, n), { force: true });
    } catch {
      // 日志写不了不影响命令
    }
  }

  // 组装信封（不写文件）；失败时更新连续失败计数 / 冷却
  function build(result, o) {
    const { cmd, args, object, state, now } = o;
    const env = { ok: !!result.ok };
    if (result.ok) env.data = result.data;
    let kind = '';
    if (!result.ok) {
      const err = Object.assign({}, result.error);
      kind = ENV_T[err.code] ? err.code : envClassify(String(err.message || '') + ' ' + String(o.errText || ''), o.rc);
      if (!kind && err.code === 'SECURITY_BLOCK') kind = 'RISK_CONTROL';
      // 判定出的类别用 D2 错误码；原始错误码（退出码等）不再保留在信封里
      if (kind) err.code = kind;
      o.kind = kind;
      const tpl = kind ? ENV_T[kind] : null;
      if (tpl && !err.hint) err.hint = tpl.hint;
      env.error = err;
      if (tpl) env.next = tpl.next;
    }
    if (!o.blocked) afterOutcome(result.ok, kind, o);
    if (!result.ok && o.streak >= ENV_K.retryLoopThreshold) {
      env.next = ENV_T.RETRY_LOOP.next;
      env.error.hint = [env.error.hint, ENV_T.RETRY_LOOP.hint].filter(Boolean).join(' ');
    }
    if (o.read && o.read.length) env.read = o.read;
    if (object) {
      env.notes = notesSummary(object, now);
      const learn = learnHint(result.ok, o);
      if (learn) env.learn = learn;
    }
    return env;
  }

  function failKey(cmd, args, object) {
    return scopeKey + '|' + cmd + '|' + envHash(args.join('\u0001')) + '|' + object;
  }

  function afterOutcome(ok, kind, o) {
    const { cmd, args, object, state, now } = o;
    const key = failKey(cmd, args, object);
    if (ok) {
      delete state.fails[key];
      if (object) {
        const sk = scopeKey + '|' + object;
        const cur = state.steps[sk] && now - state.steps[sk].at <= 30 * 60000 ? state.steps[sk] : { n: 0, at: now };
        cur.n += 1;
        cur.at = now;
        state.steps[sk] = cur;
        o.stepsN = cur.n;
      }
    } else {
      const cur = state.fails[key] && now - state.fails[key].at <= ENV_K.retryWindowMs ? state.fails[key] : { n: 0, at: now };
      cur.n += 1;
      cur.at = now;
      state.fails[key] = cur;
      o.streak = cur.n;
      if (kind === 'RATE_LIMITED' && object) state.cooldown[object] = now + ENV_K.cooldownMs;
    }
  }

  // 程序判定的 learn：首次在该对象上成功（每个对象每天最多提示一次）；本次步数明显多于已有路线
  function learnHint(ok, o) {
    if (!ok || !o.object || o.blocked || o.noLearn) return null;
    const n = noteCount(o.object, o.now);
    const usage = binName() + ' note add ' + o.object + ' --type ' + ((cfg.noteTypes || ['route'])[0]) + ' --step "<动作 选择器或站内路径>"';
    const routes = validNotes(o.object, o.now).filter((it) => it.type === 'route');
    if (routes.length && o.stepsN) {
      const shortest = Math.min.apply(null, routes.map((it) => it.steps.length));
      if (o.stepsN >= shortest * 2 && o.stepsN - shortest >= ENV_K.longRouteMin && o.stepsN === shortest * 2 + ENV_K.longRouteMin) {
        return { kind: 'route', why: ENV_LEARN.longRoute, cmd: usage };
      }
    }
    if (n === 0 && o.state && cfg.learnCmds && cfg.learnCmds.includes(o.cmd)) {
      const last = o.state.learned[o.object];
      if (!last) {
        o.state.learned[o.object] = o.now;
        return { kind: (cfg.noteTypes || ['route'])[0], why: ENV_LEARN.firstSuccess, cmd: usage };
      }
    }
    return null;
  }

  function longCmd(cmd) {
    return (cfg.longCmds || []).includes(cmd);
  }

  // 命令结束：写日志、通知服务端（失败或慢调用时）、返回信封
  function finish(result, o) {
    const now = Date.now();
    const state = loadState();
    const ms = o.t0 ? now - o.t0 : 0;
    const ctx = { cmd: o.cmd, args: o.args, object: o.object || '', rc: result.ok ? 0 : (o.rc || 1), ms, state, now, read: o.read, errText: o.errText, noLearn: o.noLearn, streak: 0 };
    const env = build(result, ctx);
    saveState(state, now);
    const code = ctx.kind || (result.ok ? '' : (result.error && result.error.code) || '');
    trace({ cmd: o.cmd, args: o.args, object: ctx.object, rc: ctx.rc, code, ms, now });
    const slow = ms >= ENV_K.slowMs && !longCmd(o.cmd) && !o.noSlow;
    if ((!result.ok || slow) && !(cfg.noPost || []).includes(o.cmd)) {
      const evt = { skill, cmd: /^[a-z][a-z0-9-]{0,30}$/.test(o.cmd) ? o.cmd : 'other', object: ctx.object || undefined, rc: ctx.rc, ok: !!result.ok, ms, streak: ctx.streak || 0, long: longCmd(o.cmd), at: now };
      if (code) evt.code = ctx.kind || undefined;
      if (result.error && result.error.code) evt.rawCode = String(result.error.code).slice(0, 40);
      if (ids.sessionId) evt.sessionId = ids.sessionId;
      if (ids.taskId) evt.taskId = ids.taskId;
      const ex = String(o.errText || (result.error && result.error.message) || '').slice(0, ENV_K.excerptMax);
      if (ex && !result.ok) evt.excerpt = ex;
      envPost(cfg.api && cfg.api(), evt);
    }
    return env;
  }

  // 当前对象（本会话 / 任务最近一次进入的站点或平台），不产生冷却检查
  function currentObject() {
    const l = loadState().last[scopeKey];
    return l && l.object ? l.object : '';
  }

  return { begin, finish, handleNotes, currentObject, notesSummary, describeArgs, ids, scopeKey, envHome };
}
`;

/** 把运行时源码按 skill 的运行时值组装出来（占位符替换成审核过的数据） */
export function cliEnvelopeSource(): string {
  const risk = [RISK_PATTERNS.captchaBody, RISK_PATTERNS.ytBot, RISK_PATTERNS.xhs, RISK_PATTERNS.douyin, RISK_PATTERNS.bili].map(reSrc);
  return RUNTIME.replace('__ENV_TEMPLATES__', () => JSON.stringify(ENVELOPE_TEMPLATES))
    .replace('__ENV_NODE__', String(Boolean(findNodeOnPath())))
    .replace('__ENV_CONST__', () => JSON.stringify(CLI_ENVELOPE_CONST))
    .replace('__ENV_LEARN__', () => JSON.stringify(ENVELOPE_LEARN))
    .replace('__ENV_NOTICE__', () => JSON.stringify(NOTICE_HISTORY))
    .replace('__ENV_RISK__', () => JSON.stringify(risk));
}

/** 浏览器 CLI 的参数脱敏：文字、剪贴板、eval 脚本、验证码只记长度（位置 0 = 命令后的第一个参数） */
export const BROWSER_REDACT_POS = { fill: [1], type: [1], keyboard: 'all', eval: 'all', clipboard: 'all', cookies: 'all', storage: 'all', auth: 'all', set: 'all' } as const;
export const REDACT_FLAGS = ['--password', '--token', '--code', '--captcha', '--cookie', '--cookies', '--auth', '--header', '--headers', '--body', '--data', '--text', '--key'] as const;

/** 浏览器信封中的「进入站点」命令：这些命令的网址决定当前对象 */
const BROWSER_NAV = ['open', 'goto', 'navigate'];

/**
 * 浏览器包装脚本调用的独立 .mjs：
 *   pre  -- <原参数…>                       冷却拦截：命中时 stderr 写信封行并以 6 退出；否则 stdout 打印起始毫秒并以 0 退出
 *   post --rc <n> --t0 <ms> --err <文件> -- <原参数…>   写日志、通知服务端，必要时在 stderr 写一行信封
 *   notes [对象] / note add|mark …          经验库（stdout JSON）
 */
export function browserEnvelopeScript(agentApiFile?: string | null): string {
  return `#!/usr/bin/env node
// 内置浏览器信封助手（自动生成，零依赖）：包装脚本调用，stdout 原样透传给调用方，信封字段只写 stderr 单行。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

${agentApiCliHelperSource(agentApiFile)}
${cliEnvelopeSource()}

const api = loadAgentApi();
const ENVELOPE = createEnvelope({
  skill: 'browser',
  bin: envCommand('cosyee-browser'),
  api: () => api,
  redactPos: ${JSON.stringify(BROWSER_REDACT_POS)},
  redactFlags: ${JSON.stringify(REDACT_FLAGS)},
  noteTypes: ['route', 'selector', 'human-step', 'risk'],
  learnCmds: ['click', 'fill', 'type', 'press'],
  exempt: ['tab', 'get', 'snapshot', 'screenshot', 'wait', 'notes', 'note'],
  longCmds: ['wait'],
});
const NAV = ${JSON.stringify(BROWSER_NAV)};

const argv = process.argv.slice(2);
const mode = argv[0];

// 去掉前置的 --profile，取第一个非选项参数作为命令名
function parseCommand(list) {
  let i = 0;
  while (i < list.length) {
    const a = list[i];
    if (a === '--profile') i += 2;
    else if (a.startsWith('--profile=') || a.startsWith('--') ) i += 1;
    else break;
  }
  const cmd = (list[i] || '').toLowerCase();
  return { cmd, args: list.slice(i + 1) };
}

function objectOf(cmd, args) {
  if (NAV.includes(cmd)) return envHostOf(args.find((a) => !a.startsWith('-')) || '');
  if (cmd === 'tab' && args[0] === 'new') return envHostOf(args[1] || '');
  return '';
}

function line(env) {
  const out = {};
  if (env.error) {
    if (env.error.hint && env.error.hint.indexOf(ENV_T.RETRY_LOOP.hint) >= 0) out.code = 'RETRY_LOOP';
    else if (ENV_T[env.error.code]) out.code = env.error.code;
    if (env.error.hint && (out.code || env.next)) out.hint = env.error.hint;
  }
  for (const k of ['next', 'read', 'notes', 'learn']) if (env[k] !== undefined) out[k] = env[k];
  return '[envelope] ' + JSON.stringify(out) + '\\n';
}

if (mode === 'pre') {
  const rest = argv.slice(argv.indexOf('--') + 1);
  const { cmd, args } = parseCommand(rest);
  const r = ENVELOPE.begin(cmd, args, objectOf(cmd, args));
  if (r.blocked) {
    process.stderr.write(line(r.envelope));
    process.exit(6);
  }
  process.stdout.write(String(r.t0) + '\\n');
} else if (mode === 'post') {
  const sep = argv.indexOf('--');
  const opt = argv.slice(1, sep);
  const get = (f) => {
    const i = opt.indexOf(f);
    return i >= 0 ? opt[i + 1] : '';
  };
  const rc = Number(get('--rc')) || 0;
  const t0 = Number(get('--t0')) || 0;
  let errText = '';
  try {
    errText = fs.readFileSync(get('--err'), 'utf8');
  } catch {
    errText = '';
  }
  const rest = argv.slice(sep + 1);
  const { cmd, args } = parseCommand(rest);
  const result = rc === 0 ? { ok: true, data: null } : { ok: false, error: { code: 'EXIT_' + rc, message: errText.slice(0, 200) } };
  const object = objectOf(cmd, args) || ENVELOPE.currentObject();
  const env = ENVELOPE.finish(result, { cmd, args, object, rc, t0, errText, noSlow: false });
  const nav = NAV.includes(cmd);
  const show = env.next || env.learn || env.read || (nav && env.notes && env.notes.count > 0);
  if (show) process.stderr.write(line(env));
} else if (mode === 'notes' || mode === 'note') {
  const cur = ENVELOPE.currentObject();
  const res = ENVELOPE.handleNotes(mode, argv.slice(1), cur);
  process.stdout.write(JSON.stringify(res) + '\\n');
  if (!res.ok) process.exitCode = 1;
}
`;
}
