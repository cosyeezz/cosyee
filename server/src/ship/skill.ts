// 内置 ship skill（cosyee:ship）：在 Cosyee 的本地插件目录（claude --plugin-dir，与内置浏览器、2FA 共用）里生成
//   skills/ship/SKILL.md          用法说明（中文，写死本机脚本的绝对路径）
//   skills/ship/scripts/ship.py   拉取合并 / push / 触发流水线脚本（正文见 ./script.ts）
// 每次启动 claude 进程时调用，内容没变不重写。
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_NAME, shq } from '../browser/skill.js';
import { SHIP_PY } from './script.js';

export const SHIP_SKILL_NAME = 'ship';
export const SHIP_FULL_SKILL = `${PLUGIN_NAME}:${SHIP_SKILL_NAME}`;

export interface ShipPluginOptions {
  /** 插件目录，与内置浏览器共用（<数据目录>/claude-plugin） */
  pluginDir: string;
  platform?: NodeJS.Platform;
}

/** 写进文档里的路径：Windows 上换成正斜杠（Git Bash 认） */
const posixPath = (p: string, platform: NodeJS.Platform): string =>
  platform === 'win32' ? p.replace(/\\/g, '/') : p;

/** 内容不同才写（原子写入） */
function writeIfChanged(file: string, content: string, mode: number): void {
  try {
    if (fs.readFileSync(file, 'utf8') === content) return;
  } catch {
    /* 不存在：写入 */
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode });
  if (process.platform !== 'win32') fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

/** SKILL.md：script 是 ship.py 的绝对路径（正斜杠） */
export function shipSkillMarkdown(script: string): string {
  const S = `python ${shq(script)}`;
  return `---
name: ${SHIP_SKILL_NAME}
description: 通用的 git 同步/推送/触发流水线快捷脚本，作用于当前所在项目的 git 仓库。拉取远端最新代码并合并本地改动（含冲突解决）、push、push 后触发后端/客户端流水线，可任意组合，默认 = 拉取合并 + push。用户说"拉一下代码""同步代码""合并最新代码""推一下""push""提交并推送""触发流水线""跑一下后端/客户端流水线""ship"等任何拉取/合并/推送/触发 CI 的需求时都使用本 skill，直接调脚本，不要手动逐条敲 git 命令。
---

# ship：拉取合并 / push / 触发流水线

脚本（绝对路径，原样使用；仅依赖 Python 3 标准库和 git，GitHub 流水线需要已登录的 \`gh\`）：

\`\`\`bash
${S} [步骤...] [选项]
\`\`\`

没有 \`python\` 命令时换成 \`python3\`（Windows 上也可用 \`py -3\`）。
**在目标项目目录下运行**（或其任意子目录 / worktree），脚本自动识别当前仓库、分支、上游，不写死任何仓库。

## 意图 → 命令

| 用户说 | 命令 |
|---|---|
| ship / 同步并推送 / 没说具体（默认） | \`${S}\` （= pull push） |
| 拉代码 / 合并最新代码 | \`${S} pull\` |
| push / 推一下 | \`${S} push\` |
| push 并触发后端 | \`${S} push backend\` |
| push 并触发客户端 | \`${S} push client\` |
| 拉取、推送、前后端都触发 | \`${S} pull push backend client\` |
| 把 master 合进当前分支再推 | \`${S} --from master\` |
| 触发并等结果 | 加 \`--wait\`（耗时长时用 run_in_background 运行） |
| 带流水线参数 | 加 \`-f version=1.2.0\` |
| 看状态 / 有哪些流水线 | \`${S} status\` |

- 步骤任意组合，执行顺序固定 pull → push → 流水线；写了流水线就自动包含 push。
- 用户只说"推送并触发 X"时，用 \`pull push X\`，先同步再推更稳。
- 用户明确要求时才跑一下 \`--dry-run\` 预览；正常情况下直接执行，用户调用本 skill 本身就是授权。

## 根据退出码 / 最后一行 \`RESULT:\` 处理

- \`ok\`：一两句话汇报结果（合入几个提交、推送了什么、流水线链接）。
- \`dirty\`（退出码 3）：要 push 但有未提交改动。脚本会列出文件和最近的提交风格。
  - 文件看起来都是正常工作内容时：按仓库风格写提交信息，加上 \`-m "..."\` 用原步骤重跑（会先 \`git add -A\`）。
  - 有疑似不该提交的文件（.env、密钥、大二进制、临时文件）时：先问用户。
  - 用户说"只推已提交的"时：加 \`--keep-dirty\`。
- \`conflict\`（退出码 2）：
  1. 逐个读冲突文件，理解两边意图后合并（不能简单地只保留一边）。rebase 中 ours = 远端，theirs = 正在重放的本地提交。
  2. 语义上无法判断取舍时，把冲突片段给用户看，问用户。
  3. 改完后运行 \`${S} continue\`。脚本会检查冲突标记、自动 add，并继续剩余步骤。可能还有下一轮冲突，重复即可。
  4. 用户要放弃时：\`${S} abort\`，恢复到执行前（包括未提交改动）。
- \`error\`：读错误信息。例如"本地落后，需先 pull"就改成带 pull 重跑；其它错误如实告诉用户。

## 流水线来源（按项目）

1. **自动识别**（零配置）：扫描当前仓库 \`.github/workflows\` 中带 \`workflow_dispatch\` 的 workflow。
   - 文件名（去扩展名）直接可用作步骤名，例如 \`docker-build\`。
   - 文件名或 \`name:\` 命中关键词且唯一时，映射为 \`backend\`（backend/server/api/service/后端）或 \`client\`（client/frontend/web/app/ui/客户端/前端）。
   - 匹配到多个时脚本会报出候选，让用户选一个或写配置。
2. **配置文件**（优先于自动识别）：仓库根 \`.ship.json\`（团队共享），或 \`.git/ship.json\`（仅本机）。\`${S} init [--shared]\` 生成模板。

\`\`\`json
{
  "remote": "origin",
  "pull": "rebase",
  "pipelines": {
    "backend": {"type": "github", "workflow": "docker-build.yaml", "ref": "{branch}", "inputs": {"version": "0.1.0"}},
    "client":  {"type": "webhook", "url": "https://jenkins.xx/job/app/buildWithParameters?token=$JENKINS_TOKEN&BRANCH={branch}"},
    "deploy":  {"type": "command", "run": "bash scripts/deploy.sh {branch} {short_sha}"}
  }
}
\`\`\`
- type：\`github\`（gh workflow run，可加 \`repo\` 跨仓库）、\`webhook\`（HTTP 触发，支持 Jenkins、GitLab 等）、\`command\`（任意命令）。
- 模板变量：\`{branch} {sha} {short_sha} {remote} {root}\`，以及 \`-f\` 传入的键。\`$ENV\` 会展开为环境变量。**token 一律放环境变量，不要写进配置。**
- \`-f KEY=VAL\` 会覆盖 inputs 中的同名参数；自动识别的 workflow 则直接作为 inputs 传入。

## 安全约束

- 脚本从不 force push，也不使用 \`--no-verify\`。不要绕过脚本手动执行 \`push -f\`、\`reset --hard\` 这类操作。
- push 被拒（远端有新提交）时，改为 \`pull push ...\` 重跑，不要强推。
- 用户没提到流水线时，不主动触发流水线。
`;
}

/** 生成（或刷新）ship skill 到共享插件目录 */
export function ensureShipPlugin(o: ShipPluginOptions): string {
  const platform = o.platform ?? process.platform;
  const dir = path.join(o.pluginDir, 'skills', SHIP_SKILL_NAME);
  const script = path.join(dir, 'scripts', 'ship.py');
  writeIfChanged(script, SHIP_PY, 0o755);
  writeIfChanged(path.join(dir, 'SKILL.md'), shipSkillMarkdown(posixPath(script, platform)), 0o644);
  return o.pluginDir;
}
