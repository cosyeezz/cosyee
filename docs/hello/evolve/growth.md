---
paths:
  - server/src/evolve/growth/
  - server/src/evolve/points.ts
  - server/src/evolve/skill.ts
  - server/src/skillAssets.ts
  - server/src/delegate/skillInject.ts
  - server/src/hello/assets/SKILL.md
---

## 概要

- 纳入名单：出厂 `server/src/evolve/growth/config.json` 的 `included`（默认只有 `skill:cosyee:hello`）；用户层 `<dataHome>/evolve/growth/config.json` 存在时**整体覆盖**出厂名单（`readGrowthConfig`）。写入走 `writeGrowthConfig`。
- 服务：`EvolveService.growthIncluded()` / `isGrowthCandidate(t)`（`EVOLVE_SKILL_DIRS` 里的内置 skill，或已装的 `skill:user:<name>`）/ `setGrowthIncluded(t, on)`（写用户层名单后回调 `onGrowthChange`；纳入不可纳入的对象抛错，移出不校验）/ `growthFooter(t)`。
- HTTP：`GET /api/evolve/growth` → `{ included }`；`POST { target, included }` → `{ ok, included }`。面板「纳入成长」开关用，不在 agent 路由前缀里。
- 页脚：`growthFooter` 只在开关开启且已纳入时返回 `evolveFooter(footerPoints(points, t))`。骨架为 `## 上报` + 固定句 + 每个上报点一条 `- <footer>`；`footerPoints` 只取该对象自己声明、非 sys、非内置、footer 非空的点；一个都没有就不加页脚。未纳入的 skill 没有任何页脚（旧的通用「## 问题记录」页脚已删）。
- `{{W}}`：footer 原文保留 `{{W}}`，`renderSkillDir` 追加页脚前用该 skill 自己的 vars 做 `fillTemplate`（非严格），与正文替换一致；hello 换成 cosyee-hello 包装脚本。
- `server.ts` 的 `evolveFooterFor(fullSkill)` = `evolve.growthFooter('skill:' + fullSkill)`；`onEnabledChange` / `onGrowthChange` 都重渲染插件并 `syncUserSkillBlocks()`，启动时也同步一次。
- 自装 skill：`syncUserSkillBlocks` 在原件末尾写 `<!-- cosyee-evolve:begin -->`…`<!-- cosyee-evolve:end -->` 区块（`applyGrowthBlock`，只替换区块内，保留 CRLF 与区块后的用户内容）；取消纳入或关开关时移除。
- 剥离：`stripEvolveFooter` 认新「## 上报」（靠固定句）与旧「## 问题记录」（靠上报命令 / 旧工具名），循环剥到不变；委派注入（`skillInject.readBuiltinSkill`）传 `legacyOnly`，保留「上报」页脚，只读子代理也照它上报。
- hello 正文已不含 miss 上报（读取流程第 3 步与「没查到相关记录」都删了），miss 只在页脚；开关关闭时不再上报 miss。「## 知识库不符（收到的会话：…）」标题带给接收方的指令，`HELLO_MISMATCH_RE` 按前缀匹配仍认。

## 踩坑

- 成长针对全局共享技能 `~/.agents/skills/`，与数据目录无关。原生目录及项目范围不作为全局写入目标。不同数据目录可能共用同一份文档，`<dataHome>/evolve/growth/blocks.json` 仅登记当前数据目录写入的区块，移除时只处理这些记录。测试必须隔离执行环境主目录。
- [本机双引擎候选](../engine/local-dual.md)在启动时准备内置插件，部分生成失败时首用仍会重试。旧版在会话启动时才渲染。两者都不能以 `claude-plugin/skills` 是否存在判断全部技能已生成。
- hello.miss 的 footer 写「`--found` 逗号分隔」，而 `path_exists` 按换行拆；hello CLI 把 `--found` 参数里的逗号拆开再按换行拼接。

## 关键变更

- 页脚从「所有内置 skill 一段通用 report」改为「只给纳入成长的 skill、按 points.json 声明拼」：上报点由声明定义后，页脚文字随声明走审核，未纳入的 skill 各少约 120 字。
