import fs from 'node:fs';
import path from 'node:path';
import { userAssetsRoot } from '../evolve/userAssets.js';

const ITEM_RE = /^\s*[-*]\s*\[([^\]]+)\]\s*(.+)$/;

/** 全局注入文件路径（<userAssetsRoot>/hello/global.md）；未设置用户资源根目录时返回 null */
export function globalInjectionFile(): string | null {
  const root = userAssetsRoot();
  return root ? path.join(root, 'hello', 'global.md') : null;
}

/** 从 global.md 原文按主/子过滤并渲染为系统提示片段；无匹配条目返回 '' */
export function parseGlobalInjection(raw: string, who: 'main' | 'sub'): string {
  const marker = who === 'main' ? '主' : '子';
  const items: string[] = [];
  for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
    const m = ITEM_RE.exec(line);
    if (!m) continue;
    const tag = m[1]!;
    if (!tag.includes(marker)) continue;
    const text = m[2]!.trim();
    if (text) items.push(text);
  }
  if (items.length === 0) return '';
  const head = who === 'main' ? '【用户偏好】' : '用户偏好：';
  return `${head}\n${items.map((t) => `- ${t}`).join('\n')}`;
}

/** 读取用户全局注入文件并按主/子渲染；文件不存在或无匹配条目返回 '' */
export function readGlobalInjection(who: 'main' | 'sub'): string {
  const file = globalInjectionFile();
  if (!file) return '';
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
  return parseGlobalInjection(raw, who);
}
