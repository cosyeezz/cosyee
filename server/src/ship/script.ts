// ship skill 的脚本正文（Python 3 标准库 + git，GitHub 流水线用已登录的 gh）。
// 由 ensureShipPlugin 写到 <插件目录>/skills/ship/scripts/ship.py。正文里不能出现反引号和 ${（String.raw 模板）。
export const SHIP_PY = String.raw`#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""ship —— 把常用 git 流程脚本化：拉取合并 / push / 触发流水线，可任意组合。

用法:
  ship.py                         默认 = pull push
  ship.py [pull] [push] [流水线名...] 任意组合；执行顺序固定为 pull → push → 流水线；
                                  指定了流水线时自动包含 push
  ship.py continue                解决冲突后继续剩余步骤
  ship.py abort                   放弃本次拉取合并，恢复到执行前
  ship.py status                  查看分支 / 领先落后 / 改动 / 已配置流水线
  ship.py init [--shared]         生成配置模板（默认写到 .git/ship.json，--shared 写到仓库根 .ship.json）

选项:
  -m MSG          先 git add -A 并提交（可多次 -m 组成多段提交信息）
  --keep-dirty    有未提交改动时不提交，只推送已提交的内容
  --from BRANCH   pull 时额外合并 <remote>/BRANCH（例如把 master 合进功能分支）
  --merge/--rebase  覆盖配置中的 pull 策略（默认 rebase）
  -f KEY=VALUE    覆盖流水线 inputs 中同名参数，也可在模板里用 {KEY} 引用
  --wait          GitHub 流水线触发后等待结束，失败时输出失败日志
  --dry-run       只打印将要执行的写操作（fetch 仍会执行）

退出码: 0 成功 / 1 失败 / 2 有冲突待解决 / 3 有未提交改动需决定
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

SCRIPT = Path(__file__).resolve()
RESERVED = ("continue", "abort", "status", "init")
STEP_ALIASES = {"pull": "pull", "sync": "pull", "push": "push"}
DEFAULT_CFG = {"remote": "origin", "pull": "rebase", "pipelines": {}}
STATE_NAME = "ship-state.json"


class ShipError(Exception):
    pass


class Conflict(Exception):
    def __init__(self, files, where):
        super().__init__(where)
        self.files, self.where = files, where


class Dirty(Exception):
    pass


# ---------------------------------------------------------------- 基础工具
def log(tag, msg=""):
    print(f"[{tag}] {msg}" if msg else f"[{tag}]", flush=True)


def run(cmd, check=True, env=None, shell=False):
    p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                       errors="replace", env=env, shell=shell)
    if check and p.returncode != 0:
        shown = cmd if isinstance(cmd, str) else " ".join(map(str, cmd))
        raise ShipError(f"命令失败: {shown}\n{((p.stderr or '') + (p.stdout or '')).strip()}")
    return p


def git(*args, check=True, env=None):
    return run(["git", *args], check=check, env=env)


def gout(*args):
    p = git(*args, check=False)
    return p.stdout.strip() if p.returncode == 0 else ""


def count(rng):
    o = gout("rev-list", "--count", rng)
    return int(o) if o.isdigit() else 0


def conflicted():
    return [l for l in gout("diff", "--name-only", "--diff-filter=U").splitlines() if l]


def changed_files():
    return [l for l in git("status", "--porcelain", "-uall").stdout.splitlines() if l.strip()]


def ref_exists(ref):
    return git("rev-parse", "--verify", "-q", ref + "^{commit}", check=False).returncode == 0


def has_markers(path):
    try:
        data = path.read_bytes()
    except (FileNotFoundError, IsADirectoryError, PermissionError):
        return False
    if b"\0" in data[:8000]:
        return False
    for line in data.decode("utf-8", errors="replace").splitlines():
        if line.startswith("<<<<<<<") or line.startswith(">>>>>>>"):
            return True
    return False


AUTO_KEYWORDS = {
    "backend": ("backend", "server", "api", "service", "后端", "服务端"),
    "client": ("client", "frontend", "front", "web", "app", "ui", "客户端", "前端"),
}


def kw_match(kw, text):
    """英文关键词按整词匹配（避免 build 命中 ui），中文按子串。"""
    text = text.lower()
    if kw.isascii():
        return re.search(rf"(?<![a-z]){re.escape(kw)}(?![a-z])", text) is not None
    return kw in text


def auto_pipelines(root):
    """扫描 .github/workflows 中支持手动触发（workflow_dispatch）的 workflow：
    - 每个 workflow 以文件名（去扩展名）注册为步骤名，如 docker-build
    - 文件名或 name: 命中关键词且唯一时，注册为 backend / client"""
    wf_dir = root / ".github" / "workflows"
    found = {}
    for f in sorted(wf_dir.glob("*.y*ml")) if wf_dir.is_dir() else []:
        try:
            text = f.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        if "workflow_dispatch" not in text:
            continue
        title = next((l.split(":", 1)[1].strip().strip("'\"") for l in text.splitlines()
                      if l.startswith("name:")), f.stem)
        found[f.stem.lower()] = {"type": "github", "workflow": f.name, "desc": f"{title}（自动识别 {f.name}）",
                                 "title": title, "auto": True}
    pipes = dict(found)
    for alias, kws in AUTO_KEYWORDS.items():
        if alias in pipes:
            continue
        hits = [k for k, p in found.items() if any(kw_match(w, k + " " + p["title"]) for w in kws)]
        if len(hits) == 1:
            pipes[alias] = found[hits[0]]
        elif len(hits) > 1:
            pipes[alias] = {"ambiguous": hits}
    return pipes


class Ctx:
    def __init__(self, dry):
        self.dry = dry
        self.fields = {}
        if git("rev-parse", "--is-inside-work-tree", check=False).returncode != 0:
            raise ShipError("当前目录不是 git 仓库")
        self.root = Path(gout("rev-parse", "--show-toplevel"))
        os.chdir(self.root)
        self.git_dir = Path(gout("rev-parse", "--absolute-git-dir"))
        common = gout("rev-parse", "--path-format=absolute", "--git-common-dir") or gout("rev-parse", "--git-common-dir")
        self.common_dir = Path(common) if os.path.isabs(common) else (self.root / common).resolve()
        self.cfg, self.cfg_path = self._load_cfg()
        self.remote = self.cfg.get("remote") or "origin"
        self.state_path = self.git_dir / STATE_NAME

    def _load_cfg(self):
        for p in (self.root / ".ship.json", self.common_dir / "ship.json"):
            if p.is_file():
                try:
                    data = json.loads(p.read_text(encoding="utf-8"))
                except json.JSONDecodeError as e:
                    raise ShipError(f"配置文件 JSON 格式错误: {p}: {e}")
                return {**DEFAULT_CFG, **data}, p
        return dict(DEFAULT_CFG), None

    @property
    def branch(self):
        return gout("symbolic-ref", "--short", "-q", "HEAD")

    @property
    def pipelines(self):
        """配置里的流水线优先；未配置的名字从当前仓库 .github/workflows 自动识别。"""
        if not hasattr(self, "_pipes"):
            self._pipes = {**auto_pipelines(self.root), **(self.cfg.get("pipelines") or {})}
        return self._pipes

    def act(self, *args, check=True, env=None):
        """会修改仓库的 git 命令；dry-run 时只打印。"""
        if self.dry:
            log("dry-run", "git " + " ".join(args))
            return subprocess.CompletedProcess(args, 0, "", "")
        return git(*args, check=check, env=env)

    def op_in_progress(self):
        g = self.git_dir
        if (g / "rebase-merge").exists() or (g / "rebase-apply").exists():
            return "rebase"
        if (g / "MERGE_HEAD").exists():
            return "merge"
        if (g / "CHERRY_PICK_HEAD").exists():
            return "cherry-pick"
        return None

    def upstream(self, br=None):
        """返回 (remote, 远端分支名)；没有上游时返回 (None, None)。"""
        br = br or self.branch
        r = gout("config", f"branch.{br}.remote")
        m = gout("config", f"branch.{br}.merge")
        if r and m and r != ".":
            return r, m[len("refs/heads/"):] if m.startswith("refs/heads/") else m
        return None, None

    # 状态文件（冲突中断后用于 continue / abort）
    def save_state(self, st):
        if not self.dry:
            self.state_path.write_text(json.dumps(st, ensure_ascii=False, indent=2), encoding="utf-8")

    def load_state(self):
        if self.state_path.is_file():
            return json.loads(self.state_path.read_text(encoding="utf-8"))
        return None

    def clear_state(self):
        try:
            self.state_path.unlink()
        except FileNotFoundError:
            pass

    # 模板变量
    def tpl(self, s):
        if isinstance(s, dict):
            return {k: self.tpl(v) for k, v in s.items()}
        if isinstance(s, list):
            return [self.tpl(v) for v in s]
        if not isinstance(s, str):
            return s
        sha = gout("rev-parse", "HEAD")
        vals = {"branch": self.branch, "sha": sha, "short_sha": sha[:7],
                "remote": self.remote, "root": str(self.root), **self.fields}
        for k, v in vals.items():
            s = s.replace("{" + k + "}", str(v))
        return os.path.expandvars(s)


# ---------------------------------------------------------------- 步骤：commit
def step_commit(ctx, messages):
    if not changed_files():
        log("commit", "没有需要提交的改动")
        return
    ctx.act("add", "-A")
    args = ["commit"]
    for m in messages:
        args += ["-m", m]
    ctx.act(*args)
    if not ctx.dry:
        log("commit", gout("log", "-1", "--format=%h %s"))


def report_dirty(ctx):
    files = changed_files()
    log("dirty", f"工作区有 {len(files)} 处未提交改动：")
    for f in files[:40]:
        print("   " + f)
    if len(files) > 40:
        print(f"   ... 另有 {len(files) - 40} 处")
    stat = gout("diff", "HEAD", "--shortstat")
    if stat:
        log("dirty", stat)
    log("dirty", "最近的提交信息（供参考风格）：")
    for l in gout("log", "-5", "--format=%s").splitlines():
        print("   " + l)
    log("next", f'提交并继续: python "{SCRIPT}" -m "提交信息" <原步骤>；'
                f'不提交只推已提交内容: 加 --keep-dirty')


# ---------------------------------------------------------------- 步骤：pull
def step_pull(ctx, opts, rest):
    br = ctx.branch
    log("pull", f"分支 {br}，fetch {ctx.remote} ...")
    git("fetch", ctx.remote, "--prune")
    targets = []
    ur, ub = ctx.upstream(br)
    if ur and ur != ctx.remote:
        git("fetch", ur, "--prune")
    if ur and ref_exists(f"{ur}/{ub}"):
        targets.append(f"{ur}/{ub}")
    elif not ur and ref_exists(f"{ctx.remote}/{br}"):
        targets.append(f"{ctx.remote}/{br}")
    else:
        log("pull", f"远端还没有 {br} 分支，跳过同分支拉取")
    if opts.from_branch:
        ref = f"{ctx.remote}/{opts.from_branch}"
        if not ref_exists(ref):
            raise ShipError(f"远端不存在 {ref}")
        if ref not in targets:
            targets.append(ref)
    if not targets:
        return

    st = {"orig_head": gout("rev-parse", "HEAD"), "stashed": False, "stash_sha": None,
          "strategy": opts.strategy or ctx.cfg.get("pull") or "rebase",
          "targets": targets, "rest": rest,
          "wait": opts.wait, "fields": ctx.fields, "keep_dirty": opts.keep_dirty}
    if changed_files():
        log("pull", "工作区有未提交改动，先 stash 暂存，合并后恢复")
        ctx.act("stash", "push", "-u", "-m", "ship-autostash")
        st["stashed"] = True
        st["stash_sha"] = gout("rev-parse", "-q", "--verify", "stash@{0}") if not ctx.dry else None
    integrate(ctx, st)


def integrate(ctx, st):
    rebase = st["strategy"] != "merge"
    while st["targets"]:
        tgt = st["targets"][0]
        behind, ahead = count(f"HEAD..{tgt}"), count(f"{tgt}..HEAD")
        if behind == 0:
            log("pull", f"{tgt}: 已是最新（本地领先 {ahead}）")
            st["targets"].pop(0)
            continue
        if ctx.dry:
            log("pull", f"{tgt}: 将合入 {behind} 个新提交（本地领先 {ahead}，策略 {st['strategy']}）")
            st["targets"].pop(0)
            continue
        p = git("rebase", tgt, check=False) if rebase else git("merge", "--no-edit", tgt, check=False)
        st["targets"].pop(0)
        if p.returncode != 0:
            files = conflicted()
            if not files:
                # 非冲突性失败：回滚并恢复暂存
                git("rebase" if rebase else "merge", "--abort", check=False)
                restore_stash(ctx, st, quiet=True)
                raise ShipError(f"{'rebase' if rebase else 'merge'} {tgt} 失败:\n{(p.stderr + p.stdout).strip()}")
            st.update(op="rebase" if rebase else "merge", current=tgt, conflicts=files)
            ctx.save_state(st)
            raise Conflict(files, f"{'变基到' if rebase else '合并'} {tgt}")
        tail = f"，本地 {ahead} 个提交已变基到其上" if rebase and ahead else ""
        log("pull", f"{tgt}: 已合入 {behind} 个新提交{tail}")
    pop_stash(ctx, st)


def stash_matches(st):
    cur = gout("rev-parse", "-q", "--verify", "stash@{0}")
    return cur and (not st.get("stash_sha") or cur == st["stash_sha"])


def pop_stash(ctx, st):
    if not st.get("stashed"):
        return
    if ctx.dry:
        log("dry-run", "git stash pop")
        return
    if not stash_matches(st):
        st["stashed"] = False
        raise ShipError("stash 栈已变化，未自动恢复。请用 git stash list 找到 ship-autostash 手动恢复")
    p = git("stash", "pop", check=False)
    st["stashed"] = False
    if p.returncode != 0:
        files = conflicted()
        if files:
            st.update(op="stash", conflicts=files)
            ctx.save_state(st)
            raise Conflict(files, "恢复本地未提交改动（stash pop）")
        raise ShipError("stash pop 失败，改动仍在 stash 中（git stash list 查看）:\n" + (p.stderr + p.stdout).strip())
    log("pull", "已恢复暂存的本地改动")


def restore_stash(ctx, st, quiet=False):
    if st.get("stashed") and stash_matches(st):
        p = git("stash", "pop", check=False)
        st["stashed"] = False
        if p.returncode != 0:
            log("warn", "恢复暂存失败，改动仍在 stash 中（git stash list 查看）")
        elif not quiet:
            log("abort", "已恢复暂存的本地改动")


# ---------------------------------------------------------------- 步骤：push
def step_push(ctx):
    br = ctx.branch
    ur, ub = ctx.upstream(br)
    if not ur:
        log("push", f"首次推送，设置上游 {ctx.remote}/{br}")
        p = ctx.act("push", "-u", ctx.remote, br, check=False)
    elif not ref_exists(f"{ur}/{ub}"):
        log("push", f"远端分支 {ur}/{ub} 不存在，新建并推送")
        p = ctx.act("push", "-u", ur, f"HEAD:{ub}", check=False)
    else:
        up = f"{ur}/{ub}"
        ahead, behind = count(f"{up}..HEAD"), count(f"HEAD..{up}")
        if ahead == 0:
            log("push", f"没有需要推送的提交（与 {up} 一致）")
            return
        if behind > 0:
            msg = f"本地落后 {up} {behind} 个提交，需要先 pull（例如: ship.py pull push ...）"
            if not ctx.dry:
                raise ShipError(msg)
            log("dry-run", msg + "；若本次包含 pull 可忽略")
        log("push", f"推送 {ahead} 个提交到 {up}:")
        for l in gout("log", "--oneline", "-n", "10", f"{up}..HEAD").splitlines():
            print("   " + l)
        p = ctx.act("push", ur, f"HEAD:{ub}", check=False)
    if p.returncode != 0:
        text = (p.stderr + p.stdout).strip()
        if any(k in text for k in ("rejected", "non-fast-forward", "fetch first")):
            raise ShipError("远端有新提交，推送被拒绝。先 pull 再 push\n" + text)
        raise ShipError("push 失败:\n" + text)
    if not ctx.dry:
        summary = [l.strip() for l in (p.stderr + p.stdout).splitlines() if "->" in l]
        log("push", "完成 " + (summary[-1] if summary else ""))
    left = changed_files()
    if left:
        log("warn", f"工作区还有 {len(left)} 处未提交改动，未包含在本次推送中")


# ---------------------------------------------------------------- 步骤：流水线
def step_pipeline(ctx, name, opts):
    p = ctx.pipelines[name]
    if "ambiguous" in p:
        raise ShipError(f"'{name}' 匹配到多个 workflow: {', '.join(p['ambiguous'])}。"
                        f"请直接用其中一个名字，或运行 init 在配置里指定")
    kind = p.get("type", "github")
    log(name, p.get("desc") or f"触发流水线（{kind}）")
    handler = {"github": run_github, "webhook": run_webhook, "command": run_command}.get(kind)
    if not handler:
        raise ShipError(f"流水线 {name} 的 type 不支持: {kind}（可选 github / webhook / command）")
    handler(ctx, name, p, opts)


def run_github(ctx, name, p, opts):
    wf = p.get("workflow") or ""
    if not wf:
        raise ShipError(f"流水线 {name} 缺少 workflow")
    ref = ctx.tpl(p.get("ref", "{branch}"))
    inputs = {k: str(ctx.tpl(str(v))) for k, v in (p.get("inputs") or {}).items()}
    for k in list(inputs) + (list(ctx.fields) if p.get("auto") else []):
        if k in ctx.fields:
            inputs[k] = ctx.fields[k]
    rflag = ["-R", p["repo"]] if p.get("repo") else []
    cmd = ["gh", "workflow", "run", wf, "--ref", ref, *rflag]
    for k, v in inputs.items():
        cmd += ["-f", f"{k}={v}"]
    if ctx.dry:
        log("dry-run", " ".join(cmd))
        return
    started = datetime.now(timezone.utc) - timedelta(seconds=15)
    run(cmd)
    log(name, f"已触发 {wf} @ {ref}" + (f"，inputs: {inputs}" if inputs else ""))

    rid = url = None
    for _ in range(10):
        time.sleep(2)
        r = run(["gh", "run", "list", "--workflow", wf, "--event", "workflow_dispatch", "--limit", "5",
                 "--json", "databaseId,url,createdAt", *rflag], check=False)
        if r.returncode == 0:
            for item in json.loads(r.stdout or "[]"):
                created = datetime.fromisoformat(item["createdAt"].replace("Z", "+00:00"))
                if created >= started:
                    rid, url = item["databaseId"], item["url"]
                    break
        if rid:
            break
    if not rid:
        log(name, f"已触发，但暂未查到运行记录，稍后用 gh run list --workflow {wf} 查看")
        return
    log(name, f"运行地址: {url}")
    if opts.wait or p.get("wait"):
        log(name, "等待流水线结束 ...")
        w = run(["gh", "run", "watch", str(rid), "--exit-status", "--interval", "15", *rflag], check=False)
        if w.returncode == 0:
            log(name, "流水线成功")
        else:
            lf = run(["gh", "run", "view", str(rid), "--log-failed", *rflag], check=False)
            tail = "\n".join((lf.stdout or "").splitlines()[-60:])
            raise ShipError(f"流水线 {name} 失败: {url}\n{tail}")


def run_webhook(ctx, name, p, opts):
    url = ctx.tpl(p.get("url") or "")
    if not url:
        raise ShipError(f"流水线 {name} 缺少 url")
    method = (p.get("method") or "POST").upper()
    headers = {k: str(v) for k, v in ctx.tpl(p.get("headers") or {}).items()}
    body, data = p.get("body"), None
    if body is not None:
        if isinstance(body, (dict, list)):
            data = json.dumps(ctx.tpl(body), ensure_ascii=False).encode("utf-8")
            headers.setdefault("Content-Type", "application/json")
        else:
            data = str(ctx.tpl(body)).encode("utf-8")
    u = urllib.parse.urlsplit(url)
    safe_url = f"{u.scheme}://{u.netloc}{u.path}"  # 不打印 query，避免泄露 token
    if ctx.dry:
        log("dry-run", f"{method} {safe_url}")
        return
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=int(p.get("timeout", 30))) as r:
            code, text = r.status, r.read(2000).decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        raise ShipError(f"{name}: HTTP {e.code} {safe_url}\n{e.read(800).decode('utf-8', errors='replace')}")
    except urllib.error.URLError as e:
        raise ShipError(f"{name}: 请求失败 {safe_url}: {e.reason}")
    log(name, f"HTTP {code} {safe_url}" + (f"\n{text.strip()[:500]}" if text.strip() else ""))


def run_command(ctx, name, p, opts):
    raw = p.get("run")
    if not raw:
        raise ShipError(f"流水线 {name} 缺少 run")
    shown = raw if isinstance(raw, str) else " ".join(raw)
    if ctx.dry:
        log("dry-run", shown)
        return
    cmd = ctx.tpl(raw)
    r = run(cmd, check=False, shell=isinstance(cmd, str))
    out = "\n".join(((r.stdout or "") + (r.stderr or "")).strip().splitlines()[-40:])
    if out:
        print(out)
    if r.returncode != 0:
        raise ShipError(f"{name}: 命令退出码 {r.returncode}: {shown}")
    log(name, "命令执行完成")


# ---------------------------------------------------------------- 编排
def plan(ctx, words):
    pipes = ctx.pipelines
    want, pl = set(), []
    for w in words:
        key = w if w in pipes else w.lower()
        if key in STEP_ALIASES:
            want.add(STEP_ALIASES[key])
        elif key in pipes:
            if "ambiguous" in pipes[key]:
                raise ShipError(f"'{w}' 匹配到多个 workflow: {', '.join(pipes[key]['ambiguous'])}。"
                                f"请直接用其中一个名字，或运行 init 在配置里指定")
            if key not in pl:
                pl.append(key)
        else:
            avail = "pull, push" + (", " + ", ".join(pipes) if pipes else "")
            hint = "" if pipes else f'（本仓库未配置流水线，运行 python "{SCRIPT}" init 生成配置）'
            raise ShipError(f"未知步骤 '{w}'，可用: {avail}{hint}")
    if not words:
        want = {"pull", "push"}
    if pl:
        want.add("push")
    return [s for s in ("pull", "push") if s in want] + pl


def execute(ctx, opts, steps):
    for i, s in enumerate(steps):
        if s == "pull":
            step_pull(ctx, opts, steps[i + 1:])
        elif s == "push":
            step_push(ctx)
        else:
            step_pipeline(ctx, s, opts)


def preflight(ctx):
    if not ctx.branch:
        raise ShipError("当前处于 detached HEAD，请先切到分支")
    if ctx.state_path.exists():
        raise ShipError(f'上次 ship 操作未完成（有冲突待解决）。解决后运行 continue，或运行 abort 放弃')
    op = ctx.op_in_progress()
    if op:
        raise ShipError(f"仓库正处于未完成的 {op} 中，请先处理（git {op} --continue / --abort）")
    if git("remote", "get-url", ctx.remote, check=False).returncode != 0:
        raise ShipError(f"远端 {ctx.remote} 不存在（可在配置里修改 remote）")


def cmd_run(ctx, opts, words):
    steps = plan(ctx, words)
    preflight(ctx)
    log("plan", " → ".join(steps) + ("（dry-run）" if ctx.dry else ""))
    if opts.message:
        step_commit(ctx, opts.message)
    elif "push" in steps and changed_files() and not opts.keep_dirty:
        raise Dirty()
    execute(ctx, opts, steps)
    return 0


def cmd_continue(ctx, opts):
    st = ctx.load_state()
    if not st:
        raise ShipError("没有待继续的 ship 操作")
    opts.wait = opts.wait or st.get("wait")
    ctx.fields = {**st.get("fields", {}), **ctx.fields}
    op, files = st.get("op"), st.get("conflicts", [])
    pending = sorted(set(files) | set(conflicted()))
    left = [f for f in pending if has_markers(ctx.root / f)]
    if left:
        raise Conflict(left, "仍有文件包含冲突标记")
    for f in pending:
        git("add", "-A", "--", f)
    still = conflicted()
    if still:
        raise Conflict(still, "仍有未标记为已解决的文件")

    if op == "rebase":
        env = {**os.environ, "GIT_EDITOR": "true"}
        sub = "--continue"
        for _ in range(500):
            p = git("rebase", sub, check=False, env=env)
            if p.returncode == 0 and ctx.op_in_progress() != "rebase":
                break
            files = conflicted()
            if files:
                st["conflicts"] = files
                ctx.save_state(st)
                raise Conflict(files, f"继续变基到 {st.get('current')}")
            text = (p.stdout + p.stderr).lower()
            if ctx.op_in_progress() == "rebase" and any(k in text for k in ("nothing to commit", "no changes", "empty")):
                sub = "--skip"   # 冲突解决后该提交变为空提交，跳过
                continue
            if p.returncode == 0:
                sub = "--continue"
                continue
            raise ShipError("rebase --continue 失败:\n" + (p.stderr + p.stdout).strip())
        log("continue", f"变基到 {st.get('current')} 完成")
    elif op == "merge":
        if ctx.op_in_progress() == "merge":
            git("commit", "--no-edit")
        log("continue", f"合并 {st.get('current')} 完成")
    elif op == "stash":
        git("reset", "-q")
        if stash_matches(st):
            git("stash", "drop", "-q")
        st["stashed"] = False
        log("continue", "本地未提交改动已恢复")
    for k in ("op", "conflicts", "current"):
        st.pop(k, None)
    ctx.save_state(st)
    integrate(ctx, st)          # 剩余目标 + 恢复 stash
    ctx.clear_state()
    rest = st.get("rest", [])
    if "push" in rest and changed_files() and not st.get("keep_dirty"):
        raise Dirty()
    if rest:
        log("plan", "继续: " + " → ".join(rest))
    execute(ctx, opts, rest)
    return 0


def cmd_abort(ctx, opts):
    st = ctx.load_state()
    op = (st or {}).get("op") or ctx.op_in_progress()
    if op in ("rebase", "merge") and ctx.op_in_progress() == op:
        git(op, "--abort", check=False)
    if st:
        orig = st.get("orig_head")
        if orig and gout("rev-parse", "HEAD") != orig:
            git("reset", "--hard", "-q", orig)
        elif op == "stash":
            git("reset", "--hard", "-q", "HEAD")
        if st.get("stashed") or op == "stash":
            st["stashed"] = True
            restore_stash(ctx, st)
        ctx.clear_state()
    log("abort", f"已恢复到执行前状态（HEAD {gout('log', '-1', '--format=%h %s')}）")
    return 0


def cmd_status(ctx, opts):
    git("fetch", ctx.remote, "--prune", check=False)
    br = ctx.branch or "(detached)"
    ur, ub = ctx.upstream()
    log("branch", br + (f" ← {ur}/{ub}" if ur else "（无上游）"))
    if ur:
        up = f"{ur}/{ub}"
        log("sync", f"领先 {count(f'{up}..HEAD')} / 落后 {count(f'HEAD..{up}')}")
    files = changed_files()
    log("changes", f"{len(files)} 处未提交改动" if files else "工作区干净")
    for f in files[:20]:
        print("   " + f)
    op = ctx.op_in_progress()
    if op:
        log("warn", f"正处于未完成的 {op}")
    if ctx.state_path.exists():
        log("warn", "有未完成的 ship 操作（continue / abort）")
    log("config", str(ctx.cfg_path) if ctx.cfg_path else "无（使用默认：remote=origin, pull=rebase）")
    log("pull", f"策略 {ctx.cfg.get('pull', 'rebase')}，remote {ctx.remote}")
    if ctx.pipelines:
        for n, p in ctx.pipelines.items():
            if "ambiguous" in p:
                print(f"   {n:<12} (多个匹配: {', '.join(p['ambiguous'])}，需指定)")
                continue
            kind = p.get("type", "github")
            target = p.get("workflow") or p.get("url", "").split("?")[0] or (p.get("run") if isinstance(p.get("run"), str) else "")
            print(f"   {n:<12} {kind:<8} {target}  {p.get('desc', '')}")
    else:
        log("pipelines", "未配置")
    return 0


def cmd_init(ctx, opts):
    target = ctx.root / ".ship.json" if opts.shared else ctx.common_dir / "ship.json"
    if ctx.cfg_path:
        raise ShipError(f"已存在配置: {ctx.cfg_path}")
    wfs = sorted(p.name for p in (ctx.root / ".github" / "workflows").glob("*.y*ml"))
    tpl = {
        "remote": "origin",
        "pull": "rebase",
        "pipelines": {
            "backend": {"type": "github", "desc": "后端流水线",
                        "workflow": wfs[0] if wfs else "backend.yml", "ref": "{branch}", "inputs": {}},
            "client": {"type": "github", "desc": "客户端流水线",
                       "workflow": wfs[1] if len(wfs) > 1 else "client.yml", "ref": "{branch}", "inputs": {}},
        },
        "_examples": {
            "jenkins": {"type": "webhook", "url": "https://jenkins.example.com/job/app/buildWithParameters?token=$JENKINS_TOKEN&BRANCH={branch}",
                        "method": "POST"},
            "gitlab": {"type": "webhook", "url": "https://gitlab.example.com/api/v4/projects/123/trigger/pipeline",
                       "body": {"token": "$GITLAB_TRIGGER_TOKEN", "ref": "{branch}"}},
            "custom": {"type": "command", "run": "bash scripts/deploy.sh {branch} {short_sha}"},
        },
    }
    target.write_text(json.dumps(tpl, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    log("init", f"已生成 {target}")
    log("init", "检测到的 workflows: " + (", ".join(wfs) if wfs else "无"))
    log("init", "请按实际情况修改 pipelines（_examples 仅作参考，不会被执行）")
    return 0


def print_conflict(c):
    log("conflict", f"{c.where} 时出现冲突:")
    for f in c.files:
        print("   - " + f)
    if (Path(gout("rev-parse", "--absolute-git-dir") or ".") / "rebase-merge").exists():
        cur = gout("log", "-1", "--format=%h %s", "REBASE_HEAD")
        if cur:
            log("conflict", f"正在重放的本地提交: {cur}（rebase 中 ours=远端, theirs=本地提交）")
    log("next", f'解决冲突标记后运行: python "{SCRIPT}" continue    放弃: python "{SCRIPT}" abort')


def main(argv=None):
    ap = argparse.ArgumentParser(prog="ship.py", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("steps", nargs="*")
    ap.add_argument("-m", dest="message", action="append")
    ap.add_argument("--keep-dirty", action="store_true")
    ap.add_argument("--from", dest="from_branch")
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--merge", dest="strategy", action="store_const", const="merge")
    g.add_argument("--rebase", dest="strategy", action="store_const", const="rebase")
    ap.add_argument("-f", "--field", action="append", default=[])
    ap.add_argument("--wait", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--shared", action="store_true")
    opts = ap.parse_intermixed_args(argv)

    try:
        ctx = Ctx(opts.dry_run)
        for kv in opts.field:
            if "=" not in kv:
                raise ShipError(f"-f 参数格式应为 KEY=VALUE: {kv}")
            k, v = kv.split("=", 1)
            ctx.fields[k] = v
        words = opts.steps
        if words and words[0].lower() in RESERVED:
            if len(words) > 1:
                raise ShipError(f"{words[0]} 不能与其他步骤组合")
            code = {"continue": cmd_continue, "abort": cmd_abort,
                    "status": cmd_status, "init": cmd_init}[words[0].lower()](ctx, opts)
        else:
            code = cmd_run(ctx, opts, words)
        print("RESULT: ok")
        return code
    except Conflict as c:
        print_conflict(c)
        print("RESULT: conflict")
        return 2
    except Dirty:
        report_dirty(ctx)
        print("RESULT: dirty")
        return 3
    except ShipError as e:
        log("error", str(e))
        print("RESULT: error")
        return 1


if __name__ == "__main__":
    sys.exit(main())
`;
