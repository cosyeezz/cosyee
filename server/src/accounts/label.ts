const LABEL_MAX = 40;

/** 账号备注的唯一清洗规则：压成一行、去首尾空白、按账号库上限截断。 */
export function cleanLabel(v: unknown): string {
  return typeof v === 'string' ? v.replace(/[\r\n\t]+/g, ' ').trim().slice(0, LABEL_MAX) : '';
}
