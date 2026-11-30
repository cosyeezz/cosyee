// 内置视频理解 skill：在本地插件目录里生成：
//   bin/cosyee-video       POSIX sh 包装脚本，用当前 Node（Electron 下加 ELECTRON_RUN_AS_NODE=1）执行 cosyee-video.mjs
//   bin/cosyee-video.mjs   零依赖 CLI，通过 COSYEE_API_URL + COSYEE_AGENT_TOKEN 访问 /api/video/agent/*
//   skills/video/SKILL.md  中文使用指南（本地视频、主流平台链接/分享文案、安全与限流规则）
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_NAME, shq } from '../browser/skill.js';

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
}

/** 写进脚本 / 文档里的路径：Windows 上换成正斜杠（Git Bash 认） */
const posixPath = (p: string, platform: NodeJS.Platform): string =>
  platform === 'win32' ? p.replace(/\\/g, '/') : p;

/** 内容不同才写（原子写入 + 权限设置） */
function writeIfChanged(file: string, content: string, mode: number): void {
  try {
    if (fs.readFileSync(file, 'utf8') === content) {
      if (process.platform !== 'win32' && (fs.statSync(file).mode & 0o777) !== mode) {
        fs.chmodSync(file, mode);
      }
      return;
    }
  } catch {
    /* 不存在：写入 */
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode });
  if (process.platform !== 'win32') fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

/** POSIX sh 包装脚本 */
export function videoWrapperScript(opts: { nodeBin: string; cliScript: string; isElectron: boolean }): string {
  const electronLine = opts.isElectron ? 'export ELECTRON_RUN_AS_NODE=1\n' : '';
  return `#!/bin/sh
# 自动生成，每次启动会话时刷新，不要手改。
${electronLine}exec ${shq(opts.nodeBin)} ${shq(opts.cliScript)} "$@"
`;
}

/** 零依赖 CLI（cosyee-video.mjs）：读 COSYEE_API_URL / COSYEE_AGENT_TOKEN，调用 /api/video/agent/* */
export function videoCliSource(): string {
  return `#!/usr/bin/env node
// 视频理解 CLI（自动生成，零依赖）
const apiUrl = (process.env.COSYEE_API_URL || '').replace(/\\/+$/, '');
const token = process.env.COSYEE_AGENT_TOKEN || '';
const sessionId = (process.env.COSYEE_SESSION_ID || '').trim() || undefined;

const MAX_WAIT_MS = 8 * 60 * 1000;
const POLL_WAIT_MS = 2000;

const args = process.argv.slice(2);
const cmd = args[0];

function outJson(obj, exitCode = 0) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
  if (exitCode !== 0) process.exit(exitCode);
}

function fail(code, message, hint) {
  const error = hint ? { code, message, hint } : { code, message };
  outJson({ ok: false, error }, 1);
}

function usage(exitCode = 0) {
  const msg = [
    '用法: cosyee-video <命令> [参数]',
    '  inspect <路径|链接|分享文案> [--mode screen|general] [--no-transcript]',
    '  wait <jobId>',
    '  frames <key> --from <时间> --to <时间> [--fps <n>|--count <n>] [--max-edge <px>]',
    '  status',
    '  cancel <jobId>',
  ].join('\\n');
  process.stderr.write(msg + '\\n');
  process.exit(exitCode);
}

if (!cmd || cmd === '-h' || cmd === '--help') usage(cmd ? 0 : 2);

if (!apiUrl || !token) {
  fail('INTERNAL', '缺少 COSYEE_API_URL 或 COSYEE_AGENT_TOKEN，请在应用内的会话中使用。');
}

async function callApi(method, pathname, body) {
  let res;
  try {
    const headers = {
      'x-cosyee-agent-token': token,
      accept: 'application/json',
    };
    const init = { method, headers };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    res = await fetch(apiUrl + pathname, init);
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
    const parts = [];
    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if (a === '--mode' && args[i + 1]) {
        mode = args[++i];
      } else if (a.startsWith('--mode=')) {
        mode = a.slice(7);
      } else if (a === '--no-transcript') {
        transcript = false;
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

/** SKILL.md：内置视频理解技能说明（中文，不含品牌名） */
export function videoSkillMarkdown(wrapper: string): string {
  const W = shq(wrapper);
  return `---
name: ${VIDEO_SKILL_NAME}
description: 理解本地视频文件（mp4/mov/mkv/webm/avi/m4v、录屏）、视频链接以及抖音/小红书/B站/YouTube/TikTok 分享文案。当用户发来视频文件、贴视频链接或分享文案、询问「看视频内容」「视频讲了什么」「视频里某一段发生了什么」时使用。
---

# 视频理解

本技能通过本机视频处理工具，将视频转换为带时间戳的关键帧网格图、元数据以及字幕/语音转写文本（\`index.md\`），以便阅读理解视频内容，并支持按时间段放大细看。

所有操作通过下面的命令执行（绝对路径，原样使用；stdout 输出单个 JSON 信封 \`{"ok":true,"data":...}\` 或 \`{"ok":false,"error":{"code","message","hint"}}\`，处理进度打印在 stderr）：

\`\`\`bash
${W} <命令> [参数]
\`\`\`

## 一、何时使用

- 用户附带了本地视频文件或录屏（如 \`.mp4\` / \`.mov\` / \`.mkv\` / \`.webm\` / \`.avi\` / \`.m4v\`）。
- 用户发来视频链接或包含链接的分享文案（抖音、小红书、B站、YouTube、TikTok 或其他视频网站）。
- 用户询问视频讲了什么、画面里出现了什么、某一段的具体细节。

## 二、标准用法

### 1. 解析视频（\`inspect\`）

\`\`\`bash
${W} inspect <本地路径|视频链接|分享文案> [--mode screen|general] [--no-transcript]
\`\`\`

- 录屏、教程、界面演示等画面文字多的视频建议加 \`--mode screen\`（抽帧更密、场景切换阈值更低）；普通实拍视频用默认或 \`--mode general\`。
- 只需要看画面、不需要语音转写时可加 \`--no-transcript\`（平台自带字幕仍会保留）。
- 分享文案若含空格，直接传给命令或用引号包起来都可以。
- 命令默认最多等待 8 分钟；若超时尚未完成，会返回 \`jobId\`，随后用 \`${W} wait <jobId>\` 继续等待。

完成后返回 JSON：
- \`key\`：该视频的缓存标识（后续放大某段时要用）。
- \`index\`：\`index.md\` 的绝对路径，包含来源、标题、作者、时长、简介、平台总结与大纲、按时间排列的字幕/转写，以及网格图每格对应的时间戳。
- \`sheets\`：3×3 关键帧网格图路径列表（按时间顺序）。
- \`images\`：若为图文笔记，直接列出下载的图片路径。
- \`note\`：若视频超长仅出概览或仅处理了前 N 分钟，会在这里说明。

**拿到结果后**：先用 \`Read\` 读取 \`index\` 指向的 \`index.md\`，再按需用 \`Read\` 查看 \`sheets\` 中的网格图（或 \`images\` 中的图片），结合画面与文字回答用户问题。

### 2. 细看某一段（\`frames\`）

当网格图分辨率不够，或用户追问某个具体时间段的细节时，直接从本地缓存放大抽帧（不再联网）：

\`\`\`bash
${W} frames <key> --from 00:01:20 --to 00:01:40 [--fps 2 | --count 12] [--max-edge 1280]
\`\`\`

- \`--from\` / \`--to\` 支持 \`HH:MM:SS\`、\`MM:SS\` 或秒数。
- 返回该时间段抽出的单帧图片路径与对应时间，再用 \`Read\` 逐张查看。
- 一次最多 30 帧；\`--max-edge\` 只缩小不放大，上限 1920，想看原分辨率就给 1920。

### 读画面里的小字（铭牌、序列号、屏幕上的参数）

小字往往只在镜头晃过时出现一两秒，网格图上看不清，按下面的步骤读：

1. **定位**：在网格图里找到文字出现的那一格，记下时间点 T；画面里说了相关内容时，也可以用 \`index.md\` 的转写时间定位。
2. **密抽**：\`${W} frames <key> --from <T-1秒> --to <T+1秒> --fps 10 --max-edge 1920\`，拿到逐帧的原分辨率画面。
3. **挑帧**：快速翻看这些帧，挑文字最清楚、拖影最少的 2–3 帧。
4. **裁剪放大**：用本机可用的图片工具（例如 ffmpeg 的 \`crop\`、\`rotate\`、\`scale=...:flags=lanczos\`，或 Python）只裁出文字区域，倒置或斜着的先转正，再放大 2–3 倍后 \`Read\` 查看；放大过头只会更糊，3 倍左右通常最清楚。
5. **交叉核对**：把相邻几帧的同一区域拼在一起对照，逐字确认；容易混淆的字符（0/O、8/B、1/I、5/S、V/U）要特别说明。
6. **回答**：给出读到的内容和对应时间点，说明画面分辨率和可能认错的字符，并把用来识别的裁剪图路径告诉用户。

### 3. 其他命令

\`\`\`bash
${W} wait <jobId>    # 继续等待未完成的任务（最多 8 分钟）
${W} status          # 查看各平台冷却状态、今日用量与本机组件就绪情况
${W} cancel <jobId>  # 取消正在进行的任务
\`\`\`

## 三、时间戳说明

- 网格图每个格子上会标注对应时间点；若系统缺少字体未烧录文字，\`index.md\` 里也会列出每张网格图每一格的精确时间。
- \`index.md\` 里的字幕或语音转写同样带起止时间，可与网格图时间戳互相定位，再决定是否用 \`frames\` 放大某一段。

## 四、错误处理与安全规则

- **遇到 \`SECURITY_BLOCK\`、\`COOLDOWN\`、\`DAILY_LIMIT\`、\`AUTH_REQUIRED\`：绝对不要重试，也不要换任何方式绕过！请原样把返回里的 \`message\` 和 \`hint\` 告知用户。**
- 遇到 \`PAID_CONTENT\`、\`UNAVAILABLE\`、\`UNSUPPORTED_URL\`：直接把原因告知用户，不要尝试绕过限制。
- 遇到 \`COMPONENT_MISSING\`：提示用户前往应用内的「本机组件」面板安装所需组件（如 ffmpeg / yt-dlp）。
- **禁止自行下载**：不要自己用 \`yt-dlp\`、\`curl\`、脚本或浏览器去下载这些平台的视频，一律通过 \`cosyee-video\` 处理（内置串行闸门与频率保护）。
- **串行处理**：一次只处理一条视频；如果用户一次发来多条视频，请逐条串行调用，等上一条完成后再处理下一条。
- **子代理委派**：需要把视频内容交给子代理分析时，由主会话先运行 \`cosyee-video\` 完成处理，再把生成的 \`index.md\` 和网格图路径交给子代理直接读取。

## 五、测试整条流程

用户要求「测一下视频功能 / 视频流程有没有问题」时，按下面的顺序从底层往上测。每一步记下是否通过，出错就当场定位原因，最后汇总。

1. **环境**：\`${W} status\`，确认各平台冷却、今日用量、本机组件（ffmpeg / yt-dlp）和登录状态。有平台在冷却时，那个平台这轮不测，等冷却结束，不要想办法绕过。
2. **内置浏览器**（抖音、小红书依赖它）：用浏览器 skill 的包装脚本连续执行两次 \`get url\`。如果每次都提示 profile 变化、relaunched browser，说明面板和包装脚本传的启动参数不一致，浏览器会被反复重启，属于缺陷。
3. **源码测试**（仅当当前目录是这套视频功能的源码仓库，含 \`server/src/video\`）：在 \`server\` 目录运行 \`npx vitest run src/video src/browser\`；改了代码要提醒用户重启服务，正在运行的服务不会自动加载新代码。
4. **本地视频**：用 ffmpeg 现场生成一段 20–30 秒、画面上有清晰文字的测试视频（例如 \`testsrc2\` 叠加 \`drawtext\`，再加一段 \`sine\` 音频），依次测 \`inspect --mode screen\`、读 \`index.md\` 和网格图、\`frames\` 放大一段，确认时间戳、画面文字和转写都对得上。
5. **真实平台**：每个平台只测一条，严格串行，按 B站 → 抖音 → 小红书 → YouTube / TikTok 的顺序；链接请用户提供，或从用户已登录账号的观看记录里取一条。平台之间会自动等待间隔，不要并发，也不要为了测试反复调用同一平台。
6. **出错时区分真风控和误判**：
   - 收到 \`SECURITY_BLOCK\` 后不要重试。用浏览器 skill 打开同一个链接，看页面上是否真的出现验证码、滑块或「访问频繁」提示。
   - 页面一切正常时，再用 \`network requests\` 查看该平台的接口请求，对照报错原因，判断是不是规则误判（例如网址查询参数里本来就带 \`verify\` 这类词）。
   - 无论哪种情况都不要绕过冷却，也不要自己去下载视频；把证据（页面状态、命中的网址或响应片段）告诉用户，误判要修规则代码，由用户决定何时解除冷却。
7. **汇总**：用一张表列出每一步的结果（通过 / 失败 / 跳过）、失败的错误码和原因，以及建议的修复位置。
`;
}

/** 生成（或刷新）视频理解插件文件到共享插件目录 */
export function ensureVideoPlugin(o: VideoPluginOptions): string {
  const platform = o.platform ?? process.platform;
  const nodeBin = posixPath(o.nodePath ?? process.execPath, platform);
  const isElectron = o.isElectron ?? Boolean(process.versions.electron);

  const cliScript = path.join(o.pluginDir, 'bin', 'cosyee-video.mjs');
  const wrapper = path.join(o.pluginDir, 'bin', 'cosyee-video');

  writeIfChanged(cliScript, videoCliSource(), 0o644);
  writeIfChanged(
    wrapper,
    videoWrapperScript({ nodeBin, cliScript: posixPath(cliScript, platform), isElectron }),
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

  writeIfChanged(
    path.join(o.pluginDir, 'skills', VIDEO_SKILL_NAME, 'SKILL.md'),
    videoSkillMarkdown(posixPath(wrapper, platform)),
    0o644,
  );
  return o.pluginDir;
}
