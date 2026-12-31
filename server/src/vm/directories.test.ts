import { mkdir, writeFile } from 'node:fs/promises';
import { join, parse } from 'node:path';
import { expect, it } from 'vitest';
import { validateDirectories } from './directories.js';
import { junction, tempDir } from './testkit.js';

it('限制宿主根、凭据、联接别名、目标穿越、重叠和非布尔权限', async () => {
  const root = await tempDir('vm-grants-');
  const home = join(root.path, 'state');
  const secret = join(home, 'engine-isolated', 'accounts');
  const host = join(root.path, 'state-other');
  const grant = { host, guest: '/data/share', readOnly: false };
  const invalid = { code: 'INVALID_ARGUMENT' };
  try {
    await mkdir(secret, { recursive: true });
    await mkdir(join(host, 'child'), { recursive: true });
    await writeFile(join(root.path, 'file'), 'test');
    expect(await validateDirectories([grant], home)).toEqual([grant]);
    for (const bad of [parse(host).root, home, root.path, secret, join(root.path, 'file'), join(root.path, 'missing')]) {
      await expect(validateDirectories([{ ...grant, host: bad }], home)).rejects.toMatchObject(invalid);
    }
    for (const guest of ['/', '/etc/a', '/home/engine/.claude', '/mnt/c', '/mnt/../home', '/a//b', 'relative']) {
      await expect(validateDirectories([{ ...grant, guest }], home)).rejects.toMatchObject(invalid);
    }
    await expect(validateDirectories([{ ...grant, readOnly: 0 as unknown as boolean }], home)).rejects.toMatchObject(invalid);
    await expect(validateDirectories([grant, { ...grant, host: join(host, 'child'), guest: '/other' }], home)).rejects.toMatchObject(invalid);
    const alias = join(root.path, 'alias');
    const remove = await junction(home, alias);
    try {
      await expect(validateDirectories([{ ...grant, host: join(alias, 'engine-isolated') }], home)).rejects.toMatchObject(invalid);
    } finally { await remove(); }
  } finally { await root.remove(); }
});
