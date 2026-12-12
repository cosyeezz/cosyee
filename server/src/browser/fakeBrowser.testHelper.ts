import fs from 'node:fs';

// Windows 不能直接 spawn 测试用的 sh 假程序，仅替换启动假程序的这一处，保留真实参数和环境。
export function useFakeBrowser(wrapper: string, sh: string | null): void {
  if (process.platform !== 'win32' || !sh) return;
  const file = wrapper + '.mjs';
  const source = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, source.replace('run(bin, params,', `run(${JSON.stringify(sh)}, [bin, ...params],`));
}
