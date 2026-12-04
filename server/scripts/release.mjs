#!/usr/bin/env node
// 服务端包发版辅助脚本（.github/workflows/server-dist.yml 调用，也可本地预览），规则与客户端分端发版一致：
//
//   node server/scripts/release.mjs plan [--force true] [--github-output <file>]
//     - 以「server-v*」和全端合并发版的「v*」标签里版本号最大的那个为基线；
//     - 基线之后服务端相关文件有改动才发（见 touches()），--force true 不看改动强制发；
//     - 新版本号 = 基线补丁号 + 1，标签 server-vX.Y.Z（打在源码提交上，server-dist 分支只放打包产物）。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { baseline } from '../../client/scripts/release.mjs';

export const PLATFORM = 'server';

/** 哪些路径的改动算「服务端包有改动」：服务端、共享协议、打进包里的前端，以及依赖清单。.md 说明不算。 */
export function touches(file) {
  if (file.endsWith('.md')) return false;
  return (
    file.startsWith('server/') ||
    file.startsWith('shared/') ||
    file.startsWith('web/') ||
    file === 'package.json' ||
    file === 'package-lock.json'
  );
}

export function plan({ force = false, tags, changedSince }) {
  const base = baseline(PLATFORM, tags);
  const files = base ? changedSince(base.tag) : null;
  const hits = files ? files.filter(touches) : [];
  const build = force || !base || hits.length > 0;
  const version = base ? [base.v[0], base.v[1], base.v[2] + 1].join('.') : '0.1.0';
  const reason = force
    ? '手动强制'
    : !base
      ? '没有历史标签'
      : hits.length
        ? `${base.tag} 之后改了 ${hits.length} 个文件，如 ${hits.slice(0, 3).join('、')}`
        : `${base.tag} 之后没有改动`;
  return { build, version, tag: `${PLATFORM}-v${version}`, base: base?.tag ?? null, reason };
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

function cmdPlan(args) {
  const tags = git('tag', '--list').split('\n').filter(Boolean);
  const changedSince = (ref) => git('diff', '--name-only', ref, 'HEAD').split('\n').filter(Boolean);
  const r = plan({ force: args.force === 'true', tags, changedSince });
  console.log(`${r.build ? '发  ' : '跳过'} 服务端 ${r.build ? r.tag : ''}  ${r.reason}`);
  const lines = [`build=${r.build}`, `version=${r.version}`, `tag=${r.tag}`];
  if (args['github-output']) fs.appendFileSync(args['github-output'], lines.join('\n') + '\n');
  else console.log(lines.join('\n'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2));
  if (args._[0] === 'plan') cmdPlan(args);
  else {
    console.error('用法：release.mjs plan [--force true] [--github-output <file>]（见文件头）');
    process.exit(2);
  }
}
