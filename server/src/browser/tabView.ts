// 只读查看任意页签的内容（text / snapshot / screenshot）：
// 服务端临时 Target.attachToTarget，读取完成后在 finally 立即 Target.detachFromTarget，
// 不经过原主人的 agent-browser 会话，不影响其 @eN 元素引用。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BrowserTabViewMode, BrowserTabViewResult } from '@cosyee/shared';
import type { CdpConn } from './cdpConn.js';

export const VIEW_MAX_CHARS = 50_000;

interface AxValue {
  type?: string;
  value?: unknown;
}

interface AxProperty {
  name?: string;
  value?: AxValue;
}

export interface AxNode {
  nodeId: string;
  ignored?: boolean;
  role?: AxValue;
  name?: AxValue;
  value?: AxValue;
  properties?: AxProperty[];
  childIds?: string[];
}

export function truncateViewText(text: string, limit = VIEW_MAX_CHARS): { content: string; truncated: boolean; totalChars: number } {
  const totalChars = text.length;
  if (totalChars <= limit) {
    return { content: text, truncated: false, totalChars };
  }
  return {
    content: `${text.slice(0, limit)}\n…（已截断，共 ${totalChars} 字符，上限 ${limit} 字符）`,
    truncated: true,
    totalChars,
  };
}

const INTERESTING_PROPS = new Set(['focused', 'checked', 'selected', 'expanded', 'disabled', 'required', 'level', 'url']);

/** 把 CDP Accessibility.getFullAXTree 节点列表格式化为简洁缩进文本 */
export function formatAxTree(nodes: ReadonlyArray<AxNode>): string {
  if (!nodes.length) return '';
  const byId = new Map<string, AxNode>();
  const childSet = new Set<string>();
  for (const n of nodes) {
    if (n && typeof n.nodeId === 'string') {
      byId.set(n.nodeId, n);
      if (Array.isArray(n.childIds)) {
        for (const cid of n.childIds) childSet.add(cid);
      }
    }
  }
  const roots = nodes.filter((n) => !childSet.has(n.nodeId));
  const lines: string[] = [];
  const visited = new Set<string>();

  const walk = (node: AxNode, depth: number): void => {
    if (visited.has(node.nodeId)) return;
    visited.add(node.nodeId);
    const children = (node.childIds ?? []).map((id) => byId.get(id)).filter((x): x is AxNode => Boolean(x));

    const role = typeof node.role?.value === 'string' ? node.role.value : '';
    const name = typeof node.name?.value === 'string' ? node.name.value.replace(/\s+/g, ' ').trim() : '';
    const val = node.value?.value !== undefined && node.value?.value !== null ? String(node.value.value).replace(/\s+/g, ' ').trim() : '';

    // 跳过被忽略的节点、InlineTextBox，以及无名字无属性的 generic/none 容器（但继续遍历其子节点）
    const skipSelf =
      node.ignored === true ||
      role === 'InlineTextBox' ||
      ((role === 'generic' || role === 'none' || role === 'LayoutTableCell' || role === 'LayoutTableRow' || role === 'LayoutTable') && !name && !val);

    if (!skipSelf && (role || name)) {
      const attrs: string[] = [];
      if (val && val !== name) attrs.push(`value=${JSON.stringify(val)}`);
      if (Array.isArray(node.properties)) {
        for (const prop of node.properties) {
          if (!prop?.name || !INTERESTING_PROPS.has(prop.name)) continue;
          const pv = prop.value?.value;
          if (pv === true) attrs.push(prop.name);
          else if (typeof pv === 'string' && pv && pv !== 'false') attrs.push(`${prop.name}=${pv}`);
          else if (typeof pv === 'number') attrs.push(`${prop.name}=${pv}`);
        }
      }
      const indent = '  '.repeat(Math.min(depth, 16));
      const parts = [role || 'node'];
      if (name) parts.push(JSON.stringify(name));
      if (attrs.length > 0) parts.push(`[${attrs.join(' ')}]`);
      lines.push(`${indent}- ${parts.join(' ')}`);
      for (const ch of children) walk(ch, depth + 1);
    } else {
      for (const ch of children) walk(ch, depth);
    }
  };

  for (const r of roots.length > 0 ? roots : nodes.slice(0, 1)) {
    walk(r, 0);
  }
  return lines.join('\n');
}

/** 服务端临时附着目标页签并只读读取 text / snapshot / screenshot，读完立即分离 */
export async function viewTabViaCdp(
  cdp: CdpConn,
  targetId: string,
  mode: BrowserTabViewMode = 'text',
  screenshotPath?: string,
): Promise<BrowserTabViewResult> {
  const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
  try {
    if (mode === 'screenshot') {
      const shot = await cdp.send<{ data?: string }>('Page.captureScreenshot', { format: 'png' }, sessionId);
      const b64 = typeof shot?.data === 'string' ? shot.data : '';
      if (!b64) throw new Error('截图返回空数据');
      const buf = Buffer.from(b64, 'base64');
      const outPath = screenshotPath?.trim()
        ? path.resolve(screenshotPath.trim())
        : path.join(os.tmpdir(), `cosyee-tab-view-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.png`);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, buf);
      return { targetId, mode: 'screenshot', path: outPath, bytes: buf.length };
    }

    const metaRes = await cdp.send<{ result?: { value?: { url?: string; title?: string; text?: string } } }>(
      'Runtime.evaluate',
      {
        expression:
          mode === 'text'
            ? '(() => ({ url: location.href || "", title: document.title || "", text: (document.body && document.body.innerText) || "" }))()'
            : '(() => ({ url: location.href || "", title: document.title || "" }))()',
        returnByValue: true,
      },
      sessionId,
    );
    const meta = metaRes?.result?.value ?? {};
    const url = typeof meta.url === 'string' ? meta.url : '';
    const title = typeof meta.title === 'string' ? meta.title : '';

    if (mode === 'text') {
      const raw = typeof meta.text === 'string' ? meta.text : '';
      const { content, truncated, totalChars } = truncateViewText(raw);
      return { targetId, mode: 'text', url, title, content, truncated, totalChars };
    }

    const axRes = await cdp.send<{ nodes?: AxNode[] }>('Accessibility.getFullAXTree', {}, sessionId);
    const tree = formatAxTree(Array.isArray(axRes?.nodes) ? axRes.nodes : []);
    const { content, truncated, totalChars } = truncateViewText(tree);
    return { targetId, mode: 'snapshot', url, title, content, truncated, totalChars };
  } finally {
    await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
  }
}
