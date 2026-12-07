// 官方 skill-creator 上游层管理：
// - 出厂层：server/src/evolve/upstream/skill-creator（打包后在 <bundle>/skill-assets/upstream/skill-creator）+ 同级 meta.json
// - 数据目录生效层：<dataHome>/evolve/upstream/skill-creator + 同级 meta.json；不存在或契约无效时回退到出厂层
// - 更新检查：查 GitHub commits API → git trees API 下载到临时目录 → 契约校验 → 通过则原子替换数据目录层；
//   不通过保留旧版、记录 latest/error 并通过 onInvalid 回调上报 sys.upstream_invalid；网络失败只记 error 不上报。
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SkillUpstreamInfo } from '@cosyee/shared';
import { getSourceRepo } from '../skillAssets.js';
import { writeJsonAtomicSync } from '../state.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DAY_MS = 86_400_000;
const FETCH_TIMEOUT_MS = 15_000;

export const UPSTREAM_REPO = 'anthropics/skills';
export const UPSTREAM_SUBPATH = 'skills/skill-creator';

export const UPSTREAM_REQUIRED_FILES: readonly string[] = [
  'SKILL.md',
  'agents/grader.md',
  'agents/comparator.md',
  'agents/analyzer.md',
  'references/schemas.md',
  'eval-viewer/generate_review.py',
  'scripts/run_eval.py',
  'scripts/improve_description.py',
  'scripts/aggregate_benchmark.py',
  'scripts/quick_validate.py',
];

/** 适配层（server/src/evolve/assets/SKILL.md）引用的官方章节标题（来自 b0cbd3d 的 SKILL.md） */
export const UPSTREAM_REQUIRED_HEADINGS: readonly string[] = [
  '### Skill Writing Guide',
  '### Test Cases',
  '## Running and evaluating test cases',
  '## Advanced: Blind comparison',
  '## Improving the skill',
  '## Description Optimization',
];

export interface UpstreamMeta {
  commit: string;
  fetchedAt: number;
  hash: string;
}

interface UpstreamCheckState {
  checkedAt?: number;
  updatedAt?: number;
  latest?: string;
  error?: string;
}

export interface UpstreamFetchResult {
  commit: string;
  files: { rel: string; content: Buffer }[];
}

export interface UpstreamFetcher {
  latestCommit(): Promise<string>;
  downloadTree(commit: string): Promise<{ rel: string; content: Buffer }[]>;
}

export interface UpstreamManagerOptions {
  dataHome: string;
  bundledDir?: string | null;
  now?: () => number;
  fetcher?: UpstreamFetcher;
  onInvalid?: (info: { commit: string; reason: string }) => void;
  /** 允许禁网测试覆盖（缺省读 process.env.COSYEE_NO_UPSTREAM_FETCH === '1'） */
  disableNetwork?: boolean;
}

/** 定位出厂 upstream 根目录（含 skill-creator/ 与 meta.json）：源码仓库 → 源码布局 → 打包布局 skill-assets/upstream */
export function factoryUpstreamRoot(): string | null {
  const repo = getSourceRepo();
  const candidates = [
    ...(repo ? [path.join(repo, 'server', 'src', 'evolve', 'upstream')] : []),
    path.join(HERE, 'upstream'),
    path.join(HERE, 'skill-assets', 'upstream'),
    path.resolve(HERE, '..', 'src', 'evolve', 'upstream'),
  ];
  for (const c of candidates) {
    try {
      if (fs.statSync(path.join(c, 'skill-creator')).isDirectory()) return c;
    } catch {
      /* 下一个 */
    }
  }
  return null;
}

function readJsonFile<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

function shortCommit(sha: string): string {
  return sha.length > 7 ? sha.slice(0, 7) : sha;
}

function parseFrontmatterName(text: string): string | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return null;
  for (const line of m[1]!.split(/\r?\n/)) {
    const nm = /^name\s*:\s*(.+?)\s*$/.exec(line);
    if (nm) {
      const v = nm[1]!.trim();
      const q = /^(["'])([\s\S]*)\1$/.exec(v);
      return (q ? q[2]! : v).trim();
    }
  }
  return null;
}

function extractHeadings(text: string): Set<string> {
  const out = new Set<string>();
  let fence: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const f = /^\s*(```+|~~~+)/.exec(raw);
    if (f) {
      if (fence === null) fence = f[1]![0]!;
      else if (f[1]![0] === fence) fence = null;
      continue;
    }
    if (fence === null && /^#{1,6}\s+/.test(raw)) {
      out.add(raw.trim());
    }
  }
  return out;
}

/** 契约校验：必需文件齐全、SKILL.md frontmatter name 为 skill-creator、适配层引用的章节标题都在 */
export function validateUpstreamDir(dir: string): { ok: true } | { ok: false; reason: string } {
  for (const rel of UPSTREAM_REQUIRED_FILES) {
    const full = path.join(dir, ...rel.split('/'));
    try {
      if (!fs.statSync(full).isFile()) return { ok: false, reason: `缺少必需文件: ${rel}` };
    } catch {
      return { ok: false, reason: `缺少必需文件: ${rel}` };
    }
  }
  let skillMd: string;
  try {
    skillMd = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
  } catch (e) {
    return { ok: false, reason: `读取 SKILL.md 失败: ${e instanceof Error ? e.message : String(e)}` };
  }
  const name = parseFrontmatterName(skillMd);
  if (name !== 'skill-creator') {
    return { ok: false, reason: `SKILL.md frontmatter name 应为 skill-creator，实际为 ${name ?? '（空）'}` };
  }
  const headings = extractHeadings(skillMd);
  for (const h of UPSTREAM_REQUIRED_HEADINGS) {
    if (!headings.has(h)) return { ok: false, reason: `SKILL.md 缺少适配层引用的章节标题: ${h}` };
  }
  return { ok: true };
}

function computeFilesHash(files: { rel: string; content: Buffer }[]): string {
  const h = createHash('sha256');
  for (const f of [...files].sort((a, b) => a.rel.localeCompare(b.rel))) {
    h.update(f.rel + '\0');
    h.update(f.content);
    h.update('\0');
  }
  return h.digest('hex');
}

function isSafeRel(rel: string): boolean {
  if (!rel || /[\\:]/.test(rel)) return false;
  return rel.split('/').every((p) => p.length > 0 && p !== '.' && p !== '..');
}

async function fetchWithTimeout(url: string): Promise<Response> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, {
      signal: ac.signal,
      headers: { 'User-Agent': 'cosyee-evolve-upstream' },
    });
  } finally {
    clearTimeout(timer);
  }
}

export function createGithubUpstreamFetcher(): UpstreamFetcher {
  return {
    async latestCommit(): Promise<string> {
      const url = `https://api.github.com/repos/${UPSTREAM_REPO}/commits?path=${encodeURIComponent(UPSTREAM_SUBPATH)}&per_page=1`;
      const res = await fetchWithTimeout(url);
      if (!res.ok) throw new Error(`GitHub commits API HTTP ${res.status}`);
      const list = (await res.json()) as { sha?: unknown }[];
      const sha = Array.isArray(list) && typeof list[0]?.sha === 'string' ? list[0].sha.trim() : '';
      if (!sha) throw new Error('GitHub commits API 未返回提交哈希');
      return sha;
    },
    async downloadTree(commit: string): Promise<{ rel: string; content: Buffer }[]> {
      const treeUrl = `https://api.github.com/repos/${UPSTREAM_REPO}/git/trees/${encodeURIComponent(commit)}?recursive=1`;
      const treeRes = await fetchWithTimeout(treeUrl);
      if (!treeRes.ok) throw new Error(`GitHub git trees API HTTP ${treeRes.status}`);
      const tree = (await treeRes.json()) as { tree?: { type?: string; path?: string }[] };
      const prefix = `${UPSTREAM_SUBPATH}/`;
      const blobs = (tree.tree ?? [])
        .filter((e) => e.type === 'blob' && typeof e.path === 'string' && e.path.startsWith(prefix))
        .map((e) => e.path!)
        .sort();
      if (!blobs.length) throw new Error('上游仓库目录为空');
      const out: { rel: string; content: Buffer }[] = [];
      for (const fullPath of blobs) {
        const rel = fullPath.slice(prefix.length);
        if (!isSafeRel(rel)) continue;
        const rawUrl = `https://raw.githubusercontent.com/${UPSTREAM_REPO}/${encodeURIComponent(commit)}/${fullPath}`;
        const r = await fetchWithTimeout(rawUrl);
        if (!r.ok) throw new Error(`下载 ${rel} 失败: HTTP ${r.status}`);
        out.push({ rel, content: Buffer.from(await r.arrayBuffer()) });
      }
      return out;
    },
  };
}

function replaceDirAtomic(tmpDir: string, targetDir: string): void {
  const bakDir = `${targetDir}.bak.${process.pid}.${randomBytes(3).toString('hex')}`;
  const existed = fs.existsSync(targetDir);
  if (existed) fs.renameSync(targetDir, bakDir);
  try {
    fs.renameSync(tmpDir, targetDir);
  } catch (e) {
    if (existed && fs.existsSync(bakDir) && !fs.existsSync(targetDir)) {
      try {
        fs.renameSync(bakDir, targetDir);
      } catch { /* ignore */ }
    }
    throw e;
  }
  if (existed) {
    try {
      fs.rmSync(bakDir, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
}

export class SkillUpstreamManager {
  private readonly now: () => number;
  private readonly fetcher: UpstreamFetcher;
  private inflight: Promise<SkillUpstreamInfo> | null = null;

  constructor(private readonly opts: UpstreamManagerOptions) {
    this.now = opts.now ?? Date.now;
    this.fetcher = opts.fetcher ?? createGithubUpstreamFetcher();
  }

  private get userRoot(): string {
    return path.join(this.opts.dataHome, 'evolve', 'upstream');
  }

  private get userSkillDir(): string {
    return path.join(this.userRoot, 'skill-creator');
  }

  private get userMetaFile(): string {
    return path.join(this.userRoot, 'meta.json');
  }

  private get stateFile(): string {
    return path.join(this.userRoot, 'check-state.json');
  }

  private get bundledRoot(): string | null {
    return this.opts.bundledDir !== undefined ? this.opts.bundledDir : factoryUpstreamRoot();
  }

  private readCheckState(): UpstreamCheckState {
    return readJsonFile<UpstreamCheckState>(this.stateFile) ?? {};
  }

  private writeCheckState(st: UpstreamCheckState): void {
    try {
      writeJsonAtomicSync(this.stateFile, st, 'upstream-state');
    } catch { /* ignore */ }
  }

  /** 当前生效的上游 skill-creator 目录与元信息（数据目录层优先且须通过契约校验，否则回退到出厂层） */
  resolveActive(): { dir: string; commit: string; source: 'upstream' | 'bundled'; fetchedAt?: number } {
    const userMeta = readJsonFile<UpstreamMeta>(this.userMetaFile);
    if (userMeta?.commit && fs.existsSync(this.userSkillDir) && validateUpstreamDir(this.userSkillDir).ok) {
      return { dir: this.userSkillDir, commit: userMeta.commit, source: 'upstream', fetchedAt: userMeta.fetchedAt };
    }
    const bRoot = this.bundledRoot;
    const bDir = bRoot ? path.join(bRoot, 'skill-creator') : '';
    const bMeta = bRoot ? readJsonFile<UpstreamMeta>(path.join(bRoot, 'meta.json')) : null;
    return {
      dir: bDir,
      commit: bMeta?.commit ?? 'unknown',
      source: 'bundled',
      ...(bMeta?.fetchedAt ? { fetchedAt: bMeta.fetchedAt } : {}),
    };
  }

  info(): SkillUpstreamInfo {
    const active = this.resolveActive();
    const st = this.readCheckState();
    return {
      commit: shortCommit(active.commit),
      source: active.source,
      ...(active.dir ? { dir: active.dir } : {}),
      ...(st.checkedAt ? { checkedAt: st.checkedAt } : {}),
      ...(st.updatedAt ? { updatedAt: st.updatedAt } : active.source === 'upstream' && active.fetchedAt ? { updatedAt: active.fetchedAt } : {}),
      ...(st.latest && shortCommit(st.latest) !== shortCommit(active.commit) ? { latest: shortCommit(st.latest) } : {}),
      ...(st.error ? { error: st.error } : {}),
    };
  }

  private networkDisabled(): boolean {
    if (this.opts.disableNetwork !== undefined) return this.opts.disableNetwork;
    return process.env.COSYEE_NO_UPSTREAM_FETCH === '1';
  }

  /** 超过 24 小时未检查时在后台触发检查（不阻塞返回） */
  maybeCheckInBackground(): void {
    if (this.networkDisabled() || this.inflight) return;
    const st = this.readCheckState();
    if (st.checkedAt && this.now() - st.checkedAt < DAY_MS) return;
    void this.checkNow().catch(() => {});
  }

  /** 立即检查并按契约校验结果更新数据目录层；并发调用合并为一次 */
  checkNow(): Promise<SkillUpstreamInfo> {
    if (this.inflight) return this.inflight;
    const run = this.doCheck().finally(() => {
      if (this.inflight === run) this.inflight = null;
    });
    this.inflight = run;
    return run;
  }

  private async doCheck(): Promise<SkillUpstreamInfo> {
    if (this.networkDisabled()) return this.info();
    const now = this.now();
    const prev = this.readCheckState();
    const active = this.resolveActive();

    let latestSha: string;
    try {
      latestSha = await this.fetcher.latestCommit();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.writeCheckState({ ...prev, checkedAt: now, error: `检查更新失败: ${msg}` });
      return this.info();
    }

    if (latestSha === active.commit || shortCommit(latestSha) === shortCommit(active.commit)) {
      this.writeCheckState({
        checkedAt: now,
        ...(prev.updatedAt ? { updatedAt: prev.updatedAt } : {}),
      });
      return this.info();
    }

    let files: { rel: string; content: Buffer }[];
    try {
      files = await this.fetcher.downloadTree(latestSha);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.writeCheckState({ ...prev, checkedAt: now, error: `下载上游更新失败: ${msg}` });
      return this.info();
    }

    fs.mkdirSync(this.userRoot, { recursive: true });
    const tmpDir = path.join(this.userRoot, `skill-creator.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
    try {
      fs.mkdirSync(tmpDir, { recursive: true });
      for (const f of files) {
        const dest = path.join(tmpDir, ...f.rel.split('/'));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, f.content);
      }
      const check = validateUpstreamDir(tmpDir);
      if (!check.ok) {
        this.writeCheckState({
          checkedAt: now,
          ...(prev.updatedAt ? { updatedAt: prev.updatedAt } : {}),
          latest: latestSha,
          error: `上游版本 ${shortCommit(latestSha)} 契约校验未通过: ${check.reason}`,
        });
        this.opts.onInvalid?.({ commit: latestSha, reason: check.reason });
        return this.info();
      }
      replaceDirAtomic(tmpDir, this.userSkillDir);
      const meta: UpstreamMeta = { commit: latestSha, fetchedAt: now, hash: computeFilesHash(files) };
      writeJsonAtomicSync(this.userMetaFile, meta, 'upstream-meta');
      this.writeCheckState({ checkedAt: now, updatedAt: now });
      return this.info();
    } finally {
      if (fs.existsSync(tmpDir)) {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch { /* ignore */ }
      }
    }
  }
}
