import type { Json } from './resources.js';

/** 一份工具结果里的文字，以及把文字换掉后按原形状装回去的办法 */
interface Slot { text: string; put(text: string): unknown; storedPath?: string }

const object = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * updatedToolOutput 必须与原结果同形状，否则命令行会退回原结果。
 * 只认实测过的几种：命令、读文件、内容搜索、纯文字和 MCP 内容块；其他一律返回 null。
 */
export function outputSlot(response: unknown): Slot | null {
  if (typeof response === 'string') return { text: response, put: text => text };
  if (Array.isArray(response)) {
    const texts = response.filter(b => b?.type === 'text' && typeof b.text === 'string');
    if (!texts.length) return null;
    return { text: texts.map(b => b.text).join('\n'),
      put: text => [{ type: 'text', text }, ...response.filter(b => !texts.includes(b))] };
  }
  if (!object(response)) return null;
  if (typeof response.stdout === 'string') {
    if (response.isImage) return null;
    const { stdout, stderr } = response;
    return { text: stderr ? stdout + (stdout ? '\n' : '') + stderr : stdout, storedPath: response.persistedOutputPath,
      put: text => ({ ...response, stdout: text, stderr: '' }) };
  }
  if (response.type === 'text' && object(response.file) && typeof response.file.content === 'string') {
    const { file } = response;
    return { text: file.content, put: text => ({ ...response, file: { ...file, content: text, numLines: text.split('\n').length } }) };
  }
  if (response.mode === 'content' && typeof response.content === 'string') {
    return { text: response.content, put: text => ({ ...response, content: text, numLines: text.split('\n').length }) };
  }
  return null;
}
