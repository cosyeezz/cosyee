import path from 'node:path';
import { stat } from 'node:fs/promises';
import type { McpServerSpec } from '@cosyee/shared';
import { fault, type ResourceRequest, type SandboxMount } from '../contract.js';
import type { SkillRoots } from './skills.js';

const slash = (value: string) => value.replaceAll('\\', '/');
const nodePath = /^(?:[a-z]:)?[\\/].*[\\/]node(?:\.exe)?$/i;
const escape = (text: string) => text.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');

export function renderer(r: ResourceRequest, roots: SkillRoots) {
  const paths = r.paths;
  const mounts = new Map<string, SandboxMount>();
  const bin = path.join(roots.pluginDir, 'bin');
  let usesBin = false;
  const mapped = (host: string) => {
    if (!paths) return host;
    // stdio MCP 也可能单独引用插件命令，没有启用的内置 Skill 或提示词。
    if (!usesBin) {
      const local = path.normalize(host);
      usesBin = local === bin || local.startsWith(bin + path.sep);
    }
    const guest = paths.toGuest(host);
    if (!guest.startsWith('/')) throw fault('INVALID_ARGUMENT', '资源路径没有映射到沙箱');
    return guest;
  };
  function mount(host: string) {
    const guest = mapped(host);
    if (paths) {
      const prior = mounts.get(guest);
      if (prior && prior.host !== host) throw fault('CONFLICT', '资源在沙箱中的挂载位置冲突');
      mounts.set(guest, { host, guest, mode: 'ro' });
    }
    return guest;
  }

  // 宿主生成的命令有正反斜杠两种写法，目录可能含空格。避免替换相似目录名前缀。
  const known = [roots.pluginDir, roots.configDir, r.cwd].filter(Boolean).sort((a, b) => b.length - a.length);
  const root = known.map(p => slash(p).split('/').map(escape).join('[/\\\\]')).join('|');
  const absolute = new RegExp(
    '(["\\x27])([a-z]:[/\\\\][^"\\x27\\r\\n]+)\\1'
    + '|(?:' + root + ')(?=$|[/\\\\\\s"\\x27`),，。:])(?:[/\\\\][^\\s"\\x27`),，。:]*)?'
    + '|(?<![\\w])[a-z]:[/\\\\][^\\s"\\x27`),，。:]+', 'gi',
  );
  function text(input: string) {
    if (!paths || !input) return input;
    return input.replace(absolute, (match, quote?: string, quoted?: string) => {
      const value = quoted ?? match;
      if (nodePath.test(value)) return 'node';
      const guest = mapped(path.normalize(value));
      return quote ? quote + guest + quote : guest;
    });
  }
  function server(spec: McpServerSpec): McpServerSpec {
    if (!paths || spec.transport !== 'stdio') return spec;
    const arg = (value: string) => /^[a-z]:[/\\]/i.test(value) || known.some(p => value === p || value.startsWith(p + path.sep))
      ? mapped(value) : text(value);
    return {
      ...spec, command: nodePath.test(spec.command) || spec.command === 'node.exe' ? 'node' : arg(spec.command),
      ...(spec.args && { args: spec.args.map(arg) }),
      ...(spec.env && { env: Object.fromEntries(Object.entries(spec.env).map(([k, v]) => [k, arg(v)])) }),
    };
  }

  async function finish(prompt: string, packs: readonly string[]) {
    if (paths) {
      // 子项按需读取，沙箱预先只读挂载已下载且入口未关的管理包目录。
      for (const pack of packs) {
        const dir = path.join(roots.pluginDir, 'packs', pack);
        if ((await stat(dir).catch(() => null))?.isDirectory()) mount(dir);
      }
      const needsBin = usesBin || [...mounts.values()].some(m => m.host.startsWith(roots.pluginDir + path.sep))
        || slash(prompt).includes(slash(bin) + '/');
      if (needsBin && (await stat(bin).catch(() => null))?.isDirectory()) mount(bin);
    }
    return [...mounts.values()];
  }

  return { text, server, mount, finish };
}
