---
paths:
  - server/src/evolve/memoryScan.ts
  - server/src/evolve/memoryView.ts
  - server/src/evolve/roots.ts
  - web/src/ui/evolve/MemoryTab.tsx
---

## 概要

记忆指 Claude Code 自动记忆：每个工作区的 `memory/` 目录，`MEMORY.md` 索引加每条一个 `.md`。evolve 负责把它分流到全局注入、项目知识或内置 skill，并去重。

## 目录与未整理判定

- 目录：主账号 `~/.claude/projects/<编码路径>/memory`（登录账号的 `projects` 是指向它的目录联接），加上委派账号 `~/.claude-subagents/<acct>/projects/<编码路径>/memory`（`roots.ts` `memoryDirsForPaths`）。同一仓库的工作树合并到代表工作区（`memoryScan.ts` `groupWorkspaces`）。
- 未整理：修改时间晚于上次整理时间的 `.md`（不含 `MEMORY.md`）。上次整理时间存 `<数据目录>/evolve/memory-state.json`，只在 evolve apply 改到记忆文件时更新。
- 自动上报：未整理 ≥10 条，或 ≥1 条且距上次整理 ≥14 天，上报为 `memory:<wsKey>` 问题。

## 面板「记忆」页

- `GET /api/evolve/memory` → `EvolveMemoryView`（`memoryView.ts`，只读）：每条记忆的 frontmatter（name、description、metadata.type）、正文、是否未整理、是否写进同目录 `MEMORY.md`；以及索引里指向不存在文件的链接。
- 页面按用户 / 反馈 / 项目 / 参考分组展示，标「未整理」「未写入索引」。
- 「整理记忆」按钮在该工作区目录新开会话，发送 `/cosyee:evolve memory:<wsKey>`。evolve skill 第二节第 3 条：此时即使没有上报的问题也要全量审阅，方案先列出当前全部记忆，再逐条给去向。
- 记忆的修改仍只走 evolve apply（`@memory/` 路径，只减不增，只允许新建 `MEMORY.md`）。
