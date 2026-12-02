#!/usr/bin/env bash
# release.yml 的发布步骤：把构建好的各端产物发成 Release，并刷新 client-latest 里对应端的更新清单。
# 产物在 art/<端>/ 下；环境变量由 release.yml 的 publish job 传入（MODE、<端>_RESULT / _VERSION / _TAG、GH_TOKEN）。
set -euo pipefail

declare -A NAME=([windows]=Windows [macos]=macOS [android]=Android)
declare -A TARGET=([windows]=windows [macos]=darwin [android]=android)
declare -A ROW=(
  [windows]='| Windows | `*_windows_x64_setup.exe`（安装版）或 `*_windows_x64_portable.exe`（免安装，需系统自带 WebView2） |'
  [macos]='| macOS | `*_macos_universal.dmg`。未经 Apple 公证，拖进「应用程序」后在终端执行一次 `xattr -cr /Applications/Cosyee.app` |'
  [android]='| Android | `*_android_arm64.apk` |'
)
REPO="$GITHUB_REPOSITORY"

upload_manifest() {   # $1 = 清单文件
  if gh release view client-latest --repo "$REPO" >/dev/null 2>&1; then
    gh release upload client-latest "$1" --clobber --repo "$REPO"
  else
    gh release create client-latest "$1" --repo "$REPO" --target "$GITHUB_SHA" \
      --title "Cosyee 客户端更新清单" \
      --notes "各端客户端自动更新读取的清单（一端一份），由 release 流水线覆盖更新，不要手动删除。" \
      --prerelease --latest=false
  fi
}

notes() {   # $@ = 端
  echo '## 下载'
  echo
  echo '| 平台 | 文件 |'
  echo '| --- | --- |'
  for p in "$@"; do echo "${ROW[$p]}"; done
  echo
  echo '客户端只是外壳：打开后添加服务端地址（Tailscale IP 或机器名，端口默认 7878）。'
}

manifest() {   # $1 = 端 $2 = 版本 $3 = 标签 $4 = 产物目录
  node client/scripts/release.mjs manifest --platform "$1" --version "$2" --tag "$3" \
    --repo "$REPO" --dir "$4" --out "latest-${TARGET[$1]}.json"
}

ls -R art
ok=()
failed=()
for p in windows macos android; do
  r="${p^^}_RESULT"
  case "${!r:-skipped}" in
    success) ok+=("$p") ;;
    skipped) ;;
    *) failed+=("$p") ;;
  esac
done

if [[ "$MODE" == full ]]; then
  # 推 v* 标签的全端合并发版：三端都成功才发
  if (( ${#failed[@]} )); then echo "::error::构建失败：${failed[*]}，不发布"; exit 1; fi
  TAG="$GITHUB_REF_NAME"
  V="$WINDOWS_VERSION"
  mkdir -p out
  cp art/*/* out/
  for p in windows macos android; do manifest "$p" "$V" "$TAG" out; done
  # 0.1.47 及以前的客户端只认 releases/latest/download/latest.json：合并成一份放进这个 Release
  TAG="$TAG" node -e '
    const fs = require("node:fs");
    const ms = ["windows", "darwin", "android"].map((t) => JSON.parse(fs.readFileSync(`latest-${t}.json`, "utf8")));
    const m = { version: ms[0].version, notes: `Cosyee ${process.env.TAG}`, pub_date: ms[0].pub_date,
                platforms: Object.assign({}, ...ms.map((x) => x.platforms)) };
    fs.writeFileSync("out/latest.json", JSON.stringify(m, null, 2) + "\n");
  '
  cat out/latest.json
  rm -f out/*.sig
  notes windows macos android > notes.md
  gh release create "$TAG" out/* --repo "$REPO" --title "Cosyee $TAG" --notes-file notes.md --latest
  for p in windows macos android; do upload_manifest "latest-${TARGET[$p]}.json"; done
  echo "- 已发布 [${TAG}](https://github.com/${REPO}/releases/tag/${TAG})（全端）" >> "$GITHUB_STEP_SUMMARY"
  exit 0
fi

# 分端发版：成功的端各发各的，失败的端不影响其它端，最后再整体报错
for p in "${ok[@]}"; do
  vv="${p^^}_VERSION"; tt="${p^^}_TAG"
  V="${!vv}"; TAG="${!tt}"
  manifest "$p" "$V" "$TAG" "art/$p"
  notes "$p" > notes.md
  files=()
  for f in "art/$p"/*; do [[ "$f" == *.sig ]] || files+=("$f"); done
  gh release create "$TAG" "${files[@]}" --repo "$REPO" --target "$GITHUB_SHA" \
    --title "Cosyee ${NAME[$p]} $V" --notes-file notes.md --latest=false
  upload_manifest "latest-${TARGET[$p]}.json"
  echo "- 已发布 [${TAG}](https://github.com/${REPO}/releases/tag/${TAG})" >> "$GITHUB_STEP_SUMMARY"
done
if (( ${#failed[@]} )); then echo "::error::以下端构建失败、未发布：${failed[*]}"; exit 1; fi
