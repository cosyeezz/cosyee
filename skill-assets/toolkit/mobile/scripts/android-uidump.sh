#!/usr/bin/env bash
# dump 当前界面，列出可点/带文字的节点及其中心坐标（直接可用于 adb shell input tap）。
# 用法: uidump.sh [过滤词]      过滤词匹配 text / content-desc / resource-id，不分大小写
set -uo pipefail
export PATH="/opt/homebrew/bin:$PATH"

[[ "$(adb get-state 2>/dev/null)" == "device" ]] || { echo "没有处于 device 状态的设备：" >&2; adb devices -l >&2; exit 1; }

remote=/sdcard/.uidump.xml
local="${TMPDIR:-/tmp}/uidump.$$.xml"
# dump 时常偶发失败，所以每轮都先删远端文件（否则会 pull 到上一次的旧 XML），失败就重试
ok=0
for i in 1 2 3 4; do
  adb shell rm -f "$remote" >/dev/null 2>&1
  out=$(adb shell uiautomator dump "$remote" 2>&1 | tr -d '\r')
  if adb pull "$remote" "$local" >/dev/null 2>&1; then ok=1; break; fi
  adb shell sleep 2 >/dev/null 2>&1
done
if (( ! ok )); then
  echo "dump 连续 4 次失败，最后一次: $out" >&2
  echo "（null root node / could not get idle state 都是偶发，界面有动画或输入框光标在闪更容易触发；" >&2
  echo "  可先 adb shell input keyevent 3 回桌面，或 kill 掉残留的 app_process 再试）" >&2
  exit 1
fi
adb shell rm -f "$remote" >/dev/null 2>&1

python3 -I - "$local" "${1:-}" <<'PY'
import re, sys, xml.etree.ElementTree as ET
path, flt = sys.argv[1], sys.argv[2].lower()
rows = []
for n in ET.parse(path).getroot().iter('node'):
    a = n.attrib
    txt = a.get('text') or a.get('content-desc') or ''
    if a.get('clickable') != 'true' and not txt:
        continue
    m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]', a.get('bounds', ''))
    if not m:
        continue
    x1, y1, x2, y2 = map(int, m.groups())
    if x2 <= x1 or y2 <= y1:
        continue
    rid = a.get('resource-id', '')
    if flt and flt not in (txt + ' ' + rid).lower():
        continue
    label = txt or rid.split('/')[-1] or a.get('class', '').split('.')[-1]
    rows.append(((x1 + x2) // 2, (y1 + y2) // 2, a.get('clickable') == 'true', label, (x1, y1, x2, y2)))
for x, y, c, label, b in rows:
    print("tap %5d %5d  %s  %-44s %s" % (x, y, 'C' if c else ' ', label[:44], b))
print("\n共 %d 项。C = clickable。坐标就是 input tap 的坐标，别从截图上目测。" % len(rows), file=sys.stderr)
PY
echo "XML: $local（用完删掉）" >&2
