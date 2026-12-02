// 轻量 rehype 语法高亮：主包只同步注册最常用的少数语言（JS/TS/JSON/Bash/Python/Diff/YAML/XML/Plaintext），
// 其余语言按需动态加载并在注册完成后通知订阅的 Markdown / FilePreview 重新高亮，避免把 37 种 lowlight/common 语法全打进主包。
import { useSyncExternalStore } from 'react';
import { createLowlight, type LanguageFn } from 'lowlight';
import bash from 'highlight.js/lib/languages/bash';
import diff from 'highlight.js/lib/languages/diff';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import plaintext from 'highlight.js/lib/languages/plaintext';
import python from 'highlight.js/lib/languages/python';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

const lowlight = createLowlight({
  bash,
  diff,
  javascript,
  json,
  plaintext,
  python,
  typescript,
  xml,
  yaml,
});

type LangLoader = () => Promise<{ default: LanguageFn }>;

/** 按需动态加载的语言表（覆盖原 lowlight/common 其余语言 + 常用补充语言） */
const EXTRA_LANGS: Record<string, LangLoader> = {
  arduino: () => import('highlight.js/lib/languages/arduino'),
  c: () => import('highlight.js/lib/languages/c'),
  cmake: () => import('highlight.js/lib/languages/cmake'),
  cpp: () => import('highlight.js/lib/languages/cpp'),
  csharp: () => import('highlight.js/lib/languages/csharp'),
  css: () => import('highlight.js/lib/languages/css'),
  dart: () => import('highlight.js/lib/languages/dart'),
  dockerfile: () => import('highlight.js/lib/languages/dockerfile'),
  dos: () => import('highlight.js/lib/languages/dos'),
  elixir: () => import('highlight.js/lib/languages/elixir'),
  go: () => import('highlight.js/lib/languages/go'),
  graphql: () => import('highlight.js/lib/languages/graphql'),
  groovy: () => import('highlight.js/lib/languages/groovy'),
  haskell: () => import('highlight.js/lib/languages/haskell'),
  http: () => import('highlight.js/lib/languages/http'),
  ini: () => import('highlight.js/lib/languages/ini'),
  java: () => import('highlight.js/lib/languages/java'),
  kotlin: () => import('highlight.js/lib/languages/kotlin'),
  less: () => import('highlight.js/lib/languages/less'),
  lua: () => import('highlight.js/lib/languages/lua'),
  makefile: () => import('highlight.js/lib/languages/makefile'),
  markdown: () => import('highlight.js/lib/languages/markdown'),
  nginx: () => import('highlight.js/lib/languages/nginx'),
  nix: () => import('highlight.js/lib/languages/nix'),
  objectivec: () => import('highlight.js/lib/languages/objectivec'),
  perl: () => import('highlight.js/lib/languages/perl'),
  php: () => import('highlight.js/lib/languages/php'),
  'php-template': () => import('highlight.js/lib/languages/php-template'),
  powershell: () => import('highlight.js/lib/languages/powershell'),
  protobuf: () => import('highlight.js/lib/languages/protobuf'),
  'python-repl': () => import('highlight.js/lib/languages/python-repl'),
  r: () => import('highlight.js/lib/languages/r'),
  ruby: () => import('highlight.js/lib/languages/ruby'),
  rust: () => import('highlight.js/lib/languages/rust'),
  scala: () => import('highlight.js/lib/languages/scala'),
  scss: () => import('highlight.js/lib/languages/scss'),
  shell: () => import('highlight.js/lib/languages/shell'),
  sql: () => import('highlight.js/lib/languages/sql'),
  swift: () => import('highlight.js/lib/languages/swift'),
  vbnet: () => import('highlight.js/lib/languages/vbnet'),
  wasm: () => import('highlight.js/lib/languages/wasm'),
};

/** 常见短别名 → 规范语言名（用于按需加载前定位 chunk；注册后 highlight.js 自带全部别名） */
const ALIAS_TO_CANONICAL: Record<string, string> = {
  bat: 'dos',
  'c++': 'cpp',
  cc: 'cpp',
  cmd: 'dos',
  console: 'shell',
  cs: 'csharp',
  cxx: 'cpp',
  docker: 'dockerfile',
  dotnet: 'csharp',
  ex: 'elixir',
  exs: 'elixir',
  golang: 'go',
  gql: 'graphql',
  h: 'c',
  hpp: 'cpp',
  hs: 'haskell',
  ino: 'arduino',
  kt: 'kotlin',
  kts: 'kotlin',
  mak: 'makefile',
  make: 'makefile',
  md: 'markdown',
  mk: 'makefile',
  mkd: 'markdown',
  mkdown: 'markdown',
  mm: 'objectivec',
  objc: 'objectivec',
  'obj-c': 'objectivec',
  pl: 'perl',
  pm: 'perl',
  proto: 'protobuf',
  ps: 'powershell',
  ps1: 'powershell',
  pwsh: 'powershell',
  pycon: 'python-repl',
  rb: 'ruby',
  rs: 'rust',
  shellsession: 'shell',
  toml: 'ini',
  vb: 'vbnet',
};

let version = 0;
const listeners = new Set<() => void>();
const inflight = new Set<string>();

function emitLoaded() {
  version += 1;
  for (const l of listeners) l();
}

const noopSubscribe = () => () => {};
const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
};
const getVersion = () => version;
const getZero = () => 0;

/** 仅当组件包含代码块时订阅语言增量加载；不含代码块的普通消息不因其它语言加载而重渲染 */
export function useHighlightVersion(enabled = true): number {
  return useSyncExternalStore(enabled ? subscribe : noopSubscribe, enabled ? getVersion : getZero, getZero);
}

function requestLanguage(raw: string): void {
  const key = raw.toLowerCase();
  const canonical = ALIAS_TO_CANONICAL[key] ?? key;
  if (lowlight.registered(canonical) || inflight.has(canonical)) return;
  const loader = EXTRA_LANGS[canonical];
  if (!loader) return;
  inflight.add(canonical);
  void loader()
    .then((mod) => {
      lowlight.register(canonical, mod.default);
      emitLoaded();
    })
    .catch(() => { /* 加载失败保持纯文本代码块 */ })
    .finally(() => { inflight.delete(canonical); });
}

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

function extractLang(node: HastNode): string | false | null {
  const list = node.properties?.className;
  if (!Array.isArray(list)) return null;
  for (const item of list) {
    const val = String(item);
    if (val === 'no-highlight' || val === 'nohighlight') return false;
    if (val.startsWith('language-')) return val.slice(9);
    if (val.startsWith('lang-')) return val.slice(5);
  }
  return null;
}

function textOf(node: HastNode): string {
  if (node.type === 'text') return node.value ?? '';
  if (!node.children) return '';
  let out = '';
  for (const c of node.children) out += textOf(c);
  return out;
}

function visitPreCode(node: HastNode, parent: HastNode | null) {
  if (
    node.type === 'element'
    && node.tagName === 'code'
    && parent?.type === 'element'
    && parent.tagName === 'pre'
  ) {
    const lang = extractLang(node);
    if (!lang) return;
    const props = (node.properties ??= {});
    const cls = Array.isArray(props.className) ? (props.className as string[]) : (props.className = [] as string[]);
    if (!cls.includes('hljs')) cls.unshift('hljs');

    const normalized = lang.toLowerCase();
    if (!lowlight.registered(normalized)) {
      requestLanguage(normalized);
      return;
    }
    try {
      const result = lowlight.highlight(normalized, textOf(node), { prefix: 'hljs-' });
      node.children = result.children as unknown as HastNode[];
    } catch {
      /* 语法解析异常时保留纯文本 */
    }
    return;
  }
  if (!node.children) return;
  for (const child of node.children) visitPreCode(child, node);
}

/** 轻量 rehype 插件：直接传给 ReactMarkdown 的 rehypePlugins */
export function rehypeLeanHighlight() {
  return (tree: HastNode) => {
    visitPreCode(tree, null);
  };
}

/** 静态复用版本为 0 的插件数组；有动态语言加载时调用方按 version 刷新引用以触发重新高亮 */
const BASE_PLUGINS = [rehypeLeanHighlight];
export function getHighlightPlugins(hlVersion: number): typeof BASE_PLUGINS {
  return hlVersion === 0 ? BASE_PLUGINS : [rehypeLeanHighlight];
}
