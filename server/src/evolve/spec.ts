// skill 规范配置 growth/<对象目录>/spec.json：出厂层 server/src/evolve/growth + 用户层 <dataHome>/evolve/growth，
// 用户层整文件覆盖出厂层。type 指定分档，可选数值字段覆盖档位默认值；由人工批准后保存。
import fs from 'node:fs';
import path from 'node:path';
import type { EvolveSkillSpec } from '@cosyee/shared';
import { encodeObjectDir } from './points.js';

export const SPEC_TYPES = ['single', 'guide', 'domain', 'conditional'] as const;

/** 数值字段（正整数），conditionalRatio 单独按 0–1 校验 */
const INT_FIELDS = ['descriptionReject', 'skillMdReject', 'descriptionMax', 'skillMdMax', 'sectionMax', 'referenceMax', 'hardRuleMax'] as const;
const SPEC_FIELDS = new Set<string>(['type', ...INT_FIELDS, 'conditionalRatio']);
const INT_MAX = 1_000_000;

/** 校验并规整 spec.json 内容；不合法返回错误文本。只要求 type，不允许多余字段 */
export function parseSpec(raw: unknown): EvolveSkillSpec | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'spec.json 顶层必须是对象';
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!SPEC_FIELDS.has(k)) return `spec.json 有未知字段 ${k}`;
  if (typeof r.type !== 'string' || !(SPEC_TYPES as readonly string[]).includes(r.type)) {
    return `spec.json type 只能是 ${SPEC_TYPES.join(' / ')}`;
  }
  const out: EvolveSkillSpec = { type: r.type as EvolveSkillSpec['type'] };
  for (const f of INT_FIELDS) {
    if (!(f in r)) continue;
    const v = r[f];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > INT_MAX) return `spec.json ${f} 必须是 1..${INT_MAX} 的整数`;
    out[f] = v;
  }
  if (!('conditionalRatio' in r)) return out;
  const ratio = r.conditionalRatio;
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0 || ratio > 1) return 'spec.json conditionalRatio 必须是 0..1 的数';
  out.conditionalRatio = ratio;
  return out;
}

function readSpecFile(file: string, log: (m: string) => void): EvolveSkillSpec | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log(`读 ${file} 失败: ${e instanceof Error ? e.message : e}`);
    return null;
  }
  try {
    const spec = parseSpec(JSON.parse(text));
    if (typeof spec === 'string') {
      log(`${file}: ${spec}`);
      return null;
    }
    return spec;
  } catch (e) {
    log(`${file} 不合法: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

/** 读某对象的规范配置：用户层整文件覆盖出厂层；用户层不合法时记日志并退到出厂层；都没有返回 null */
export function readSpec(
  objectId: string,
  opts: { factoryDir?: string | null; userDir?: string | null; log?: (m: string) => void },
): EvolveSkillSpec | null {
  const log = opts.log ?? ((m) => console.warn('[evolve]', m));
  let dir: string;
  try {
    dir = encodeObjectDir(objectId);
  } catch {
    return null;
  }
  const user = opts.userDir ? readSpecFile(path.join(opts.userDir, dir, 'spec.json'), log) : null;
  if (user) return user;
  return opts.factoryDir ? readSpecFile(path.join(opts.factoryDir, dir, 'spec.json'), log) : null;
}
