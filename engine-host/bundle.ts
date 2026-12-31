import { build, type Metafile } from 'esbuild';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isBuiltin } from 'node:module';
import {
  HOST_BUNDLE_ALLOWED_BUILTINS,
  HOST_BUNDLE_ALLOWED_ENGINE_DIRS,
  HOST_BUNDLE_ALLOWED_ENGINE_FILES,
  HOST_BUNDLE_ALLOWED_PACKAGES,
  HOST_BUNDLE_ALLOWED_SERVER_FILES,
} from './allowlist.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(here);

const allowedEngineFiles = new Set<string>(HOST_BUNDLE_ALLOWED_ENGINE_FILES);
const allowedServerFiles = new Set<string>(HOST_BUNDLE_ALLOWED_SERVER_FILES);
const allowedBuiltins = new Set<string>(HOST_BUNDLE_ALLOWED_BUILTINS);
const allowedBundledPackages = new Set<string>(HOST_BUNDLE_ALLOWED_PACKAGES.bundled);
const allowedOptionalExternals = new Set<string>(HOST_BUNDLE_ALLOWED_PACKAGES.optionalExternal);
const allowedAllPackages = new Set<string>([
  ...HOST_BUNDLE_ALLOWED_PACKAGES.bundled,
  ...HOST_BUNDLE_ALLOWED_PACKAGES.optionalExternal,
]);

function normalizePath(name: string): string {
  return name.replaceAll('\\', '/');
}

function extractNodeModulePackage(normalized: string): string | null {
  const marker = 'node_modules/';
  const idx = normalized.lastIndexOf(marker);
  if (idx === -1) return null;
  const rest = normalized.slice(idx + marker.length);
  const parts = rest.split('/');
  if (!parts[0]) return null;
  if (parts[0].startsWith('@') && parts[1]) return `${parts[0]}/${parts[1]}`;
  return parts[0];
}

function stripNodePrefix(name: string): string {
  return name.startsWith('node:') ? name.slice(5) : name;
}

function isAllowedEnginePath(name: string): boolean {
  if (HOST_BUNDLE_ALLOWED_ENGINE_DIRS.some(prefix => name.startsWith(prefix))) return true;
  return allowedEngineFiles.has(name);
}

export interface DependenciesOptions {
  /**
   * 仅供测试（使用临时假驱动文件时）放行测试驱动路径，生产构建 `build.ts` 不会传入。
   */
  testOnlyExtraAllowedFiles?: readonly string[];
}

export function dependencies(meta: Metafile, options?: DependenciesOptions) {
  const names = new Set<string>();
  const importersOf = new Map<string, Set<string>>();
  const recordImporter = (target: string, importer: string) => {
    let set = importersOf.get(target);
    if (!set) {
      set = new Set();
      importersOf.set(target, set);
    }
    set.add(importer);
  };

  for (const [inputName, file] of Object.entries(meta.inputs)) {
    const normInput = normalizePath(inputName);
    names.add(normInput);
    for (const dep of file.imports) {
      const normDep = normalizePath(dep.path);
      names.add(normDep);
      recordImporter(normDep, normInput);
      if (dep.external && !isBuiltin(dep.path) && !allowedOptionalExternals.has(dep.path))
        throw Error(`引擎宿主缺少依赖 ${dep.path}（引入方: ${normInput}）`);
    }
  }
  for (const [outputName, file] of Object.entries(meta.outputs)) {
    const normOut = normalizePath(outputName);
    for (const dep of file.imports) {
      const normDep = normalizePath(dep.path);
      names.add(normDep);
      recordImporter(normDep, normOut);
      if (dep.external && !isBuiltin(dep.path) && !allowedOptionalExternals.has(dep.path))
        throw Error(`引擎宿主缺少依赖 ${dep.path}（引入方: ${normOut}）`);
    }
  }

  const extraAllowed = new Set((options?.testOnlyExtraAllowedFiles ?? []).map(normalizePath));
  const manifest = [...names].sort();

  const describeImporters = (target: string): string => {
    const importers = [...(importersOf.get(target) ?? [])].sort();
    return importers.length > 0 ? importers.join(', ') : '入口';
  };

  for (const name of manifest) {
    if (name === '<stdin>') continue;
    if (extraAllowed.has(name)) continue;
    if (name.startsWith('engine-host/')) continue;
    if (name.startsWith('shared/src/')) continue;

    if (name.startsWith('server/src/engine/')) {
      if (!isAllowedEnginePath(name)) {
        throw Error(`引擎宿主越界依赖 ${name}（该引擎子目录/存储文件禁止打进宿主包，引入方: ${describeImporters(name)}）`);
      }
      continue;
    }

    if (isBuiltin(name)) {
      if (!allowedBuiltins.has(stripNodePrefix(name))) {
        throw Error(`引擎宿主越界依赖 ${name}（引入方: ${describeImporters(name)}）`);
      }
      continue;
    }

    const pkg = extractNodeModulePackage(name);
    if (pkg) {
      if (!allowedBundledPackages.has(pkg)) {
        throw Error(`引擎宿主越界依赖 ${name}（包 ${pkg} 不在打进包白名单，引入方: ${describeImporters(name)}）`);
      }
      continue;
    }

    if (allowedOptionalExternals.has(name)) continue;

    if (name.startsWith('server/src/')) {
      if (!allowedServerFiles.has(name)) {
        throw Error(`引擎宿主越界依赖 ${name}（不在 allowlist.ts 白名单，引入方: ${describeImporters(name)}）`);
      }
      continue;
    }

    throw Error(`引擎宿主越界依赖 ${name}（不在白名单，引入方: ${describeImporters(name)}）`);
  }
  return manifest;
}

/** 核对白名单中已不再被真实打包使用的条目（供测试断言只减不增） */
export function unusedAllowlistEntries(manifest: readonly string[]): {
  engineFiles: string[];
  serverFiles: string[];
  builtins: string[];
  packages: string[];
} {
  const usedEngineFiles = new Set<string>();
  const usedServerFiles = new Set<string>();
  const usedBuiltins = new Set<string>();
  const usedPackages = new Set<string>();

  for (const raw of manifest) {
    const name = normalizePath(raw);
    if (isBuiltin(name)) {
      usedBuiltins.add(stripNodePrefix(name));
      continue;
    }
    const pkg = extractNodeModulePackage(name);
    if (pkg) {
      usedPackages.add(pkg);
      continue;
    }
    if (allowedAllPackages.has(name)) {
      usedPackages.add(name);
      continue;
    }
    if (allowedEngineFiles.has(name)) {
      usedEngineFiles.add(name);
      continue;
    }
    if (name.startsWith('server/src/') && !name.startsWith('server/src/engine/')) {
      usedServerFiles.add(name);
    }
  }

  return {
    engineFiles: HOST_BUNDLE_ALLOWED_ENGINE_FILES.filter(f => !usedEngineFiles.has(f)),
    serverFiles: HOST_BUNDLE_ALLOWED_SERVER_FILES.filter(f => !usedServerFiles.has(f)),
    builtins: HOST_BUNDLE_ALLOWED_BUILTINS.filter(b => !usedBuiltins.has(b)),
    packages: [
      ...HOST_BUNDLE_ALLOWED_PACKAGES.bundled,
      ...HOST_BUNDLE_ALLOWED_PACKAGES.optionalExternal,
    ].filter(p => !usedPackages.has(p)),
  };
}

/**
 * Each module exports createDriver(ctx), or pass a module path exporting a
 * `drivers` map (engine type -> factory). Pass the transport module as a
 * build-time dependency.
 */
export async function bundleHost(out: string, transport: string, drivers: Record<string, string> | string) {
  const quote = (path: string) => JSON.stringify(resolve(path));
  const banner = { js: "import { createRequire as __cosyeeCreateRequire } from 'node:module'; const require = __cosyeeCreateRequire(import.meta.url);" };
  const external = [...HOST_BUNDLE_ALLOWED_PACKAGES.optionalExternal];
  const entry = typeof drivers === 'string'
    ? [
        'import { serve } from "./host.ts"',
        'import * as transport from ' + quote(transport),
        'import { drivers as driverFactories } from ' + quote(drivers),
        'serve(transport, new Map(Object.entries(driverFactories)))',
      ].join('\n')
    : (() => {
        const modules = Object.entries(drivers);
        return [
          'import { serve } from "./host.ts"',
          'import * as transport from ' + quote(transport),
          ...modules.map(([, path], i) => 'import { createDriver as driver' + i + ' } from ' + quote(path)),
          'serve(transport, new Map([' + modules.map(([type], i) => '[' + JSON.stringify(type) + ',driver' + i + ']').join(',') + ']))',
        ].join('\n');
      })();
  const result = await build({
    absWorkingDir: repoRoot, stdin: { contents: entry, resolveDir: here },
    // The VM host must never load the local Windows runtime or its Koffi binding.
    define: { __LOCAL_PIPE_COMPAT__: 'false' },
    plugins: [{ name: 'exclude-local-windows-pipe', setup(builder) {
      builder.onLoad({ filter: /[\\/]adapters[\\/]acp[\\/]localPipe\.ts$/ }, () => ({
        contents: 'export function localPipe() { throw Error("Local pipe unavailable in VM host"); }',
      }));
    } }],
    bundle: true, platform: 'node', format: 'esm', target: 'node24', write: false,
    metafile: true, logLevel: 'silent', external,
    banner,
  });
  const browserGuest = await build({
    absWorkingDir: repoRoot, entryPoints: [join(here, 'browser-guest.ts')],
    bundle: true, platform: 'node', format: 'esm', target: 'node24', write: false,
    metafile: true, logLevel: 'silent', external,
    banner,
  });
  // 生产构建（drivers 为模块路径字符串）不传任何额外放行路径；仅测试传入假驱动映射时放行该测试驱动文件
  const hostDeps = typeof drivers === 'string'
    ? dependencies(result.metafile)
    : dependencies(result.metafile, {
        testOnlyExtraAllowedFiles: Object.values(drivers).map(p => normalizePath(relative(repoRoot, resolve(p)))),
      });
  const manifest = [
    ...new Set([
      ...hostDeps,
      ...dependencies(browserGuest.metafile),
    ]),
  ].sort();
  await mkdir(out, { recursive: true });
  await writeFile(join(out, 'host.mjs'), result.outputFiles[0].contents);
  await writeFile(join(out, 'browser-guest.mjs'), browserGuest.outputFiles[0].contents);
  await writeFile(join(out, 'dependencies.json'), JSON.stringify(manifest, null, 2));
  for (const file of ['sandbox.py', 'guard.py', 'wrapper.py', 'account_store.py', 'account-auth.json'])
    await copyFile(join(here, file), join(out, file));
  return manifest;
}
