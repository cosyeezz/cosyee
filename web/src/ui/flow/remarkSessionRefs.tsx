// remark 插件：把 Markdown 文字里的会话 id 候选（裸 UUID、会话「标题」（sessionId: id））包成 <cz-sref> 元素，
// 渲染时由 sessionRefComponents 查标题：查得到显示 SessionRef，查不到原样显示原文。
// 只处理 text 节点；代码块、行内代码、链接、HTML 都不进去（代码里的 id 不转换）。插件本身不查标题，会话列表变化时不必重新解析。
import type { ReactNode } from 'react';
import type { Components } from 'react-markdown';
import { scanSessionRefs } from '../../core/sessionRefs';
import { SessionRefOrRaw } from './SessionRef';

/** 语法树节点（只用到这几个字段，免得引入 mdast 类型依赖） */
interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  data?: Record<string, unknown>;
}

export const SESSION_REF_TAG = 'cz-sref';

const SKIP = new Set(['code', 'inlineCode', 'link', 'linkReference', 'html', 'definition', 'image', 'imageReference']);

function splitText(value: string): MdNode[] | null {
  const refs = scanSessionRefs(value);
  if (!refs.length) return null;
  const out: MdNode[] = [];
  let pos = 0;
  for (const r of refs) {
    if (r.start > pos) out.push({ type: 'text', value: value.slice(pos, r.start) });
    out.push({
      type: 'sessionRef',
      data: {
        hName: SESSION_REF_TAG,
        hProperties: { dataSid: r.id, dataRaw: r.raw },
        hChildren: [{ type: 'text', value: r.raw }],
      },
    });
    pos = r.end;
  }
  if (pos < value.length) out.push({ type: 'text', value: value.slice(pos) });
  return out;
}

function walk(node: MdNode): void {
  const kids = node.children;
  if (!kids) return;
  for (let i = 0; i < kids.length; i++) {
    const c = kids[i]!;
    if (SKIP.has(c.type)) continue;
    if (c.type === 'text' && c.value) {
      const parts = splitText(c.value);
      if (parts) {
        kids.splice(i, 1, ...parts);
        i += parts.length - 1;
      }
      continue;
    }
    walk(c);
  }
}

export function remarkSessionRefs() {
  return (tree: MdNode) => walk(tree);
}

/** react-markdown 的 components 片段：合进各处现有的 components 里 */
export const sessionRefComponents = {
  [SESSION_REF_TAG]({ children, ...props }: { children?: ReactNode; 'data-sid'?: string; 'data-raw'?: string }) {
    const id = props['data-sid'];
    if (!id) return <>{children}</>;
    return <SessionRefOrRaw id={id} raw={props['data-raw'] ?? children} />;
  },
} as unknown as Components;
