# 写作约束

## frontmatter 与正文

- `name:` 用占位符 `SKILL_NAME`（双花括号包裹），不要写死短名。
- description 是触发依据：写清做什么、用户怎么说或什么场景时触发、哪些相近场景不触发。仅手动的以「仅在用户主动要求时触发。」开头。
- 正文只放流程和索引；细节放 `references/*.md`，正文里写明「什么时候读哪个文件」。

## 品牌约束

- 模型可见文本（SKILL.md、references、脚本输出与注释）不写应用品牌名，也不写具体模型厂商名。
- 机器标识可以保留：skill 全名 `cosyee:<x>`、命令名 `cosyee-<x>`、环境变量 `COSYEE_*`、数据目录 `.cosyee`、插件目录 `claude-plugin`、源码路径。
- 测试里先剥离这些标识再查禁用词。

## 占位符

- 形如 `{{大写名}}`，由 `skill.ts` 的 vars 提供。
- SKILL.md 渲染后残留任何 `{{` 都会报错，正文里不能出现字面 `{{`。
- references 与脚本只拦截残留的 `{{大写名}}`，模板语法、f-string 等正常的 `{{` 可以用。

## 篇幅

- 字数按类型分档（码点计，正文不含 frontmatter），超拒绝线时 `/evolve` 结构检查不通过、写入被拒：
  - description：100 字警告、200 字拒绝。
  - 正文：`domain`（正文只放分流，细节在 references）500 / 1000；`guide` 1500 / 2500；`conditional` 2000 / 3000；`single`（工作流一次说清）5000 / 8000。
  - `references/` 单文件 3000 字警告，超了再拆一层。
- 新建时在 `server/src/evolve/growth/skill__cosyee__<短名>/spec.json` 写 `{ "type": "<类型>" }`，没写按 `single` 检查。
- 出厂版本写得越满，后续可优化空间越小：每个文件精炼，避免重复，同一条规律只写一处。

## 脚本

- 零依赖，Node ≥ 22（自带 `fetch`、`WebSocket`）；用到的全局能力缺失时启动即报清楚的错误。
- 路径在 Windows 上写成正斜杠；拼进 shell 的参数用 `shq` 转义。
- Windows 上的 Bash 是 Git Bash，包装脚本固定 `#!/bin/sh`。
- 输出面向模型：结果写 stdout（结构化的用 JSON），错误写 stderr 并以非 0 退出。
- 起子进程或浏览器的，退出前一定清理，只清理自己启动的。
