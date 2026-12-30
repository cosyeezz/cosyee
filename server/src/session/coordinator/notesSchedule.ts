export interface NotesObservation {
  readonly segmentId: string;
  readonly generation: number;
  readonly tokens?: number;
  readonly actualThreshold?: number;
  /** 首次观察该绑定时加载已提交值；同代后续观察不能用旧盘值覆盖内存自愈。 */
  readonly watermark?: number;
  readonly initial?: number;
  readonly raw: string;
}

export function notesInterval(actualThreshold?: number) {
  const threshold = actualThreshold && Number.isFinite(actualThreshold) && actualThreshold > 0 ? actualThreshold : 150_000;
  return Math.max(40_000, Math.min(80_000, Math.ceil(threshold * 0.4)));
}

export function parseNotesCharsEnv(value?: string) {
  const text = value?.trim();
  if (!text || !/^\d+$/.test(text)) return undefined;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : undefined;
}

export function countChars(text: string) {
  let size = 0;
  for (const _ of text) size++;
  return size;
}

/** 分界前也可能有独立事实帧。帧长按块 6 的 UTF-16 校验，触发量只计正文码点。 */
export function pendingText(raw: string) {
  const items: string[] = [];
  let frame = false;
  let blank = true;
  let fence = '';
  let remaining = 0;
  let truncated = false;
  // 预扣每个 CRLF 多出的码元；按行推进，不为归一化另建整份正文。
  let available = raw.length;
  for (let i = raw.indexOf('\r\n'); i >= 0; i = raw.indexOf('\r\n', i + 2)) available--;
  // 与 NotesStore.append 一致，只认 CR/LF；U+2028、U+2029 是行内正文。
  for (const match of raw.matchAll(/([^\r\n]*)(?:\r\n?|\n|$)/g)) {
    const line = match[1];
    const newline = match[0].length > line.length ? 1 : 0;
    available -= line.length + newline;
    if (remaining > 0) {
      // 长度不可能收齐时才允许在独立新段或整理分界重新同步，避免正文中的段头生效。
      if (truncated && ((blank && line === '<!--cosyee:append:v2-->') || /^(?:- )?已整理至此[ \t]*$/.test(line))) {
        remaining = 0;
      } else {
        // 每个行间 LF 占一个码元；残片即使止于行中，也不重新解释该行余部。
        remaining -= line.length + 1;
        blank = truncated && !line;
        continue;
      }
    }
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && /^[ \t]*$/.test(line.slice(marker[0].length))) fence = '';
      continue;
    }
    if (marker && (marker[1][0] === '~' || !line.includes('`', marker[0].length))) {
      fence = marker[1];
      frame = blank = false;
      continue;
    }
    if (/^(?:- )?已整理至此[ \t]*$/.test(line)) {
      items.length = 0;
      blank = frame = false;
      continue;
    }
    if (blank && line === '<!--cosyee:append:v2-->') {
      frame = true;
      blank = false;
      continue;
    }
    const afterHeader = frame;
    frame = false;
    blank = !line;
    // 分界前后都只认两种追加格式。列表正文中的帧标记只是字面量。
    if (line.startsWith('- ')) {
      const body = line.slice(2);
      if (body.trim()) items.push(body);
    } else if (afterHeader) {
      // 段头只授权紧随的一行，损坏帧及跨行残片不回退为普通正文。
      const fact = /^\+ <!--cosyee:fact:v1:(\d+)--> (.*)$/s.exec(line);
      if (!fact) continue;
      const missing = Number(fact[1]) - fact[2].length;
      if (missing > 0) {
        remaining = missing - 1;
        truncated = missing > available + newline;
      } else if (String(fact[2].length) === fact[1] && fact[2].trim()) items.push(fact[2]);
    }
  }
  return items.join('\n');
}

export function validTokens(value?: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function scheduleNotes(sample: NotesObservation, baseline?: number, env = process.env) {
  const interval = notesInterval(sample.actualThreshold);
  const { tokens, watermark, initial } = sample;
  const prior = baseline ?? (validTokens(watermark) ? watermark : validTokens(initial) ? initial : 0);
  const rebased = validTokens(tokens) && prior - tokens >= interval;
  const chars = parseNotesCharsEnv(env.COSYEE_NOTES_CHARS) ?? 5_000;
  const due = (validTokens(tokens) && tokens - prior >= interval)
    || (chars > 0 && countChars(pendingText(sample.raw)) >= chars);
  return { due, rebased, baseline: rebased ? tokens : prior, interval };
}
