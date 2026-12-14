import path from 'node:path';
import { configDefaults, defineWorkspace } from 'vitest/config';

// 无独立配置的子包会向上找到工作区，Vitest 2 按启动目录解析相对路径。
const packages = ['shared', 'chrome-extension'];
const cwd = path.basename(process.cwd());
const local = packages.includes(cwd);

export default defineWorkspace([
  ...(local ? [] : ['server/vitest.config.ts', 'web/vite.config.ts']),
  ...(local ? [cwd] : packages).map(name => ({
    test: {
      name,
      root: local ? '.' : `./${name}`,
      exclude: [...configDefaults.exclude, '**/.tmp/**', '**/tmp/**'],
    },
  })),
]);
