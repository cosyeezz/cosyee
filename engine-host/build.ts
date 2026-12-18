import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bundleHost } from './bundle.ts';

const here = dirname(fileURLToPath(import.meta.url));
const transport = resolve(here, '../server/src/engine/transport/index.ts');
const drivers = resolve(here, 'drivers.ts');

/** Bundle the VM engine host (host.mjs, browser-guest.mjs, dependencies.json and sandbox Python scripts). */
export function buildHost(out: string) {
  return bundleHost(resolve(out), transport, drivers);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const out = resolve(process.argv[2] ?? resolve(here, '../server/dist/engine-host'));
  const manifest = await buildHost(out);
  console.log(`引擎宿主产物: ${out}（依赖清单 ${manifest.length} 项）`);
}
