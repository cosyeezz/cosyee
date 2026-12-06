---
paths:
  - .git/
---

## 概要

- 主工作区 F:\Cosyee 常被多个会话同时改，index 里可能已有别的会话暂存的改动。
- 提交前先 `git diff --cached --stat`，用 `git commit -m ... -- <自己的路径>` 只提交自己的路径；对比改动前后用 `git show HEAD:<文件>` 或临时副本，不用 `git stash`（会把别人的改动一起收走）。
- 同一文件混有别人的改动时只拣自己的 hunk：用带上下文的补丁（默认 -U3），或 `git show HEAD:<文件>` 加上自己的改动后 `git hash-object -w --stdin` + `git update-index --cacheinfo` 写进 index。
- 提交前 `git checkout-index -a --prefix=.tmp/idx/` 导出 index，跑 tsc 和相关测试，确认要提交的内容能单独通过。

## 踩坑

- 远端 SKILL.md 引用了不存在的文件 → `git add <自己的文件> && git commit` 把别的会话暂存的删除一起提交 → 补恢复提交 9388a49。
- 路由插进别的分支内部、api.ts 表达式被截断，CI 才发现 → 用 `git diff -U0` + `git apply --cached --unidiff-zero` 拣 hunk，漏掉的别人 hunk 让行号偏移、补丁仍「应用成功」（40486d7）→ 补 8c82aa4；零上下文补丁不要用。
