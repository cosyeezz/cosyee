// 豆包语音密钥存储（~/.cosyee/speech/doubao.json，权限 0600）与默认热词表。
import fs from 'node:fs';
import path from 'node:path';
import { speechRoot } from './assets.js';

export const DOUBAO_CONFIG_FILE = 'doubao.json';

export const DEFAULT_HOTWORDS: readonly string[] = [
  'Cosyee',
  'Claude',
  'GitHub',
  'TypeScript',
  'JavaScript',
  'useState',
  'useReducer',
  'npm',
  'Docker',
  'API',
  'JSON',
  'commit',
  'delegate',
  'session',
  'token',
  'localhost',
  'server',
];

export interface DoubaoKeyConfig {
  apiKey: string;
  project?: string;
  ttsVoice?: string;
  [extra: string]: unknown;
}

export function doubaoConfigPath(): string {
  return path.join(speechRoot(), DOUBAO_CONFIG_FILE);
}

/** 读取豆包密钥文件；缺失或格式非法返回 null */
export function readDoubaoConfig(file: string = doubaoConfigPath()): DoubaoKeyConfig | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    const apiKey = typeof obj.apiKey === 'string' ? obj.apiKey.trim() : '';
    if (!apiKey) return null;
    return {
      ...obj,
      apiKey,
      ...(typeof obj.project === 'string' ? { project: obj.project } : {}),
      ...(typeof obj.ttsVoice === 'string' ? { ttsVoice: obj.ttsVoice } : {}),
    };
  } catch {
    return null;
  }
}

/** 原子写入豆包 API Key（保留文件里其它字段，权限 0600） */
export function writeDoubaoApiKey(apiKey: string, file: string = doubaoConfigPath()): void {
  const cleaned = apiKey.trim();
  if (!cleaned) return;
  let existing: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      existing = raw as Record<string, unknown>;
    }
  } catch {
    // 文件不存在或损坏时从空对象开始
  }
  const next = { ...existing, apiKey: cleaned };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** 密钥脱敏提示：只回末 4 位，过短时返回空串 */
export function doubaoKeyHint(apiKey: string | null | undefined): string {
  const s = typeof apiKey === 'string' ? apiKey.trim() : '';
  return s.length > 8 ? s.slice(-4) : '';
}

/** 粗略估算单个热词的 token 数（用于控制直传热词上限约 100 tokens） */
export function estimateHotwordTokens(word: string): number {
  let tokens = 0;
  // 中文字符约 1 字 1 token；连续 ASCII / 数字按每 4 字符约 1 token 估算
  const parts = word.match(/[\p{Script=Han}]|[A-Za-z0-9_.-]+|[^\s]/gu) ?? [];
  for (const part of parts) {
    if (/^[A-Za-z0-9_.-]+$/.test(part)) {
      tokens += Math.max(1, Math.ceil(part.length / 4));
    } else {
      tokens += 1;
    }
  }
  return Math.max(1, tokens);
}

/** 合并用户热词与默认热词（用户优先、去重、按 token 上限截断） */
export function buildHotwords(custom: readonly string[] = [], maxTokens = 100): Array<{ word: string }> {
  const seen = new Set<string>();
  const out: Array<{ word: string }> = [];
  let used = 0;
  for (const raw of [...custom, ...DEFAULT_HOTWORDS]) {
    const word = raw.trim();
    if (!word) continue;
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    const cost = estimateHotwordTokens(word);
    if (used + cost > maxTokens) continue;
    seen.add(key);
    out.push({ word });
    used += cost;
  }
  return out;
}
