// 主会话系统提示词：从 CLI 会话 jsonl 里的 api-request-shape 记录取实际发出的系统文本。
import fs from 'node:fs';
import readline from 'node:readline';
import { createHash } from 'node:crypto';
import type { PromptSegment, SystemPromptView } from '@cosyee/shared';
import { joinPromptSegments } from './assemble.js';
import { makeVersion } from './segments.js';

export interface ShapeText {
  hash: string;
  at: number | null;
  text: string;
}

const MARK = '"api-request-shape"';
const CACHE_MAX = 32;
const cache = new Map<string, { size: number; mtimeMs: number; items: ShapeText[] }>();

function textOfShape(rec: unknown): string | null {
  const system = (rec as { shape?: { system?: unknown } } | null)?.shape?.system;
  if (typeof system === 'string') return system || null;
  if (!Array.isArray(system)) return null;
  const parts = system
    .map((b) => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : ''))
    .filter(Boolean);
  return parts.length ? parts.join('\n\n') : null;
}

/** 逐行扫描 jsonl，只对含 api-request-shape 的行解析；同一 shapeHash 只取一次，相同系统文本只留首版 */
export async function scanShapes(file: string): Promise<ShapeText[]> {
  const st = await fs.promises.stat(file);
  const hit = cache.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.items;
  const items: ShapeText[] = [];
  const seenHash = new Set<string>();
  const seenText = new Set<string>();
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.includes(MARK)) continue;
    let rec: { type?: unknown; shapeHash?: unknown; timestamp?: unknown } | null;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec?.type !== 'api-request-shape') continue;
    const text = textOfShape(rec);
    if (!text) continue;
    const hash = typeof rec.shapeHash === 'string' && rec.shapeHash ? rec.shapeHash : createHash('sha1').update(text).digest('hex').slice(0, 16);
    if (seenHash.has(hash)) continue;
    seenHash.add(hash);
    // tools 变了但系统文本相同不算新版本
    if (seenText.has(text)) continue;
    seenText.add(text);
    const ms = typeof rec.timestamp === 'string' || typeof rec.timestamp === 'number' ? new Date(rec.timestamp).getTime() : NaN;
    items.push({ hash, at: Number.isFinite(ms) ? ms : null, text });
  }
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
  cache.set(file, { size: st.size, mtimeMs: st.mtimeMs, items });
  return items;
}

export const RECONSTRUCTED_NOTE = 'CLI 内置部分要等第一条消息发出后才能看到';

/** file 为 null 或文件里没有形状记录 → 按当前配置重拼 */
export async function mainSystemPromptView(file: string | null, segments: readonly PromptSegment[] = []): Promise<SystemPromptView> {
  let items: ShapeText[] = [];
  if (file) {
    try {
      items = await scanShapes(file);
    } catch { /* 文件读不了按没有记录处理 */ }
  }
  if (items.length) {
    return { kind: 'main', status: 'recorded', versions: items.map((i) => makeVersion(i.hash, i.at, i.text, segments)) };
  }
  const full = joinPromptSegments(segments);
  const hash = createHash('sha1').update(full).digest('hex').slice(0, 16);
  return {
    kind: 'main',
    status: 'reconstructed',
    note: RECONSTRUCTED_NOTE,
    versions: full ? [makeVersion(hash, null, full, segments)] : [],
  };
}
