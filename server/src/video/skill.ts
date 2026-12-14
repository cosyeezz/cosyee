// 内置视频理解 skill：在本地插件目录里生成：
//   bin/cosyee-video       POSIX sh 包装脚本，用当前 Node（Electron 下加 ELECTRON_RUN_AS_NODE=1）执行 cosyee-video.mjs
//   bin/cosyee-video.mjs   零依赖 CLI，通过 COSYEE_API_URL + COSYEE_AGENT_TOKEN 访问 /api/video/agent/*
//   skills/video/SKILL.md  中文使用指南（本地视频、主流平台链接/分享文案、安全与限流规则）
import fs from 'node:fs';
import path from 'node:path';
import { agentCommand } from '../agentCommand.js';
import { agentApiCliHelperSource, agentApiFileExportLine, defaultAgentApiFile } from '../agentApiCli.js';
import { cliEnvelopeSource, REDACT_FLAGS } from '../cliEnvelope.js';
import { PLUGIN_NAME, shq } from '../browser/skill.js';
import { fillTemplate, readSkillAsset, renderSkillDir, writeIfChanged } from '../skillAssets.js';

export const VIDEO_SKILL_NAME = 'video';
export const VIDEO_FULL_SKILL = `${PLUGIN_NAME}:${VIDEO_SKILL_NAME}`;

export interface VideoPluginOptions {
  /** 共享插件目录（<数据目录>/claude-plugin） */
  pluginDir: string;
  platform?: NodeJS.Platform;
  /** Node / Electron 可执行文件路径，默认 process.execPath */
  nodePath?: string;
  /** 当前是否运行在 Electron 下（需要 ELECTRON_RUN_AS_NODE=1） */
  isElectron?: boolean;
  /** 仅源码模式：追加到 SKILL.md 末尾的自我优化复盘段落 */
  evolveFooter?: string;
  /** agent-api.json 绝对路径覆盖（默认取 cosyeeHome()/agent-api.json，传 null 不写入） */
  agentApiFile?: string | null;
}

/** 写进脚本 / 文档里的路径：Windows 上换成正斜杠（Git Bash 认） */
const posixPath = (p: string, platform: NodeJS.Platform): string =>
  platform === 'win32' ? p.replace(/\\/g, '/') : p;

/** POSIX sh 包装脚本 */
export function videoWrapperScript(opts: {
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

/** 零依赖 CLI（cosyee-video.mjs）：优先读 COSYEE_API_URL / COSYEE_AGENT_TOKEN，缺失或 401/403 时回退读 agent-api.json */
export function videoCliSource(agentApiFile?: string | null): string {
  return `#!/usr/bin/env node
// 视频理解 CLI（自动生成，零依赖）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

${agentApiCliHelperSource(agentApiFile)}
${cliEnvelopeSource()}

const api = loadAgentApi();
const sessionId = (process.env.COSYEE_SESSION_ID || '').trim() || undefined;

const MAX_WAIT_MS = 8 * 60 * 1000;
const POLL_WAIT_MS = 2000;

const args = process.argv.slice(2);
const cmd = args[0];

// 信封对象：输入里第一个网址的域名（平台）；执行日志、经验库、冷却都按它归类
const OBJECT = cmd === 'inspect' ? envFirstUrlHost(args.slice(1).join(' ')) : '';
const ENVELOPE = createEnvelope({
  skill: 'video',
  bin: envCommand('cosyee-video'),
  api: () => api,
  redactFlags: ${JSON.stringify(REDACT_FLAGS)},
  noteTypes: ['route', 'quirk'],
  learnCmds: ['inspect'],
  longCmds: ['inspect', 'wait', 'frames'],
  exempt: ['status', 'cancel', 'wait', 'frames', 'notes', 'note'],
});
let T0 = 0;

function outJson(obj, exitCode = 0) {
  const out = ENVELOPE.finish(obj, { cmd, args: args.slice(1), object: OBJECT, rc: exitCode, t0: T0 });
  process.stdout.write(JSON.stringify(out) + '\\n');
  if (exitCode !== 0) process.exit(exitCode);
}

function fail(code, message, hint) {
  const error = hint ? { code, message, hint } : { code, message };
  outJson({ ok: false, error }, 1);
}

function usage(exitCode = 0) {
  const msg = [
    '用法: cosyee-video <命令> [参数]',
    '  inspect <路径|链接|分享文案> [--mode screen|general] [--profile <id>] [--no-transcript]',
    '  wait <jobId>',
    '  frames <key> --from <时间> --to <时间> [--fps <n>|--count <n>] [--max-edge <px>]',
    '  status',
    '  cancel <jobId>',
    '  notes [对象]',
    '  note add <对象> --type <类型> --step "<动作 目标>"',
  ].join('\\n');
  process.stderr.write(msg + '\\n');
  process.exit(exitCode);
}

if (!cmd || cmd === '-h' || cmd === '--help') usage(cmd ? 0 : 2);

if (cmd === 'notes' || cmd === 'note') {
  const res = ENVELOPE.handleNotes(cmd, args.slice(1), ENVELOPE.currentObject());
  process.stdout.write(JSON.stringify(res) + '\\n');
  process.exit(res.ok ? 0 : 1);
}

// 冷却期内的对象：命令不执行，直接返回 COOLDOWN 信封
{
  const gate = ENVELOPE.begin(cmd, args.slice(1), OBJECT);
  if (gate.blocked) {
    process.stdout.write(JSON.stringify(gate.envelope) + '\\n');
    process.exit(1);
  }
  T0 = gate.t0;
}

if (!api.apiUrl || !api.token) {
  fail('INTERNAL', '未找到本机服务（agent-api.json），也未设置 COSYEE_API_URL / COSYEE_AGENT_TOKEN。');
}

async function callApi(method, pathname, body) {
  const bodyText = body !== undefined ? JSON.stringify(body) : undefined;
  let res;
  try {
    res = await fetchAgentApi(api, pathname, (tok) => {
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
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    fail('NETWORK', \`无法连接本地服务：\${msg}\`);
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (data && typeof data === 'object' && data.ok === false && data.error) {
    const err = data.error;
    if (typeof err === 'object' && err.code && err.message) {
      fail(err.code, err.message, err.hint);
    }
    fail('INTERNAL', String(err));
  }
  if (!res.ok) {
    const msg = data && typeof data.error === 'string' ? data.error : \`请求失败（HTTP \${res.status}）\`;
    fail('INTERNAL', msg);
  }
  return data;
}

function formatProgress(job) {
  const pct = typeof job.pct === 'number' && Number.isFinite(job.pct) ? Math.round(job.pct) : null;
  switch (job.stage) {
    case 'queued':
      return '排队中';
    case 'installing':
      return job.detail ? \`\${job.detail}\${pct !== null ? \` \${pct}%\` : ''}\` : (pct !== null ? \`安装组件 \${pct}%\` : '安装组件中');
    case 'waiting': {
      const sec = Math.max(1, Math.ceil((job.waitMs || 0) / 1000));
      return \`等待平台间隔 \${sec} 秒\`;
    }
    case 'opening':
      return '打开页面中';
    case 'downloading':
      return pct !== null ? \`下载 \${pct}%\` : '下载中';
    case 'frames':
      return pct !== null ? \`抽帧 \${pct}%\` : '抽帧中';
    case 'transcribing':
      return pct !== null ? \`转写 \${pct}%\` : '转写中';
    case 'done':
      return '处理完成';
    case 'cancelled':
      return '任务已取消';
    case 'error':
      return '处理失败';
    default:
      return job.detail || job.stage || '处理中';
  }
}

function formatResult(result) {
  const out = {
    key: result.key,
    index: result.indexPath,
    sheets: Array.isArray(result.sheets) ? result.sheets : [],
  };
  if (result.videoPath) out.video = result.videoPath;
  if (Array.isArray(result.images) && result.images.length) out.images = result.images;
  if (result.note) out.note = result.note;
  return out;
}

async function waitForJob(initialJob, initialResult) {
  let job = initialJob;
  let result = initialResult || null;
  let lastLine = '';
  const logStage = (j) => {
    const line = formatProgress(j);
    if (line && line !== lastLine) {
      lastLine = line;
      process.stderr.write(line + '\\n');
    }
  };

  logStage(job);
  const deadline = Date.now() + MAX_WAIT_MS;

  while (job.stage !== 'done' && job.stage !== 'error' && job.stage !== 'cancelled') {
    const remain = deadline - Date.now();
    if (remain <= 0) {
      outJson({
        ok: true,
        data: {
          jobId: job.id,
          stage: job.stage,
          message: \`仍在处理，稍后用 cosyee-video wait \${job.id} 继续等待\`,
        },
      });
      return;
    }
    const waitMs = Math.min(POLL_WAIT_MS, remain);
    const resp = await callApi('GET', \`/api/video/agent/job?id=\${encodeURIComponent(job.id)}&wait=\${waitMs}\`);
    const payload = resp && resp.data ? resp.data : null;
    if (!payload || !payload.job) fail('EMPTY_RESULT', '未获取到任务状态');
    job = payload.job;
    result = payload.result || null;
    logStage(job);
  }

  if (job.stage === 'done') {
    if (!result) fail('EMPTY_RESULT', '任务已完成但未返回结果');
    outJson({ ok: true, data: formatResult(result) });
    return;
  }
  if (job.stage === 'cancelled') {
    fail('CANCELLED', '任务已取消');
  }
  const err = job.error || { code: 'INTERNAL', message: '视频处理失败' };
  fail(err.code || 'INTERNAL', err.message || '视频处理失败', err.hint);
}

async function main() {
  if (cmd === 'inspect') {
    let mode;
    let transcript = true;
    let profile;
    const parts = [];
    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if (a === '--mode' && args[i + 1]) {
        mode = args[++i];
      } else if (a.startsWith('--mode=')) {
        mode = a.slice(7);
      } else if (a === '--no-transcript') {
        transcript = false;
      } else if (a === '--profile' && args[i + 1]) {
        profile = args[++i];
      } else if (a.startsWith('--profile=')) {
        profile = a.slice(10);
      } else {
        parts.push(a);
      }
    }
    const input = parts.join(' ').trim();
    if (!input) fail('UNSUPPORTED_URL', '请提供视频文件路径、链接或分享文案');
    if (mode !== undefined && mode !== 'screen' && mode !== 'general') {
      fail('UNSUPPORTED_URL', 'mode 只支持 screen 或 general');
    }
    const body = { input, transcript };
    if (mode) body.mode = mode;
    if (profile) body.profile = profile;
    if (sessionId) body.sessionId = sessionId;
    const resp = await callApi('POST', '/api/video/agent/inspect', body);
    const payload = resp && resp.data ? resp.data : null;
    if (!payload || !payload.job) fail('EMPTY_RESULT', '未创建视频任务');
    await waitForJob(payload.job, payload.result);
    return;
  }

  if (cmd === 'wait') {
    const id = (args[1] || '').trim();
    if (!id) fail('EMPTY_RESULT', '请提供 jobId');
    const resp = await callApi('GET', \`/api/video/agent/job?id=\${encodeURIComponent(id)}&wait=0\`);
    const payload = resp && resp.data ? resp.data : null;
    if (!payload || !payload.job) fail('EMPTY_RESULT', '任务不存在');
    await waitForJob(payload.job, payload.result);
    return;
  }

  if (cmd === 'frames') {
    const key = (args[1] || '').trim();
    if (!key || key.startsWith('--')) fail('EMPTY_RESULT', '请提供视频 key');
    let from;
    let to;
    let fps;
    let count;
    let maxEdge;
    for (let i = 2; i < args.length; i++) {
      const a = args[i];
      const nextVal = (flag) => {
        if (a === flag && args[i + 1] !== undefined) return args[++i];
        if (a.startsWith(flag + '=')) return a.slice(flag.length + 1);
        return undefined;
      };
      let v;
      if ((v = nextVal('--from')) !== undefined) from = v;
      else if ((v = nextVal('--to')) !== undefined) to = v;
      else if ((v = nextVal('--fps')) !== undefined) fps = Number(v);
      else if ((v = nextVal('--count')) !== undefined) count = Number(v);
      else if ((v = nextVal('--max-edge')) !== undefined) maxEdge = Number(v);
    }
    if (from === undefined || to === undefined) {
      fail('UNSUPPORTED_URL', '请提供 --from 和 --to 时间范围');
    }
    const body = { key, from, to };
    if (fps !== undefined) body.fps = fps;
    if (count !== undefined) body.count = count;
    if (maxEdge !== undefined) body.maxEdge = maxEdge;
    const resp = await callApi('POST', '/api/video/agent/frames', body);
    outJson({ ok: true, data: resp && resp.data !== undefined ? resp.data : resp });
    return;
  }

  if (cmd === 'status') {
    const resp = await callApi('GET', '/api/video/agent/status');
    outJson({ ok: true, data: resp && resp.data !== undefined ? resp.data : resp });
    return;
  }

  if (cmd === 'cancel') {
    const id = (args[1] || '').trim();
    if (!id) fail('EMPTY_RESULT', '请提供 jobId');
    const resp = await callApi('POST', '/api/video/agent/cancel', { id });
    outJson({ ok: true, data: resp && resp.data !== undefined ? resp.data : resp });
    return;
  }

  fail('UNSUPPORTED_URL', \`未知命令：\${cmd}\`);
}

main().catch((e) => {
  fail('INTERNAL', e instanceof Error ? e.message : String(e));
});
`;
}

function videoSkillVars(wrapper: string): Record<string, string> {
  return {
    SKILL_NAME: VIDEO_SKILL_NAME,
    W: agentCommand({ mjs: wrapper + '.mjs', fallback: shq(wrapper) }),
  };
}

/** SKILL.md：内置视频理解技能说明（中文，不含品牌名） */
export function videoSkillMarkdown(wrapper: string): string {
  return fillTemplate(readSkillAsset('video'), videoSkillVars(wrapper));
}

/** 生成（或刷新）视频理解插件文件到共享插件目录 */
export function ensureVideoPlugin(o: VideoPluginOptions): string {
  const platform = o.platform ?? process.platform;
  const nodeBin = posixPath(o.nodePath ?? process.execPath, platform);
  const isElectron = o.isElectron ?? Boolean(process.versions.electron);

  const cliScript = path.join(o.pluginDir, 'bin', 'cosyee-video.mjs');
  const wrapper = path.join(o.pluginDir, 'bin', 'cosyee-video');
  const rawApiFile = o.agentApiFile !== undefined ? o.agentApiFile : defaultAgentApiFile();
  const agentApiFile = rawApiFile ? posixPath(rawApiFile, platform) : null;

  writeIfChanged(cliScript, videoCliSource(agentApiFile), 0o644);
  writeIfChanged(
    wrapper,
    videoWrapperScript({ nodeBin, cliScript: posixPath(cliScript, platform), isElectron, agentApiFile }),
    0o755,
  );

  // 如果 plugin.json 还没由浏览器插件写入（如独立调用），补写一份
  const manifestPath = path.join(o.pluginDir, '.claude-plugin', 'plugin.json');
  if (!fs.existsSync(manifestPath)) {
    writeIfChanged(
      manifestPath,
      JSON.stringify({ name: PLUGIN_NAME, description: '内置工具', version: '1.0.0' }, null, 2) + '\n',
      0o644,
    );
  }

  renderSkillDir({
    dir: 'video',
    target: path.join(o.pluginDir, 'skills', VIDEO_SKILL_NAME),
    vars: videoSkillVars(posixPath(wrapper, platform)),
    footer: o.evolveFooter,
  });
  return o.pluginDir;
}
