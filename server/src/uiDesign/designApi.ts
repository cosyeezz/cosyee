// 设计规范（design/）服务端操作：读写 ui-spec.json / designs/*.json / active.json，
// 并通过内置 scripts/ui.mjs 执行 spec validate / gen / lint / init。
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DesignApplyResult,
  DesignCheckResult,
  DesignData,
  DesignGenFile,
  DesignLintResult,
  DesignOverview,
  DesignPutResult,
  DesignSpec,
  DesignValidateResult,
} from '@cosyee/shared';
import { isInside } from '../files.js';
import { isSafeId } from '../engine/shared/pathIds.js';
import { factoryDir } from '../skillAssets.js';
import { HttpError } from '../workspaces.js';

const SCRIPT_TIMEOUT_MS = 60_000;
const SCRIPT_MAX_BUFFER = 20 * 1024 * 1024;

/** spec gen 失败（设计不完整等）时抛出，http 层据此返回 400 并附带 errors 列表 */
export class DesignApplyError extends HttpError {
  constructor(
    message: string,
    public errors: string[],
  ) {
    super(400, message);
  }
}

function designDirOf(root: string): string {
  return path.resolve(root, 'design');
}

function readJsonIf<T = unknown>(file: string): T | null {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

function readActiveId(designDir: string): string | null {
  const data = readJsonIf<{ id?: unknown }>(path.join(designDir, 'active.json'));
  return typeof data?.id === 'string' && data.id ? data.id : null;
}

function assertDesignPath(designDir: string, ...segments: string[]): string {
  const target = path.resolve(designDir, ...segments);
  if (!isInside(target, designDir)) throw new HttpError(403, '目标路径超出 design 目录');
  return target;
}

function assertDesignFile(designDir: string, id: string): string {
  if (!isSafeId(id)) throw new HttpError(400, '设计 id 不合法');
  return assertDesignPath(designDir, 'designs', `${id}.json`);
}

function uiScriptPath(): string {
  const base = factoryDir('uiDesign');
  if (!base) throw new HttpError(500, '找不到内置 uiDesign 脚本目录');
  return path.join(base, 'scripts', 'ui.mjs');
}

export interface SpecRun<T> {
  code: number;
  data: T;
  stderr: string;
}

export function runSpec<T>(root: string, sub: string, args: string[] = []): Promise<SpecRun<T>> {
  const script = uiScriptPath();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
  };
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [script, 'spec', sub, ...args, '--root', root],
      { timeout: SCRIPT_TIMEOUT_MS, maxBuffer: SCRIPT_MAX_BUFFER, env, windowsHide: true },
      (err, stdout, stderr) => {
        const text = (stdout ?? '').trim();
        const errText = (stderr ?? '').trim();
        const code = err ? (typeof (err as NodeJS.ErrnoException).code === 'number' ? Number((err as NodeJS.ErrnoException).code) : 1) : 0;
        if (text) {
          try {
            const data = JSON.parse(text) as T;
            resolve({ code, data, stderr: errText });
            return;
          } catch {
            // stdout 不是合法 JSON，落到下面的错误处理
          }
        }
        const msg = errText || err?.message || `spec ${sub} 执行失败`;
        reject(new HttpError(500, msg));
      },
    );
  });
}

function sumBaseline(designDir: string): number {
  const base = readJsonIf<Record<string, Record<string, unknown>>>(path.join(designDir, 'baseline.json'));
  if (!base || typeof base !== 'object') return 0;
  let total = 0;
  for (const files of Object.values(base)) {
    if (!files || typeof files !== 'object') continue;
    for (const n of Object.values(files)) {
      if (typeof n === 'number' && Number.isFinite(n)) total += n;
    }
  }
  return total;
}

/** 读取项目根目录 design/ 的总览；design/ 或 ui-spec.json 不存在时返回 exists=false */
export function designOverview(root: string): DesignOverview {
  const designDir = designDirOf(root);
  const specPath = path.join(designDir, 'ui-spec.json');
  if (!fs.existsSync(specPath)) {
    return { root, exists: false, activeId: null, spec: null, designs: [] };
  }
  const spec = readJsonIf<DesignSpec>(specPath);
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new HttpError(500, 'design/ui-spec.json 解析失败');
  }
  const activeId = readActiveId(designDir);
  const designsDir = path.join(designDir, 'designs');
  const designs: DesignData[] = [];
  if (fs.existsSync(designsDir)) {
    for (const f of fs.readdirSync(designsDir).filter((x) => x.endsWith('.json')).sort()) {
      const fileId = f.slice(0, -'.json'.length);
      const parsed = readJsonIf<Record<string, unknown>>(path.join(designsDir, f));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const id = typeof parsed.id === 'string' && parsed.id ? parsed.id : fileId;
        designs.push({ ...parsed, id });
      }
    }
  }
  const out: DesignOverview = { root, exists: true, activeId, spec, designs };
  if (typeof spec.tokensOut === 'string' && spec.tokensOut) out.tokensOut = spec.tokensOut;
  return out;
}

/** 新建或覆盖 design/designs/<id>.json，并运行 spec validate 返回该设计的校验项 */
export async function designPut(root: string, id: string, design: unknown): Promise<DesignPutResult> {
  const designDir = designDirOf(root);
  const target = assertDesignFile(designDir, id);
  if (!design || typeof design !== 'object' || Array.isArray(design)) {
    throw new HttpError(400, '缺少有效的 design 对象');
  }
  const obj = design as Record<string, unknown>;
  if (obj.id !== id) throw new HttpError(400, 'design.id 与路径 id 不一致');
  if (!fs.existsSync(path.join(designDir, 'ui-spec.json'))) {
    throw new HttpError(404, '项目尚未初始化 design/ui-spec.json');
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  const { data } = await runSpec<DesignValidateResult>(root, 'validate', ['--design', id]);
  const validation = data.designs.find((d) => d.id === id) ?? data.designs[0];
  if (!validation) throw new HttpError(500, '未获取到设计校验结果');
  return { design: obj as DesignData, validation };
}

/** 删除 design/designs/<id>.json；若为当前启用的设计则 409 */
export function designDelete(root: string, id: string): { ok: true } {
  const designDir = designDirOf(root);
  const target = assertDesignFile(designDir, id);
  if (readActiveId(designDir) === id) throw new HttpError(409, '不能删除当前启用的设计');
  if (!fs.existsSync(target)) throw new HttpError(404, `设计 ${id} 不存在`);
  fs.unlinkSync(target);
  return { ok: true };
}

interface SpecGenRaw {
  ok: boolean;
  design?: string;
  files?: DesignGenFile[];
  warnings?: string[];
  errors?: string[];
}

/** 切换 active.json 到指定设计并跑 spec gen；gen 失败时恢复旧 active.json 并抛 400（带 errors） */
export async function designApply(root: string, id: string): Promise<DesignApplyResult> {
  const designDir = designDirOf(root);
  const target = assertDesignFile(designDir, id);
  if (!fs.existsSync(path.join(designDir, 'ui-spec.json'))) {
    throw new HttpError(404, '项目尚未初始化 design/ui-spec.json');
  }
  if (!fs.existsSync(target)) throw new HttpError(404, `设计 ${id} 不存在`);

  const activePath = assertDesignPath(designDir, 'active.json');
  const prevId = readActiveId(designDir);
  const prevRaw = fs.existsSync(activePath) ? fs.readFileSync(activePath, 'utf8') : null;
  const restore = () => {
    if (prevRaw !== null) fs.writeFileSync(activePath, prevRaw, 'utf8');
    else fs.rmSync(activePath, { force: true });
  };

  fs.writeFileSync(activePath, JSON.stringify({ id }, null, 2) + '\n', 'utf8');
  let res: SpecRun<SpecGenRaw>;
  try {
    res = await runSpec<SpecGenRaw>(root, 'gen');
  } catch (e) {
    restore();
    const msg = e instanceof Error ? e.message : String(e);
    throw new DesignApplyError(msg, [msg]);
  }
  if (!res.data.ok) {
    restore();
    const errors = Array.isArray(res.data.errors) && res.data.errors.length ? res.data.errors : ['设计不完整，spec gen 失败'];
    throw new DesignApplyError(errors[0]!, errors);
  }
  const out: DesignApplyResult = { activeId: id, prevId, files: res.data.files ?? [] };
  if (res.data.warnings?.length) out.warnings = res.data.warnings;
  return out;
}

/** 跑 spec validate 和 spec lint --baseline --max 200，并从 baseline.json 补上 baselineTotal */
export async function designCheck(root: string): Promise<DesignCheckResult> {
  const designDir = designDirOf(root);
  if (!fs.existsSync(path.join(designDir, 'ui-spec.json'))) {
    throw new HttpError(404, '项目尚未初始化 design/ui-spec.json');
  }
  const [vRes, lRes] = await Promise.all([
    runSpec<DesignValidateResult>(root, 'validate'),
    runSpec<Omit<DesignLintResult, 'baselineTotal'> & { baselineTotal?: number }>(root, 'lint', ['--baseline', '--max', '200']),
  ]);
  const baselineTotal = typeof lRes.data.baselineTotal === 'number' ? lRes.data.baselineTotal : sumBaseline(designDir);
  return {
    validate: vRes.data,
    lint: { ...lRes.data, baselineTotal },
  };
}

/** design/ 不存在时跑 spec init；已存在 409；返回新的 DesignOverview */
export async function designInit(root: string, preset?: 'cosyee' | 'starter'): Promise<DesignOverview> {
  if (preset !== undefined && preset !== 'cosyee' && preset !== 'starter') {
    throw new HttpError(400, '未知预设，可选值：cosyee、starter');
  }
  const designDir = designDirOf(root);
  if (fs.existsSync(path.join(designDir, 'ui-spec.json'))) {
    throw new HttpError(409, '项目已存在 design/ui-spec.json');
  }
  const res = await runSpec<Record<string, unknown>>(root, 'init', preset === undefined ? [] : ['--preset', preset]);
  if (res.code !== 0) throw new HttpError(500, res.stderr || 'spec init 执行失败');
  return designOverview(root);
}
