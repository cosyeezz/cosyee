// 来源兼容边界：历史写法和通用引用绑定同一个执行端目录，不串联两次替换。
const directoryRef = /\$\{(?:CLAUDE_)?SKILL_DIR\}/g;

export function resolveSkillSource(body: string, root: string): string {
  return body.replace(directoryRef, () => root);
}

// 原生 Read 接线前，仅相对资源仍需目录提示。已绑定脚本、绝对路径和 URL 不需要重复提示。
const relativeResource = /(?:^|[\s`'"(（：])(?:\.{1,2}[/\\]|(?:references|assets|scripts|templates)[/\\]|(?:[\w.\p{L}-]+[/\\])*[\w.\p{L}-]+\.(?:md|txt|json|ya?ml|csv|sh|py|[cm]?js|ts|ps1|html|svg|png|pdf)(?![\w-]))/iu;

export function needsSkillDirectory(body: string): boolean {
  return relativeResource.test(body);
}

// 旧点名接口同时接收磁盘原文和能力服务已绑定的正文，且只传字符串。
// 目录本身含引用时保留完整目录，不能把其中的字面量当作新模板。
export function resolveMentionSource(body: string, root: string): string {
  if (!root.includes('${')) return resolveSkillSource(body, root);
  return body.split(root).map(part => resolveSkillSource(part, root)).join(root);
}
