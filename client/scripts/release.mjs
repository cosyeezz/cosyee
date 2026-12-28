#!/usr/bin/env node
// 客户端分端发版辅助脚本（.github/workflows/release.yml 调用，也可本地预览）。
//
//   node client/scripts/release.mjs plan [--event tag|dispatch] [--tag v0.1.48] [--platforms auto|all|windows,android]
//                                        [--publish true|false] [--run 12] [--github-output <file>]
//     决定这次要发哪几个端、各自的版本号。规则：
//       - 每端以「<端>-v*」和全端合并发版的「v*」标签里版本号最大的那个为基线；
//       - auto 按基线后改动判断；显式指定时只发所选端，不看改动；
//       - 新版本号 = 基线补丁号 + 1；只构建不发布时再加 -dev.<run>；
//       - --event tag（推 v* 标签）= 全端合并发版，版本号就是标签。
//
//   node client/scripts/release.mjs manifest --platform windows --version 0.1.49 --tag windows-v0.1.49
//                                            --dir out --repo owner/name --out latest-windows.json
//     生成该端的自动更新清单（tauri-plugin-updater 静态 JSON 格式，外加 release_url）。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PLATFORMS = ['windows', 'macos', 'android'];
/** tauri-plugin-updater 的 {{target}}，也是 client-latest 里清单文件名的后缀 */
export const UPDATER_TARGET = { windows: 'windows', macos: 'darwin', android: 'android' };
export const PLATFORM_NAME = { windows: 'Windows', macos: 'macOS', android: 'Android' };

/** 哪些路径的改动算「该端有改动」。client/scripts 是发版脚本，client/ 下的 .md 是说明，都不算。 */
export function touches(platform, file) {
  if (file.endsWith('.md')) return false;
  if (file.startsWith('client/scripts/')) return false;
  if (platform === 'android') return file.startsWith('client/') || file.startsWith('tailnet/');
  return file.startsWith('client/') && !file.startsWith('client/android/');
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

export function parseVersion(v) {
  const m = SEMVER.exec(v);
  return m ? m.slice(1, 4).map(Number) : null;
}

function cmp(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/** 在标签列表里找某端的基线：<端>-vX.Y.Z 与 vX.Y.Z 中版本最大者（同版本优先端标签）。 */
export function baseline(platform, tags) {
  let best = null;
  for (const tag of tags) {
    let v = null;
    let own = false;
    if (tag.startsWith(`${platform}-v`)) {
      v = parseVersion(tag.slice(platform.length + 2));
      own = true;
    } else if (/^v\d/.test(tag)) {
      v = parseVersion(tag.slice(1));
    }
    if (!v) continue;
    if (!best || cmp(v, best.v) > 0 || (cmp(v, best.v) === 0 && own && !best.own)) best = { tag, v, own };
  }
  return best;
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) out[a.slice(2)] = argv[++i];
    else out._.push(a);
  }
  return out;
}

export function plan({ event = 'dispatch', tag = '', platforms = 'auto', publish = 'true', run = '0', tags, changedSince }) {
  const result = { mode: event === 'tag' ? 'full' : 'split', publish: publish !== 'false', platforms: {} };
  if (result.mode === 'full') {
    const v = parseVersion(tag.replace(/^v/, ''));
    if (!v) throw new Error(`标签 ${tag} 不是 vX.Y.Z`);
    for (const p of PLATFORMS) {
      result.platforms[p] = { build: true, version: v.join('.'), tag, reason: '全端合并发版' };
    }
    return result;
  }
  const mode = platforms?.trim() || 'auto';
  const selected = mode === 'auto' ? null : new Set(
    mode === 'all' ? PLATFORMS : mode.split(',').map((s) => s.trim()),
  );
  for (const p of selected ?? []) if (!PLATFORMS.includes(p)) throw new Error(`未知的端：${p}（可选 ${PLATFORMS.join(', ')}）`);
  for (const p of PLATFORMS) {
    const base = baseline(p, tags);
    const files = !selected && base ? changedSince(base.tag) : null;
    const hits = files ? files.filter((f) => touches(p, f)) : [];
    const changed = !base || hits.length > 0;
    const build = selected ? selected.has(p) : changed;
    const next = base ? [base.v[0], base.v[1], base.v[2] + 1].join('.') : '0.1.0';
    const version = result.publish ? next : `${next}-dev.${run}`;
    const reason = selected
      ? (build ? '手动指定' : '未选中该端')
      : !base
        ? '没有历史标签'
        : hits.length
          ? `${base.tag} 之后改了 ${hits.length} 个文件，如 ${hits.slice(0, 3).join('、')}`
          : `${base.tag} 之后没有改动`;
    result.platforms[p] = { build, version, tag: `${p}-v${version}`, base: base?.tag ?? null, reason };
  }
  return result;
}

function cmdPlan(args) {
  const tags = git('tag', '--list').split('\n').filter(Boolean);
  const changedSince = (ref) => git('diff', '--name-only', ref, 'HEAD').split('\n').filter(Boolean);
  const result = plan({ ...args, tags, changedSince });
  const lines = [`mode=${result.mode}`, `publish=${result.publish}`];
  for (const [p, info] of Object.entries(result.platforms)) {
    lines.push(`${p}_build=${info.build}`, `${p}_version=${info.version}`, `${p}_tag=${info.tag}`);
    console.log(`${info.build ? '发  ' : '跳过'} ${PLATFORM_NAME[p].padEnd(8)} ${info.build ? info.tag : ''}  ${info.reason}`);
  }
  lines.push(`any=${Object.values(result.platforms).some((i) => i.build)}`);
  if (args['github-output']) fs.appendFileSync(args['github-output'], lines.join('\n') + '\n');
  else console.log(lines.join('\n'));
}

/** 产物文件名（与 release.yml 的「整理产物」一致）。 */
export function assetNames(platform, version) {
  const b = `Cosyee_${version}`;
  if (platform === 'windows') return { update: `${b}_windows_x64_setup.exe`, sig: `${b}_windows_x64_setup.exe.sig` };
  if (platform === 'macos') return { update: `${b}_macos_universal.app.tar.gz`, sig: `${b}_macos_universal.app.tar.gz.sig` };
  return { update: `${b}_android_arm64.apk`, sig: null };
}

export function manifest({ platform, version, tag, repo, dir, pubDate = new Date().toISOString() }) {
  const base = `https://github.com/${repo}/releases/download/${tag}`;
  const { update, sig } = assetNames(platform, version);
  // Android 不走 updater 插件，只用 url；signature 留空串是因为插件反序列化时每个平台都必须有该字段
  const entry = { signature: sig ? fs.readFileSync(path.join(dir, sig), 'utf8').trim() : '', url: `${base}/${update}` };
  const platforms =
    platform === 'windows'
      ? { 'windows-x86_64': entry }
      : platform === 'macos'
        ? { 'darwin-x86_64': entry, 'darwin-aarch64': entry }
        : { 'android-aarch64': entry };
  return {
    version,
    notes: `Cosyee ${PLATFORM_NAME[platform]} ${version}`,
    pub_date: pubDate,
    release_url: `https://github.com/${repo}/releases/tag/${tag}`,
    platforms,
  };
}

function cmdManifest(args) {
  for (const k of ['platform', 'version', 'tag', 'repo', 'dir', 'out']) if (!args[k]) throw new Error(`缺少 --${k}`);
  const m = manifest(args);
  fs.writeFileSync(args.out, JSON.stringify(m, null, 2) + '\n');
  console.log(fs.readFileSync(args.out, 'utf8'));
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/').replace(/^(?=[A-Za-z]:)/, '/')}`) {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (cmd === 'plan') cmdPlan(args);
  else if (cmd === 'manifest') cmdManifest(args);
  else {
    console.error('用法：release.mjs plan|manifest [...]（见文件头）');
    process.exit(2);
  }
}
