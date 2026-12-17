import type { MailCode } from '@cosyee/shared';

/** HTML 转纯文本（去除 style/script 与标签，解码常见实体） */
export function htmlToPlainText(html: string): string {
  if (!html) return '';
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ───────────── 本地验证码规则兜底 ─────────────

const CODE_KEYWORD_RE =
  /(?:验证码|校验码|动态码|认证码|安全码|确认码|一次性密码|\b(?:verification\s+code|security\s+code|one[- ]time\s+(?:password|code)|passcode|auth(?:entication)?\s+code|otp|code)\b)/gi;

const NEGATIVE_PREFIX_RE =
  /(?:订单号|订单编号|单号|运单号|快递单号|交易号|流水号|发票号|工单号|编号|电话|手机|客服|热线|座机|传真|邮编|order\s*(?:no\.?|number|id|#)|tracking\s*(?:no\.?|number|#)?|invoice\s*(?:no\.?|number|#)?|tel(?:ephone)?|phone|mobile|hotline|call|fax|zip)\s*[:：#\-]?\s*$/i;

const CANDIDATE_CODE_RE =
  /(?<![A-Za-z0-9])(\d{4,8}|(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{6,8})(?![A-Za-z0-9])/g;

function looksLikeYear(val: string, text: string, idx: number): boolean {
  if (!/^(?:19|20)\d{2}$/.test(val)) return false;
  const after = text.slice(idx + val.length, idx + val.length + 3);
  const before = text.slice(Math.max(0, idx - 3), idx);
  if (/^\s*(?:年|[-/.]\d{1,2})/.test(after)) return true;
  if (/(?:\d{1,2}[-/.]|©|copyright\s*)$/i.test(before)) return true;
  return false;
}

function looksLikePhonePart(text: string, idx: number, len: number): boolean {
  const before = text.slice(Math.max(0, idx - 12), idx);
  const after = text.slice(idx + len, idx + len + 12);
  // 连字符/空格连接的电话号码段，如 400-800-1234、138-1234-5678、+86 13800138000
  if (/[+-]\s*$/.test(before) && /^\s*-\d{3,4}/.test(after)) return true;
  if (/\d{3,4}-\s*$/.test(before) || /^\s*-\d{3,4}/.test(after)) return true;
  if (/\+\d{1,3}[\s-]$/.test(before)) return true;
  return false;
}

/**
 * 本地规则提取验证码：
 * 在关键词附近匹配 4-8 位纯数字，或 6-8 位含数字的字母数字混合码，并过滤订单号/年份/电话号码。
 */
export function extractLocalCodes(subject: string, text: string): MailCode[] {
  const combined = `${subject}\n${text}`;
  const seen = new Set<string>();
  const out: MailCode[] = [];

  CODE_KEYWORD_RE.lastIndex = 0;
  let kwMatch: RegExpExecArray | null;
  while ((kwMatch = CODE_KEYWORD_RE.exec(combined)) !== null) {
    const kwStart = kwMatch.index;
    const kwEnd = kwStart + kwMatch[0].length;
    // 在关键词后 48 字符内优先找，若没找到再看关键词前 24 字符
    const windows: Array<{ start: number; end: number }> = [
      { start: kwEnd, end: Math.min(combined.length, kwEnd + 48) },
      { start: Math.max(0, kwStart - 24), end: kwStart },
    ];

    let foundForKw = false;
    for (const win of windows) {
      if (foundForKw) break;
      const slice = combined.slice(win.start, win.end);
      CANDIDATE_CODE_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = CANDIDATE_CODE_RE.exec(slice)) !== null) {
        const val = m[1]!;
        const absIdx = win.start + m.index;
        // 排除带负向标签前缀的订单号 / 电话号码等
        const immediateBefore = combined.slice(Math.max(0, absIdx - 24), absIdx);
        if (NEGATIVE_PREFIX_RE.test(immediateBefore)) continue;
        if (looksLikeYear(val, combined, absIdx)) continue;
        if (looksLikePhonePart(combined, absIdx, val.length)) continue;
        // 若是 6-8 位纯数字且紧接在金额符号后，排除
        if (/[$¥€£]\s*$/.test(immediateBefore)) continue;

        if (!seen.has(val)) {
          seen.add(val);
          out.push({ value: val, label: subject.trim() ? subject.trim().slice(0, 32) : '验证码' });
        }
        foundForKw = true;
        break;
      }
    }
  }
  return out;
}
