import { build, type Metafile } from 'esbuild';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isBuiltin } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));

export function dependencies(meta: Metafile) {
  const names = new Set(Object.keys(meta.inputs));
  for (const file of [...Object.values(meta.inputs), ...Object.values(meta.outputs)]) {
    for (const dep of file.imports) {
      names.add(dep.path);
      if (dep.external && !isBuiltin(dep.path) && !['bufferutil', 'utf-8-validate'].includes(dep.path))
        throw Error('引擎宿主缺少依赖 ' + dep.path);
    }
  }
  const manifest = [...names].map(name => name.replaceAll('\\', '/')).sort();
  for (const name of manifest) {
    if (/(^|\/)(claude\/manager|delegate\/jobs|workspaces|sessions|node:sqlite|sqlite)([./?#]|$)|server\/src\/proxy\//i.test(name))
      throw Error('引擎宿主越界依赖 ' + name);
  }
  return manifest;
}

/**
 * Each module exports createDriver(ctx), or pass a module path exporting a
 * `drivers` map (engine type -> factory). Pass the transport module as a
 * build-time dependency.
 */
export async function bundleHost(out: string, transport: string, drivers: Record<string, string> | string) {
  const quote = (path: string) => JSON.stringify(resolve(path));
  const banner = { js: "import { createRequire as __cosyeeCreateRequire } from 'node:module'; const require = __cosyeeCreateRequire(import.meta.url);" };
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
    absWorkingDir: dirname(here), stdin: { contents: entry, resolveDir: here },
    bundle: true, platform: 'node', format: 'esm', target: 'node24', write: false,
    metafile: true, logLevel: 'silent', external: ['bufferutil', 'utf-8-validate'],
    banner,
  });
  const browserGuest = await build({
    absWorkingDir: dirname(here), entryPoints: [join(here, 'browser-guest.ts')],
    bundle: true, platform: 'node', format: 'esm', target: 'node24', write: false,
    metafile: true, logLevel: 'silent', external: ['bufferutil', 'utf-8-validate'],
    banner,
  });
  const manifest = [...new Set([...dependencies(result.metafile), ...dependencies(browserGuest.metafile)])].sort();
  await mkdir(out, { recursive: true });
  await writeFile(join(out, 'host.mjs'), result.outputFiles[0].contents);
  await writeFile(join(out, 'browser-guest.mjs'), browserGuest.outputFiles[0].contents);
  await writeFile(join(out, 'dependencies.json'), JSON.stringify(manifest, null, 2));
  for (const file of ['sandbox.py', 'guard.py', 'wrapper.py'])
    await copyFile(join(here, file), join(out, file));
  return manifest;
}
