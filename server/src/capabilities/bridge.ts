import type { CapabilityQuery } from '@cosyee/shared';
import type { CapabilityToolSpec } from '../engine/contract.js';
import { requireSafe } from './files.js';
import type { CapabilitySession } from './session.js';

/** Catalog metadata only. There is no parameter accepting a command, URL, server configuration or file path. */
export const searchTool: CapabilityToolSpec = {
  name: 'CapabilitySearch', category: 'read',
  description: '用自然语言查找获准工具或技能。返回少量候选和用法，不执行工具或加载正文。',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['query'],
    properties: {
      query: {type:'string', minLength:1, maxLength:1024},
      type: {type:'string', enum:['tool','skill','all']},
    },
  },
};

function args(value: unknown, keys: string[]): Record<string, unknown> {
  requireSafe(value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(key => keys.includes(key)));
  return value as Record<string, unknown>;
}
export async function searchText(session: CapabilitySession, input: unknown, signal?: AbortSignal,
                                activate?: (names:string[])=>Promise<void>) {
  const value = args(input, ['query','type']);
  requireSafe(typeof value.query === 'string');
  const response = await session.search({ query: value.query, type: value.type as CapabilityQuery['type'] }, signal, activate);
  signal?.throwIfAborted();
  // Management hits also contain private identity and routing metadata. Never spread them into model output.
  return JSON.stringify(response.hits.map(({kind, name, description, use}) => ({kind, name, description, use})));
}
export function documentText(session: CapabilitySession, input: unknown) {
  const value = args(input, ['skill','args']);
  requireSafe(typeof value.skill === 'string' && (!('args' in value) || typeof value.args === 'string'));
  // Native Read/Shell still resolve relative paths from the project, not the skill.
  // Do not redirect a bound script to an untrusted project-local file.
  return session.load(value.skill).body;
}
export function discoveryPrompt(session: CapabilitySession, enabled: boolean) {
  if (!enabled) return '';
  const summary = session.summary();
  return `查找未列出的能力可用 ${searchTool.name}，支持自然语言，按返回的使用方式操作。`
    + (summary ? '\n能力类别和关键词：' + summary : '');
}
