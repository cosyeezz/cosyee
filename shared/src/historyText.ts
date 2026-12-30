/** 历史消息中由宿主附加的内部文本不属于用户输入。 */
export function stripHandoff(text: string): string {
  const open = '<plan-handoff>';
  const close = '</plan-handoff>';
  let out = text;
  for (let i = out.indexOf(open); i >= 0; i = out.indexOf(open, i)) {
    const end = out.indexOf(close, i);
    if (end < 0) break;
    let start = i;
    while (start > 0 && (out[start - 1] === '\n' || out[start - 1] === '\r')) start--;
    out = out.slice(0, start) + out.slice(end + close.length);
    i = start;
  }
  return out;
}
