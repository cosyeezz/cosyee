// 设计系统「画板」（design/boards/*.json）服务端操作与 spec codegen 调用。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  DesignBoardData,
  DesignBoardFile,
  DesignBoardIssue,
  DesignBoardList,
  DesignBoardPutResult,
  DesignBoardSummary,
  DesignCodegenResult,
} from '@cosyee/shared';
import { isInside } from '../files.js';
import { isSafeId } from '../engine/shared/pathIds.js';
import { HttpError } from '../workspaces.js';
import { runSpec } from './designApi.js';

function designDirOf(root: string): string {
  return path.resolve(root, 'design');
}

function assertBoardFile(designDir: string, id: string): string {
  if (!isSafeId(id)) throw new HttpError(400, '画板 id 不合法');
  const target = path.resolve(designDir, 'boards', `${id}.json`);
  if (!isInside(target, designDir)) throw new HttpError(403, '目标路径超出 design 目录');
  return target;
}

function readJsonIf<T = unknown>(file: string): T | null {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

function countItems(items: unknown): number {
  if (!Array.isArray(items)) return 0;
  let total = 0;
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.type !== 'string') continue;
    total += 1;
    const props = rec.props;
    if (props && typeof props === 'object' && !Array.isArray(props)) {
      for (const val of Object.values(props as Record<string, unknown>)) {
        if (Array.isArray(val)) total += countItems(val);
      }
    }
  }
  return total;
}

function countBoardNodes(data: unknown): number {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 0;
  const obj = data as Record<string, unknown>;
  let total = countItems(obj.content);
  if (obj.zones && typeof obj.zones === 'object' && !Array.isArray(obj.zones)) {
    for (const zone of Object.values(obj.zones as Record<string, unknown>)) {
      total += countItems(zone);
    }
  }
  return total;
}

/** 列出 design/boards/*.json，按 updatedAt 倒序 */
export function boardList(root: string): DesignBoardList {
  const boardsDir = path.join(designDirOf(root), 'boards');
  if (!fs.existsSync(boardsDir)) return { boards: [] };
  const boards: DesignBoardSummary[] = [];
  for (const f of fs.readdirSync(boardsDir).filter((x) => x.endsWith('.json'))) {
    const fileId = f.slice(0, -'.json'.length);
    const parsed = readJsonIf<Record<string, unknown>>(path.join(boardsDir, f));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const id = typeof parsed.id === 'string' && parsed.id ? parsed.id : fileId;
    const name = typeof parsed.name === 'string' && parsed.name ? parsed.name : id;
    const summary: DesignBoardSummary = {
      id,
      name,
      nodes: countBoardNodes(parsed.data),
    };
    if (typeof parsed.updatedAt === 'string' && parsed.updatedAt) summary.updatedAt = parsed.updatedAt;
    boards.push(summary);
  }
  boards.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.id.localeCompare(b.id));
  return { boards };
}

/** 读取单个画板 design/boards/<id>.json；不存在 404 */
export function boardGet(root: string, id: string): DesignBoardFile {
  const designDir = designDirOf(root);
  const target = assertBoardFile(designDir, id);
  if (!fs.existsSync(target)) throw new HttpError(404, `画板 ${id} 不存在`);
  const parsed = readJsonIf<Record<string, unknown>>(target);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(500, `画板 ${id} 解析失败`);
  }
  const out: DesignBoardFile = {
    id: typeof parsed.id === 'string' && parsed.id ? parsed.id : id,
    name: typeof parsed.name === 'string' && parsed.name ? parsed.name : id,
    data: (parsed.data ?? { content: [], root: {} }) as DesignBoardData,
  };
  if (typeof parsed.updatedAt === 'string' && parsed.updatedAt) out.updatedAt = parsed.updatedAt;
  return out;
}

/** 写入 design/boards/<id>.json，并用 spec codegen --check 返回契约校验错误（不阻止保存） */
export async function boardPut(
  root: string,
  id: string,
  input: { name?: unknown; data?: unknown },
): Promise<DesignBoardPutResult> {
  const designDir = designDirOf(root);
  const target = assertBoardFile(designDir, id);
  if (!input.data || typeof input.data !== 'object' || Array.isArray(input.data)) {
    throw new HttpError(400, '缺少有效的 data 对象');
  }
  const existing = readJsonIf<Record<string, unknown>>(target);
  const name =
    typeof input.name === 'string' && input.name.trim()
      ? input.name.trim()
      : typeof existing?.name === 'string' && existing.name
        ? existing.name
        : id;
  const record: DesignBoardFile = {
    id,
    name,
    data: input.data as DesignBoardData,
    updatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(record, null, 2) + '\n', 'utf8');

  let errors: DesignBoardIssue[] = [];
  if (fs.existsSync(path.join(designDir, 'ui-spec.json'))) {
    const res = await runSpec<DesignCodegenResult>(root, 'codegen', [target, '--check']);
    errors = Array.isArray(res.data?.errors) ? res.data.errors : [];
  } else {
    errors = [{ path: '', message: '项目尚未初始化 design/ui-spec.json' }];
  }
  const file = path.relative(path.resolve(root), target).replace(/\\/g, '/');
  return { ok: true, file, errors };
}

/** 删除 design/boards/<id>.json；不存在 404 */
export function boardDelete(root: string, id: string): { ok: true } {
  const designDir = designDirOf(root);
  const target = assertBoardFile(designDir, id);
  if (!fs.existsSync(target)) throw new HttpError(404, `画板 ${id} 不存在`);
  fs.unlinkSync(target);
  return { ok: true };
}

/** 对已保存画板（id）或临时布局（data）执行 spec codegen */
export async function boardCodegen(
  root: string,
  input: { id?: unknown; data?: unknown; name?: unknown },
): Promise<DesignCodegenResult> {
  const designDir = designDirOf(root);
  if (!fs.existsSync(path.join(designDir, 'ui-spec.json'))) {
    throw new HttpError(404, '项目尚未初始化 design/ui-spec.json');
  }
  const nameArgs = typeof input.name === 'string' && input.name.trim() ? ['--name', input.name.trim()] : [];

  if (typeof input.id === 'string' && input.id) {
    const target = assertBoardFile(designDir, input.id);
    if (!fs.existsSync(target)) throw new HttpError(404, `画板 ${input.id} 不存在`);
    const res = await runSpec<DesignCodegenResult>(root, 'codegen', [target, ...nameArgs]);
    return res.data;
  }

  if (input.data && typeof input.data === 'object' && !Array.isArray(input.data)) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-board-codegen-'));
    const tmpFile = path.join(tmpDir, 'board.json');
    try {
      fs.writeFileSync(tmpFile, JSON.stringify(input.data, null, 2) + '\n', 'utf8');
      const res = await runSpec<DesignCodegenResult>(root, 'codegen', [tmpFile, ...nameArgs]);
      return res.data;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  throw new HttpError(400, '需要提供 id 或 data');
}
