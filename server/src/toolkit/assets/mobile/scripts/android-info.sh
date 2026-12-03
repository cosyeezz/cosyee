#!/usr/bin/env bash
# 打印已连接安卓手机的状态：机型、网络与出口 IP、VPN、SIM/运营商/漫游、号码、时区。
set -uo pipefail
export PATH="/opt/homebrew/bin:$PATH"

[[ "$(adb get-state 2>/dev/null)" == "device" ]] || { echo "没有处于 device 状态的设备：" >&2; adb devices -l >&2; exit 1; }
sh() { adb shell "$@" 2>/dev/null | tr -d '\r'; }

echo "=== 设备"
printf '  %-10s %s\n' 机型 "$(sh getprop ro.product.model)" 安卓 "$(sh getprop ro.build.version.release)" \
  序列号 "$(adb get-serialno | tr -d '\r')" 时区 "$(sh getprop persist.sys.timezone)" 语言 "$(sh getprop persist.sys.locale)"

echo "=== 网络"
ifaces=$(sh ip -o addr | grep -v ' lo ' | awk '{printf "  %-8s %s\n", $2, $4}')
if [[ -n "$ifaces" ]]; then echo "$ifaces"; else echo "  无网络接口（Wi-Fi 与移动数据都没连上，出口 IP 查不到）"; fi
ssid=$(adb shell dumpsys connectivity 2>/dev/null | grep -o 'SSID: "[^"]*"' | head -1)
[[ -n "$ssid" ]] && echo "  Wi-Fi  $ssid"
echo "  http_proxy(全局设置)  $(sh settings get global http_proxy)"
vpn_uid=$(adb shell dumpsys connectivity 2>/dev/null | grep -o 'EstablishingAppUid: [0-9]*' | head -1 | awk '{print $2}')
if [[ -n "$vpn_uid" ]]; then
  echo "  VPN 应用  $(sh pm list packages -U | grep "uid:$vpn_uid\$" | sed 's/package://') (uid $vpn_uid)"
  echo "  always-on / lockdown  $(sh settings get secure always_on_vpn_app) / $(sh settings get secure always_on_vpn_lockdown)"
else
  echo "  VPN 应用  无"
fi

echo "=== 出口 IP（从手机内部请求，手机无 curl，用 toybox nc）"
adb shell 'printf "GET /json HTTP/1.0\r\nHost: ipinfo.io\r\nUser-Agent: curl/8\r\n\r\n" | toybox nc -w 8 ipinfo.io 80' 2>/dev/null \
  | sed -n '/^{/,/^}/p' | sed 's/^/  /' || echo "  查询失败（无网络或代理不通）"

echo "=== SIM / 运营商（VPN 改不了这些，App 能直接读到）"
printf '  %-14s %s\n' \
  当前网络 "$(sh getprop gsm.operator.numeric) ($(sh getprop gsm.operator.alpha), 国家 $(sh getprop gsm.operator.iso-country))" \
  SIM归属 "$(sh getprop gsm.sim.operator.numeric) ($(sh getprop gsm.sim.operator.alpha), 国家 $(sh getprop gsm.sim.operator.iso-country))" \
  漫游 "$(sh getprop gsm.operator.isroaming)" \
  SIM状态 "$(sh getprop gsm.sim.state)"
echo "  号码记录（number 字段常只有国家码，SIM 里多数不写完整号码）:"
adb shell content query --uri content://telephony/siminfo --projection _id:display_name:carrier_name:number 2>/dev/null | tr -d '\r' | sed 's/^/    /'
