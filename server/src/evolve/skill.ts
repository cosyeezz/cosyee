// 内置能力自我优化（cosyee:evolve）：
//   - 源码与服务模式均在共享插件目录生成：
//       bin/cosyee-evolve           POSIX sh 包装脚本（Electron 下加 ELECTRON_RUN_AS_NODE=1）
//       bin/cosyee-evolve.mjs       零依赖 Node CLI，通过 COSYEE_API_URL + COSYEE_AGENT_TOKEN 访问 /api/evolve/*
//       skills/evolve/SKILL.md      人工发起的优化流程说明（本身不是优化对象，不追加页脚）
//   - 渲染时顺带清理旧版 skills/skill-evolve/ 目录
//   - 开启自我优化时，为纳入成长（growth/config.json）的 skill 按其 points.json 声明生成末尾「上报」段落；自装 skill 写进原件末尾的标记区块
//   - 监听源码 assets 目录与用户 assets 目录，改动后去抖重渲染
import fs from 'node:fs';
import path from 'node:path';
import { agentApiCliHelperSource, agentApiFileExportLine, defaultAgentApiFile } from '../agentApiCli.js';
import { PLUGIN_NAME, shq } from '../browser/skill.js';
import { fillTemplate, readSkillAsset, renderSkillDir, writeIfChanged } from '../skillAssets.js';
import { ASSET_DIRS } from './userAssets.js';
import type { PointDecl } from './points.js';

export const EVOLVE_SKILL_NAME = 'evolve';
export const EVOLVE_FULL_SKILL = `${PLUGIN_NAME}:${EVOLVE_SKILL_NAME}`;
export const LEGACY_EVOLVE_SKILL_NAME = 'skill-evolve';
export const LEGACY_EVOLVE_FULL_SKILL = `${PLUGIN_NAME}:${LEGACY_EVOLVE_SKILL_NAME}`;

/** 可参与自我优化的内置 skill 全名 → server/src 下的资源目录名（不含 cosyee:evolve） */
export const EVOLVE_SKILL_DIRS: Readonly<Record<string, string>> = {
  'cosyee:browser': 'browser',
  'cosyee:social': 'social',
  'cosyee:video': 'video',
  'cosyee:offices': 'offices',
  'cosyee:toolkit': 'toolkit',
  'cosyee:ship': 'ship',
  'cosyee:2fa': 'twofa',
  'cosyee:delegate-probe': 'delegateProbe',
  'cosyee:builtin-skill-creator': 'builtinSkillCreator',
  'cosyee:ui-design': 'uiDesign',
  'cosyee:sketch': 'sketchSkill',
  'cosyee:hello': 'hello',
};

export interface EvolvePluginOptions {
  /** 共享插件目录（<数据目录>/claude-plugin） */
  pluginDir: string;
  platform?: NodeJS.Platform;
  /** Node / Electron 可执行文件路径，默认 process.execPath */
  nodePath?: string;
  /** 当前是否运行在 Electron 下（需要 ELECTRON_RUN_AS_NODE=1） */
  isElectron?: boolean;
  /** agent-api.json 绝对路径覆盖（默认取 cosyeeHome()/agent-api.json，传 null 不写入） */
  agentApiFile?: string | null;
}

/** 写进脚本 / 文档里的路径：Windows 上换成正斜杠（Git Bash 认） */
const posixPath = (p: string, platform: NodeJS.Platform): string =>
  platform === 'win32' ? p.replace(/\\/g, '/') : p;

/** 某个 skill 的源码 assets 目录绝对路径 */
export function skillAssetsSourceDir(repoRoot: string, dir: string): string {
  return path.join(repoRoot, 'server', 'src', dir, 'assets');
}

function evolveSkillVars(wrapper: string): Record<string, string> {
  return {
    SKILL_NAME: EVOLVE_SKILL_NAME,
    W: shq(wrapper),
  };
}

/** 插件目录下 evolve 包装脚本的路径（写进文档与提示词用：Windows 上换成正斜杠） */
export function evolveWrapperPath(pluginDir: string, platform: NodeJS.Platform = process.platform): string {
  return posixPath(path.join(pluginDir, 'bin', 'cosyee-evolve'), platform);
}

/** 最近一次 ensureEvolvePlugin 生成的包装脚本路径（主会话委派指引里的上报句用）；还没生成过时为 null */
let currentWrapper: string | null = null;
export function currentEvolveWrapper(): string | null {
  return currentWrapper;
}

/** 旧版通用页脚标题（以前所有内置 skill 末尾的通用上报段），只用于剥离 */
const LEGACY_FOOTER_HEADING = '## 问题记录';
/** 按上报点声明渲染的页脚标题与固定句 */
export const GROWTH_FOOTER_HEADING = '## 上报';
const GROWTH_FOOTER_LEAD = '下列情况发生时运行对应命令上报一次。上报不算修改文件，只读任务也要执行；没发生就不报。';
/** 自装 skill 原件末尾的页脚区块标记（只替换区块内，区块外的内容不动） */
export const GROWTH_BLOCK_BEGIN = '<!-- cosyee-evolve:begin -->';
export const GROWTH_BLOCK_END = '<!-- cosyee-evolve:end -->';

/**
 * 纳入成长的 skill 的页脚：标题 + 固定句 + 每个可渲染上报点一条 `- <footer>`（footerPoints 已滤掉 sys / 内置 / footer 为空的点）。
 * 没有可渲染的点返回 undefined（不加页脚）。footer 里的 {{W}} 原样保留，由 renderSkillDir 按该 skill 自己的模板变量替换
 */
export function evolveFooter(points: readonly Pick<PointDecl, 'footer'>[]): string | undefined {
  const lines = points.map((p) => p.footer.trim()).filter(Boolean);
  if (!lines.length) return undefined;
  return [GROWTH_FOOTER_HEADING, '', GROWTH_FOOTER_LEAD, '', ...lines.map((l) => `- ${l}`)].join('\n');
}

/**
 * 去掉正文末尾由页脚渲染追加的段落：新版「## 上报」（认固定句）与旧版「## 问题记录」（认上报命令或旧工具名）。
 * 只认最后一个该标题、且其后到结尾不再有二级标题的段落；正文里同名标题的普通章节不动。重复调用结果不变
 */
export function stripEvolveFooter(body: string, o: { legacyOnly?: boolean } = {}): string {
  const headings = o.legacyOnly ? [LEGACY_FOOTER_HEADING] : [GROWTH_FOOTER_HEADING, LEGACY_FOOTER_HEADING];
  let out = body;
  for (;;) {
    const next = stripOneFooter(out, headings);
    if (next === out) return out;
    out = next;
  }
}

const LEGACY_FOOTER_SIGNATURE = /cosyee-evolve'? report --target|mcp__cosyee__report_issue/;

function stripOneFooter(body: string, headings: readonly string[]): string {
  for (const heading of headings) {
    const at = body.lastIndexOf(`\n${heading}\n`);
    if (at < 0) continue;
    const rest = body.slice(at + 1 + heading.length);
    if (/\n## /.test(rest)) continue;
    const ours =
      heading === GROWTH_FOOTER_HEADING ? rest.replace(/^\n+/, '').startsWith(GROWTH_FOOTER_LEAD) : LEGACY_FOOTER_SIGNATURE.test(rest);
    if (!ours) continue;
    return `${body.slice(0, at).replace(/\n+$/, '')}\n`;
  }
  return body;
}

/**
 * 自装 skill 原件：section 非空时在末尾写入（或替换）标记区块，为空时移除区块。只动区块本身，区块外原样保留；
 * 结果与输入相同说明无需写盘
 */
export function applyGrowthBlock(text: string, section: string | null | undefined): string {
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const begin = text.indexOf(GROWTH_BLOCK_BEGIN);
  const end = begin >= 0 ? text.indexOf(GROWTH_BLOCK_END, begin) : -1;
  if (begin >= 0 && end >= 0) {
    const before = text.slice(0, begin);
    const after = text.slice(end + GROWTH_BLOCK_END.length);
    if (!section) {
      // 移除区块和写入时补的前导空行；区块后面还有内容时原样接回
      const head = before.replace(/(\r?\n)*$/, '');
      const tail = after.replace(/^(\r?\n)+/, '');
      return tail.trim() ? `${head}${nl}${nl}${tail}` : `${head}${nl}`;
    }
    return `${before}${growthBlock(section, nl)}${after}`;
  }
  if (!section) return text;
  return `${text.replace(/(\r?\n)*$/, '')}${nl}${nl}${growthBlock(section, nl)}${nl}`;
}

function growthBlock(section: string, nl: string): string {
  return [GROWTH_BLOCK_BEGIN, section.replace(/\r?\n/g, nl).replace(/(\r?\n)*$/, ''), GROWTH_BLOCK_END].join(nl);
}

/**
 * 同步自装 skill 的页脚区块。sectionFor 返回 undefined 表示该 skill 不该有区块。
 * 移除只针对 owned 里记着的文件（本数据目录写过区块的），别的实例（测试、另一个数据目录）写的区块不动。
 * 返回改写过的 SKILL.md 路径与新的 owned 列表
 */
export function syncUserSkillBlocks(
  skills: readonly { name: string; dir: string }[],
  sectionFor: (name: string) => string | undefined,
  owned: readonly string[] = [],
): { changed: string[]; owned: string[] } {
  const changed: string[] = [];
  const prev = new Set(owned);
  const next = new Set<string>();
  for (const s of skills) {
    const file = path.join(s.dir, 'SKILL.md');
    const section = sectionFor(s.name);
    if (!section && !prev.has(file)) continue;
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const out = applyGrowthBlock(text, section);
    if (out !== text) {
      try {
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, out, 'utf8');
        fs.renameSync(tmp, file);
        changed.push(file);
      } catch (e) {
        console.error(`[evolve] 写自装 skill 页脚区块失败: ${file}`, e);
        if (prev.has(file)) next.add(file);
        continue;
      }
    }
    if (section) next.add(file);
  }
  return { changed, owned: [...next].sort() };
}

/** POSIX sh 包装脚本：Windows 上 Bash 工具是 Git Bash */
export function evolveWrapperScript(opts: {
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

/** 零依赖 CLI（cosyee-evolve.mjs）：优先读 COSYEE_API_URL / COSYEE_AGENT_TOKEN，缺失或 401/403 时回退读 agent-api.json */
export function evolveCliSource(): string {
  return `#!/usr/bin/env node
// 内置能力自我优化 CLI（自动生成，零依赖）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

${agentApiCliHelperSource()}

function usage(exitCode = 0) {
  const msg = [
    '用法: cosyee-evolve <命令> [参数] [--json]',
    '  list [--target <对象>] [--point <上报点>] [--json] 列出未处理问题、目标文件预算与当前内容（--point legacy 列出迁移留下的旧通用上报）',
    '  apply <changes.json> [--json]                 校验并写入批准的优化改动',
    '  revert <changeId> [--json]                    回退一次已应用的变更',
    '  resolve <iss…> --commit <hash> [--json]       将问题标为已解决并记录修复提交',
    '  triage [--code <iss…>] [--watch <iss…>] [--json] 将未处理问题转代码层或转入观察',
    '  merge <file> <merged-content-file> [--json]   合并出厂更新并推进底稿',
    '  report --point <上报点> --<字段> <值> … [--job <任务 id>] [--json]',
    '                                                按上报点声明记录一条问题（字段随上报点而定，如 exec_issue 要 --target --what --evidence）；sys.* 是系统信号，不能上报',
    '  propose --file <card.json> [--json]           提交待审批卡片（会话取自 COSYEE_SESSION_ID），用户在面板处理后结论发回本会话',
    '  trace <问题id> [--json]                       拉出问题定位点前后的原始记录片段（无定位点的旧记录只列证据里的会话与时间）',
    '  replay-result <changeId|hello:<wsKey>> <结果 JSON 文件或 JSON 文本> [--json]',
    '                                                把回放评测结论写进变更（hello:<wsKey> = 该知识库最近一次变更）',
    '  stage-result <结果 JSON 文件或 JSON 文本> [--json]',
    '                                                把 Skill 五阶段结论写回服务端',
    '  trigger-eval --target <对象> --queries <file.json> [--description <文本或文件>] [--runs 3] [--threshold 0.5] [--json]',
    '                                                运行 Skill 触发评估并输出逐条 query 命中率、准确率与整体门槛（80%）',
    '  skill-opt --target <对象> [--json]            查看 Skill 五阶段状态与程序结构检查项',
    '  upstream [--json]                             查看上游 skill-creator 生效版本与目录绝对路径',
  ].join('\\n');
  const out = exitCode === 0 ? process.stdout : process.stderr;
  out.write(msg + '\\n');
  process.exit(exitCode);
}

const rawArgs = process.argv.slice(2);
let jsonOut = false;
const rest = [];
for (const a of rawArgs) {
  if (a === '--json') jsonOut = true;
  else rest.push(a);
}

const cmd = rest[0];
if (!cmd) usage(2);
if (cmd === '-h' || cmd === '--help' || rest.includes('-h') || rest.includes('--help')) usage(0);
if (
  cmd !== 'list' &&
  cmd !== 'apply' &&
  cmd !== 'revert' &&
  cmd !== 'merge' &&
  cmd !== 'resolve' &&
  cmd !== 'triage' &&
  cmd !== 'report' &&
  cmd !== 'replay-result' &&
  cmd !== 'trace' &&
  cmd !== 'propose' &&
  cmd !== 'stage-result' &&
  cmd !== 'trigger-eval' &&
  cmd !== 'skill-opt' &&
  cmd !== 'upstream'
) {
  process.stderr.write(\`未知命令：\${cmd}\\n\`);
  usage(2);
}

const api = loadAgentApi();
if (!api.apiUrl || !api.token) {
  process.stderr.write('未找到本机服务（agent-api.json），也未设置 COSYEE_API_URL / COSYEE_AGENT_TOKEN。\\n');
  process.exit(2);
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
    process.stderr.write(\`无法连接本地服务（\${api.apiUrl}）：\${msg}\\n\`);
    process.exit(1);
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text || \`HTTP \${res.status}\` };
  }
  if (!res.ok) {
    const err = data && typeof data.error === 'string' ? data.error : \`请求失败（HTTP \${res.status}）\`;
    const details = Array.isArray(data?.details) ? data.details : [];
    if (jsonOut) {
      console.log(JSON.stringify({ ok: false, status: res.status, error: err, ...(details.length ? { details } : {}) }, null, 2));
    } else {
      process.stderr.write(\`错误：\${err}\\n\`);
      if (details.length) {
        process.stderr.write('详情：\\n');
        for (const d of details) process.stderr.write(\`  - \${d}\\n\`);
      }
    }
    process.exit(1);
  }
  return data;
}

function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
  if (ms >= 60_000) return \`\${(ms / 60_000).toFixed(1)}m\`;
  if (ms >= 1000) return \`\${(ms / 1000).toFixed(1)}s\`;
  return \`\${Math.round(ms)}ms\`;
}

function formatEvidence(ev) {
  if (!ev || typeof ev !== 'object') return '';
  const parts = [];
  if (typeof ev.at === 'number') parts.push(new Date(ev.at).toISOString());
  if (ev.sessionId) parts.push(\`session=\${ev.sessionId}\`);
  if (ev.jobId) parts.push(\`job=\${ev.jobId}\`);
  if (ev.note) parts.push(ev.note);
  if (Array.isArray(ev.calls) && ev.calls.length) {
    const c = ev.calls[ev.calls.length - 1];
    const dur = formatDuration(c.durationMs);
    const meta = [dur, c.status].filter(Boolean).join(', ');
    parts.push(\`\${c.tool}: \${c.summary}\${meta ? \` (\${meta})\` : ''}\`);
  }
  return parts.join(' | ');
}

function printHumanList(data) {
  const issues = Array.isArray(data?.issues) ? data.issues : [];
  const files = Array.isArray(data?.files) ? data.files : [];

  console.log(\`=== 待处理问题 (\${issues.length}) ===\`);
  if (issues.length === 0) {
    console.log('暂无待处理问题。');
  } else {
    for (const it of issues) {
      const sev = it.severe ? ' [严重]' : '';
      const st = it.status && it.status !== 'open' ? \` | 状态: \${it.status}\${it.legacyStatus ? \`（原 \${it.legacyStatus}）\` : ''}\` : '';
      console.log(\`[\${it.id}] \${it.target} | \${it.point || it.kind} | ×\${it.count}\${sev} | 层级: \${it.layer}\${st}\`);
      console.log(\`  标题: \${it.title}\`);
      if (it.suggestion) console.log(\`  建议: \${it.suggestion}\`);
      const ev = Array.isArray(it.evidence) && it.evidence.length ? it.evidence[it.evidence.length - 1] : null;
      const evText = formatEvidence(ev);
      if (evText) console.log(\`  证据: \${evText}\`);
    }
  }

  console.log('');
  console.log(\`=== 目标文件 (\${files.length}) ===\`);
  if (files.length === 0) {
    console.log('暂无目标文件。');
  } else {
    for (const f of files) {
      console.log(\`--- \${f.file} (\${f.target}) ---\`);
      console.log(\`路径: \${f.path}\`);
      console.log(\`字数: \${f.chars} / \${f.charLimit}（出厂 \${f.factoryChars}） | 规则: \${f.rules} / \${f.ruleLimit}（出厂 \${f.factoryRules}）\`);
      console.log(\`出厂更新: \${f.upstream ? '有（待合并）' : '无'}\`);
      console.log('当前内容:');
      console.log('<<<CURRENT');
      console.log(f.content);
      console.log('CURRENT');
      if (f.upstream) {
        console.log('底稿（base）:');
        console.log('<<<BASE');
        console.log(f.upstream.base);
        console.log('BASE');
        console.log('新出厂版本（next）:');
        console.log('<<<NEXT');
        console.log(f.upstream.next);
        console.log('NEXT');
      }
    }
  }

  if (Array.isArray(data?.skillStructures) && data.skillStructures.length) {
    const fmt = (m) => \`\${m.actual}\${m.limit !== undefined ? \` / 警示线 \${m.limit}\` : ''}\${m.rejectLimit !== undefined ? \`（拒绝线 \${m.rejectLimit}）\` : ''}\${m.over ? ' [超限]' : ''}\`;
    for (const st of data.skillStructures) {
      console.log('');
      console.log(\`=== skill 结构 \${st.target}（字数分档） ===\`);
      const spec = st.hasSpec ? \`规范: \${st.specType}\${st.conditionalRatio !== undefined ? \`，按条件内容占比阈值 \${st.conditionalRatio}\` : ''}\` : '规范: single（默认）';
      console.log(spec);
      console.log(\`description 字数: \${fmt(st.description)}\`);
      console.log(\`SKILL.md 正文字数: \${fmt(st.skillMd)}\`);
      console.log(\`硬性规则条数: \${fmt(st.hardRules)}\`);
      console.log(\`各节（按 ## 切分，\${st.sections.length} 节）:\`);
      for (const sec of st.sections) console.log(\`  \${sec.name}: \${fmt(sec)}\`);
      console.log(\`references（\${st.references.length} 个）:\`);
      for (const r of st.references) console.log(\`  \${r.file}: \${fmt(r)}\`);
      if (st.overLimits.length) console.log(\`超限项: \${st.overLimits.map((o) => \`\${o.item} \${o.actual} > \${o.limit}\`).join('；')}\`);
    }
  }

  if (Array.isArray(data?.workspaces)) {
    console.log('');
    console.log(\`=== 工作空间 (\${data.workspaces.length}) ===\`);
    if (data.workspaces.length === 0) {
      console.log('暂无已登记工作空间。');
    } else {
      for (const ws of data.workspaces) {
        console.log(\`[\${ws.wsKey}] \${ws.name} (\${ws.path}) | hello: \${ws.hasHello ? '有' : '无'} | memory: \${ws.memoryFiles} 个文件\`);
      }
    }
  }
}

async function main() {
  if (cmd === 'list') {
    let target = '';
    let point = '';
    for (let i = 1; i < rest.length; i++) {
      const a = rest[i];
      if (a === '--target') {
        if (!rest[i + 1]) {
          process.stderr.write('--target 后面要写对象名\\n');
          process.exit(2);
        }
        target = rest[++i];
      } else if (a.startsWith('--target=')) {
        target = a.slice(9);
      } else if (a === '--point') {
        if (!rest[i + 1]) {
          process.stderr.write('--point 后面要写上报点 id\\n');
          process.exit(2);
        }
        point = rest[++i];
      } else if (a.startsWith('--point=')) {
        point = a.slice(8);
      } else {
        process.stderr.write(\`未知参数：\${a}\\n\`);
        usage(2);
      }
    }
    const qp = [];
    if (target) qp.push(\`target=\${encodeURIComponent(target)}\`);
    if (point) qp.push(\`point=\${encodeURIComponent(point)}\`);
    const qs = qp.length ? \`?\${qp.join('&')}\` : '';
    const data = await callApi('GET', \`/api/evolve/list\${qs}\`);
    if (jsonOut) console.log(JSON.stringify(data, null, 2));
    else printHumanList(data);
    return;
  }

  if (cmd === 'apply') {
    const filePath = rest[1];
    if (!filePath || rest.length > 2) {
      process.stderr.write('用法: cosyee-evolve apply <changes.json> [--json]\\n');
      process.exit(2);
    }
    let payload;
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      payload = JSON.parse(raw);
    } catch (e) {
      process.stderr.write(\`读取或解析 \${filePath} 失败：\${e instanceof Error ? e.message : String(e)}\\n\`);
      process.exit(2);
    }
    const data = await callApi('POST', '/api/evolve/apply', payload);
    if (jsonOut) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    const chg = data?.change || {};
    console.log(\`已应用变更: \${chg.id || ''}\`);
    if (Array.isArray(chg.files)) {
      console.log(\`修改文件 (\${chg.files.length}): \${chg.files.map((x) => x.file).join(', ')}\`);
    }
    if (Array.isArray(chg.issueIds) && chg.issueIds.length) {
      console.log(\`已解决问题 (\${chg.issueIds.length}): \${chg.issueIds.join(', ')}\`);
    }
    if (Array.isArray(chg.overLimits) && chg.overLimits.length) {
      console.log(\`已写入，但以下项超出软上限 (\${chg.overLimits.length})，留到优化时处理:\`);
      for (const o of chg.overLimits) console.log(\`  \${o.item}: \${o.actual} > \${o.limit}\`);
    }
    return;
  }

  if (cmd === 'revert') {
    const changeId = rest[1];
    if (!changeId || rest.length > 2) {
      process.stderr.write('用法: cosyee-evolve revert <changeId> [--json]\\n');
      process.exit(2);
    }
    const data = await callApi('POST', '/api/evolve/revert', { changeId });
    if (jsonOut) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    console.log(\`已回退变更: \${changeId}\`);
    return;
  }

  if (cmd === 'resolve') {
    let commit = '';
    const ids = [];
    for (let i = 1; i < rest.length; i++) {
      const a = rest[i];
      if (a === '--commit') {
        if (!rest[i + 1]) {
          process.stderr.write('--commit 后面要写提交哈希\\n');
          process.exit(2);
        }
        commit = rest[++i];
      } else if (a.startsWith('--commit=')) {
        commit = a.slice(9);
      } else if (a.startsWith('-')) {
        process.stderr.write(\`未知参数：\${a}\\n\`);
        usage(2);
      } else {
        ids.push(a);
      }
    }
    if (!ids.length || !commit) {
      process.stderr.write('用法: cosyee-evolve resolve <iss…> --commit <hash> [--json]\\n');
      process.exit(2);
    }
    const data = await callApi('POST', '/api/evolve/resolve', { ids, commit });
    if (jsonOut) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    const resolved = Array.isArray(data?.issues) ? data.issues : [];
    if (resolved.length === 0) {
      console.log(\`未找到匹配的问题（提交 \${commit}）。\`);
    } else {
      console.log(\`已解决问题 (\${resolved.length})，提交 \${commit}: \${resolved.map((x) => x.id).join(', ')}\`);
    }
    return;
  }

  if (cmd === 'triage') {
    const codeIds = [];
    const watchIds = [];
    let mode = null;
    for (let i = 1; i < rest.length; i++) {
      const a = rest[i];
      if (a === '--code') {
        mode = 'code';
      } else if (a.startsWith('--code=')) {
        const v = a.slice(7);
        if (!v) {
          process.stderr.write('--code 后面要写问题 id\\n');
          process.exit(2);
        }
        codeIds.push(v);
        mode = null;
      } else if (a === '--watch') {
        mode = 'watch';
      } else if (a.startsWith('--watch=')) {
        const v = a.slice(8);
        if (!v) {
          process.stderr.write('--watch 后面要写问题 id\\n');
          process.exit(2);
        }
        watchIds.push(v);
        mode = null;
      } else if (a.startsWith('-')) {
        process.stderr.write(\`未知参数：\${a}\\n\`);
        usage(2);
      } else if (mode === 'code') {
        codeIds.push(a);
      } else if (mode === 'watch') {
        watchIds.push(a);
      } else {
        process.stderr.write(\`缺少分组参数（--code 或 --watch）：\${a}\\n\`);
        usage(2);
      }
    }
    if (!codeIds.length && !watchIds.length) {
      process.stderr.write('用法: cosyee-evolve triage [--code <iss…>] [--watch <iss…>] [--json]\\n');
      process.exit(2);
    }
    const payload = {};
    if (codeIds.length) payload.codeIds = codeIds;
    if (watchIds.length) payload.watchIds = watchIds;
    const data = await callApi('POST', '/api/evolve/triage', payload);
    if (jsonOut) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    const issues = Array.isArray(data?.issues) ? data.issues : [];
    const codeSet = new Set(codeIds);
    const watchSet = new Set(watchIds);
    const turnedCode = issues.filter((x) => codeSet.has(x.id)).map((x) => x.id);
    const turnedWatch = issues.filter((x) => watchSet.has(x.id)).map((x) => x.id);
    if (turnedCode.length) console.log(\`已转代码层 (\${turnedCode.length}): \${turnedCode.join(', ')}\`);
    if (turnedWatch.length) console.log(\`已转观察中 (\${turnedWatch.length}): \${turnedWatch.join(', ')}\`);
    return;
  }

  if (cmd === 'merge') {
    const file = rest[1];
    const contentFile = rest[2];
    if (!file || !contentFile || rest.length > 3) {
      process.stderr.write('用法: cosyee-evolve merge <file> <merged-content-file> [--json]\\n');
      process.exit(2);
    }
    let content;
    try {
      content = fs.readFileSync(contentFile, 'utf8');
    } catch (e) {
      process.stderr.write(\`读取 \${contentFile} 失败：\${e instanceof Error ? e.message : String(e)}\\n\`);
      process.exit(2);
    }
    const data = await callApi('POST', '/api/evolve/merge', { file, content });
    if (jsonOut) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    console.log(\`已合并出厂更新: \${file}\`);
    return;
  }

  if (cmd === 'report') {
    const payload = { fields: {} };
    for (let i = 1; i < rest.length; i++) {
      const a = rest[i];
      const eq = a.indexOf('=');
      const flag = eq > 0 ? a.slice(0, eq) : a;
      if (!flag.startsWith('--') || flag.length < 3) {
        process.stderr.write(\`未知参数：\${a}\n\`);
        usage(2);
      }
      const name = flag.slice(2);
      if (name === 'kind') {
        let list = '';
        try {
          const pts = await callApi('GET', '/api/evolve/points');
          list = Array.isArray(pts?.points) ? pts.points.map((p) => p.id).join(', ') : '';
        } catch {
          /* 取不到可选项也照样拒绝 */
        }
        process.stderr.write(\`上报点已改为声明制：用 --point <id>\${list ? \`，可选: \${list}\` : ''}\n\`);
        process.exit(2);
      }
      const v = eq > 0 ? a.slice(eq + 1) : rest[++i];
      if (v === undefined || v === '') {
        process.stderr.write(\`\${flag} 后面要写值\n\`);
        process.exit(2);
      }
      if (name === 'point') payload.point = v;
      else if (name === 'job') payload.jobId = v;
      else payload.fields[name] = name in payload.fields ? \`\${payload.fields[name]}\n\${v}\` : v;
    }
    if (!payload.point) {
      let list = '';
      try {
        const pts = await callApi('GET', '/api/evolve/points');
        list = Array.isArray(pts?.points) ? pts.points.map((p) => p.id).join(', ') : '';
      } catch {
        /* ignore */
      }
      process.stderr.write(\`用法: cosyee-evolve report --point <上报点> --<字段> <值> … [--json]\${list ? \`\n可选上报点: \${list}\` : ''}\n\`);
      process.exit(2);
    }
    const sessionId = process.env.COSYEE_SESSION_ID;
    if (sessionId) payload.sessionId = sessionId;
    const taskId = process.env.COSYEE_TASK_ID;
    if (taskId) payload.taskId = taskId;
    payload.cwd = process.cwd();
    const data = await callApi('POST', '/api/evolve/report', payload);
    if (jsonOut) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    if (data?.ignored || !data?.issue) {
      console.log('自我优化已关闭，未记录。');
      return;
    }
    const it = data.issue;
    console.log(\`已记录问题 \${it.id}（\${it.target}，上报点 \${it.point}，累计 \${it.count} 次\${it.severe ? '，严重' : ''}）。\`);
    return;
  }

  if (cmd === 'propose') {
    let filePath;
    for (let i = 1; i < rest.length; i++) {
      const a = rest[i];
      if (a === '--file') filePath = rest[++i];
      else if (a.startsWith('--file=')) filePath = a.slice(7);
      else {
        process.stderr.write(\`未知参数：\${a}\\n\`);
        usage(2);
      }
    }
    if (!filePath) {
      process.stderr.write('用法: cosyee-evolve propose --file <card.json> [--json]\\n');
      process.exit(2);
    }
    const sessionId = process.env.COSYEE_SESSION_ID;
    if (!sessionId) {
      process.stderr.write('缺少 COSYEE_SESSION_ID 环境变量：待审批卡片要知道把结论发回哪个会话，请在会话内运行本命令。\\n');
      process.exit(2);
    }
    let payload;
    try {
      payload = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (e) {
      process.stderr.write(\`读取或解析 \${filePath} 失败：\${e instanceof Error ? e.message : String(e)}\\n\`);
      process.exit(2);
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      process.stderr.write('卡片文件必须是 JSON 对象。\\n');
      process.exit(2);
    }
    const data = await callApi('POST', '/api/evolve/proposals', { ...payload, sessionId });
    if (jsonOut) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    console.log(data?.proposal?.id || '');
    return;
  }

  if (cmd === 'trace') {
    const id = rest[1];
    if (!id || rest.length > 2) {
      process.stderr.write('用法: cosyee-evolve trace <问题id> [--json]\\n');
      process.exit(2);
    }
    const data = await callApi('GET', \`/api/evolve/trace/\${encodeURIComponent(id)}\`);
    if (jsonOut) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    console.log(data?.text || '（无内容）');
    return;
  }

  if (cmd === 'replay-result') {
    const ref = rest[1];
    const src = rest[2];
    if (!ref || !src || rest.length > 3) {
      process.stderr.write('用法: cosyee-evolve replay-result <changeId|hello:<wsKey>> <结果 JSON 文件或 JSON 文本> [--json]\\n');
      process.exit(2);
    }
    let replay;
    try {
      replay = JSON.parse(src.trim().startsWith('{') ? src : fs.readFileSync(src, 'utf8'));
    } catch (e) {
      process.stderr.write(\`读不到回放结果：\${e instanceof Error ? e.message : String(e)}\\n\`);
      process.exit(2);
    }
    const data = await callApi('POST', '/api/evolve/replay-result', { changeId: ref, replay });
    if (jsonOut) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    console.log(\`已记录回放结论到变更 \${data?.change?.id || ref}。\`);
    return;
  }

  if (cmd === 'stage-result') {
    const src = rest[1];
    if (!src || rest.length > 2) {
      process.stderr.write('用法: cosyee-evolve stage-result <结果 JSON 文件或 JSON 文本> [--json]\\n');
      process.exit(2);
    }
    let payload;
    try {
      payload = JSON.parse(src.trim().startsWith('{') ? src : fs.readFileSync(src, 'utf8'));
    } catch (e) {
      process.stderr.write(\`读取或解析阶段结果失败：\${e instanceof Error ? e.message : String(e)}\\n\`);
      process.exit(2);
    }
    const data = await callApi('POST', '/api/evolve/stage-result', payload);
    if (jsonOut) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    console.log(\`已写回阶段结果：\${payload?.target || ''} [\${payload?.stage || ''}] → \${payload?.status || ''}。\`);
    return;
  }

  if (cmd === 'trigger-eval') {
    let target = '';
    let queriesFile = '';
    let descArg;
    let runs;
    let threshold;
    for (let i = 1; i < rest.length; i++) {
      const a = rest[i];
      if (a === '--target') target = rest[++i] || '';
      else if (a.startsWith('--target=')) target = a.slice(9);
      else if (a === '--queries') queriesFile = rest[++i] || '';
      else if (a.startsWith('--queries=')) queriesFile = a.slice(10);
      else if (a === '--description') descArg = rest[++i];
      else if (a.startsWith('--description=')) descArg = a.slice(14);
      else if (a === '--runs') runs = Number(rest[++i]);
      else if (a.startsWith('--runs=')) runs = Number(a.slice(7));
      else if (a === '--threshold') threshold = Number(rest[++i]);
      else if (a.startsWith('--threshold=')) threshold = Number(a.slice(12));
      else {
        process.stderr.write(\`未知参数：\${a}\\n\`);
        usage(2);
      }
    }
    if (!target || !queriesFile) {
      process.stderr.write('用法: cosyee-evolve trigger-eval --target <对象> --queries <file.json> [--description <文本或文件>] [--runs 3] [--threshold 0.5] [--json]\\n');
      process.exit(2);
    }
    let queries;
    try {
      const raw = JSON.parse(fs.readFileSync(queriesFile, 'utf8'));
      queries = Array.isArray(raw) ? raw : Array.isArray(raw?.queries) ? raw.queries : null;
      if (!queries) throw new Error('JSON 需为数组或包含 queries 数组');
    } catch (e) {
      process.stderr.write(\`读取 queries 文件失败：\${e instanceof Error ? e.message : String(e)}\\n\`);
      process.exit(2);
    }
    let description;
    if (descArg !== undefined) {
      try {
        description = fs.existsSync(descArg) && fs.statSync(descArg).isFile() ? fs.readFileSync(descArg, 'utf8').trim() : descArg;
      } catch {
        description = descArg;
      }
    }
    const body = {
      target,
      queries,
      ...(description !== undefined ? { description } : {}),
      ...(runs !== undefined ? { runsPerQuery: runs } : {}),
      ...(threshold !== undefined ? { threshold } : {}),
    };
    const data = await callApi('POST', '/api/evolve/trigger-eval', body);
    if (jsonOut) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    const pct = Math.round((data.accuracy ?? (data.total ? data.passed / data.total : 0)) * 100);
    const barPct = Math.round((data.passBar ?? 0.8) * 100);
    const barMark = data.meetsBar ? '达标' : '未达标';
    console.log(\`=== 触发评估：\${target}（通过 \${data.passed} / \${data.total}，准确率 \${pct}% · 门槛 \${barPct}%：\${barMark}）===\`);
    for (const r of data.results || []) {
      const mark = r.pass ? 'PASS' : 'FAIL';
      if (r.shouldTrigger && !r.pass && r.picked) console.log(Object.entries(r.picked).map(([name, n]) => \`\${name} × \${n}\`).join('，'));
      const expect = r.shouldTrigger ? '应触发' : '不应触发';
      console.log(\`[\${mark}] \${r.triggers}/\${r.runs} (\${Math.round(r.rate * 100)}%) | \${expect} | \${r.query}\`);
    }
    return;
  }

  if (cmd === 'skill-opt') {
    let target = '';
    for (let i = 1; i < rest.length; i++) {
      const a = rest[i];
      if (a === '--target') target = rest[++i] || '';
      else if (a.startsWith('--target=')) target = a.slice(9);
      else {
        process.stderr.write(\`未知参数：\${a}\\n\`);
        usage(2);
      }
    }
    if (!target) {
      process.stderr.write('用法: cosyee-evolve skill-opt --target <对象> [--json]\\n');
      process.exit(2);
    }
    const data = await callApi('GET', \`/api/evolve/skill-opt?target=\${encodeURIComponent(target)}\`);
    if (jsonOut) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    console.log(\`=== Skill 优化状态：\${data.target}（hash=\${data.hash}\${data.pattern ? \`，提议模式=\${data.pattern}\` : ''}）===\`);
    for (const key of ['struct', 'cases', 'effect', 'improve', 'trigger']) {
      const rec = data.stages?.[key] || {};
      const v = data.view?.[key] || rec.status || 'todo';
      const lock = data.locks?.[key] ? \` [锁定: \${data.locks[key]}]\` : '';
      console.log(\`  \${key}: \${v}\${lock}\${rec.summary ? \` — \${rec.summary}\` : ''}\`);
    }
    const checks = data.stages?.struct?.checks || [];
    if (checks.length) {
      console.log('程序与模型结构检查项：');
      for (const c of checks) {
        const mark = c.ok === true ? 'OK' : c.ok === 'warn' ? 'WARN' : 'FAIL';
        console.log(\`  [\${mark}] (\${c.by}) \${c.rule}: \${c.value}\${c.file ? \` (\${c.file})\` : ''}\`);
      }
    }
    return;
  }

  if (cmd === 'upstream') {
    if (rest.length > 1) {
      process.stderr.write('用法: cosyee-evolve upstream [--json]\\n');
      process.exit(2);
    }
    const data = await callApi('GET', '/api/evolve/upstream');
    if (jsonOut) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    console.log(\`commit: \${data.commit || 'unknown'}\`);
    console.log(\`source: \${data.source || 'bundled'}\`);
    console.log(\`dir: \${data.dir || ''}\`);
    if (data.latest) console.log(\`latest: \${data.latest}\`);
    if (data.error) console.log(\`error: \${data.error}\`);
    return;
  }
}

main().catch((e) => {
  process.stderr.write(\`错误：\${e instanceof Error ? e.message : String(e)}\\n\`);
  process.exit(1);
});
`;
}

/** 渲染 cosyee:evolve 的 SKILL.md 正文 */
export function evolveSkillMarkdown(wrapper: string): string {
  return fillTemplate(readSkillAsset('evolve'), evolveSkillVars(wrapper));
}

/** 生成（或刷新）cosyee:evolve 插件文件（源码与服务模式均渲染；清理旧版 skills/skill-evolve/） */
export function ensureEvolvePlugin(o: EvolvePluginOptions): string {
  const platform = o.platform ?? process.platform;
  const nodeBin = posixPath(o.nodePath ?? process.execPath, platform);
  const isElectron = o.isElectron ?? Boolean(process.versions.electron);

  const legacyTarget = path.join(o.pluginDir, 'skills', LEGACY_EVOLVE_SKILL_NAME);
  if (fs.existsSync(legacyTarget)) {
    fs.rmSync(legacyTarget, { recursive: true, force: true });
  }

  const cliScript = path.join(o.pluginDir, 'bin', 'cosyee-evolve.mjs');
  const wrapper = path.join(o.pluginDir, 'bin', 'cosyee-evolve');
  currentWrapper = posixPath(wrapper, platform);
  const rawApiFile = o.agentApiFile !== undefined ? o.agentApiFile : defaultAgentApiFile();
  const agentApiFile = rawApiFile ? posixPath(rawApiFile, platform) : null;
  writeIfChanged(cliScript, evolveCliSource(), 0o644);
  writeIfChanged(
    wrapper,
    evolveWrapperScript({ nodeBin, cliScript: posixPath(cliScript, platform), isElectron, agentApiFile }),
    0o755,
  );

  const manifestPath = path.join(o.pluginDir, '.claude-plugin', 'plugin.json');
  if (!fs.existsSync(manifestPath)) {
    writeIfChanged(
      manifestPath,
      JSON.stringify({ name: PLUGIN_NAME, description: '内置工具', version: '1.0.0' }, null, 2) + '\n',
      0o644,
    );
  }

  // evolve skill 本身不是优化对象，不追加问题记录页脚
  renderSkillDir({
    dir: 'evolve',
    target: path.join(o.pluginDir, 'skills', EVOLVE_SKILL_NAME),
    vars: evolveSkillVars(posixPath(wrapper, platform)),
  });
  return o.pluginDir;
}

/**
 * 递归监听内置资源，去抖后回调重新渲染：源码仓库里的出厂 assets（repoRoot，服务模式为 null）
 * 和用户目录 userRoot（忽略同步用的 .factory 目录和 .factory.json）。返回清理函数（服务关闭时调用）。
 */
export function watchSkillAssets(
  roots: { repoRoot: string | null; userRoot: string | null },
  onChange: () => void,
  debounceMs = 200,
): () => void {
  const watchers: fs.FSWatcher[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const schedule = () => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (closed) return;
      try {
        onChange();
      } catch (e) {
        console.error('重新渲染内置 skill 插件失败', e);
      }
    }, debounceMs);
    timer.unref?.();
  };

  const watch = (target: string, ignore?: (file: string) => boolean) => {
    try {
      const w = fs.watch(target, { recursive: true }, (_event, file) => {
        if (file && ignore?.(String(file))) return;
        schedule();
      });
      w.on('error', () => {
        /* 忽略监听错误（如目录被临时重建） */
      });
      w.unref?.();
      watchers.push(w);
    } catch {
      /* 不支持递归监听或目录不可读时跳过 */
    }
  };

  if (roots.repoRoot) {
    for (const dir of ASSET_DIRS) {
      const assetsPath = skillAssetsSourceDir(roots.repoRoot, dir);
      if (fs.existsSync(assetsPath)) watch(assetsPath);
    }
  }
  if (roots.userRoot) {
    try {
      fs.mkdirSync(roots.userRoot, { recursive: true, mode: 0o700 });
    } catch {
      /* 建不出来时 watch 会失败并跳过 */
    }
    // 相对路径第一段以 .factory 开头的是同步自己写的底稿和记录
    watch(roots.userRoot, (file) => file.startsWith('.factory'));
  }

  return () => {
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    for (const w of watchers) {
      try {
        w.close();
      } catch {
        /* 忽略关闭错误 */
      }
    }
  };
}
