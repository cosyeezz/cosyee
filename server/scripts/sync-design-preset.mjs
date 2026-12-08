import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../..');
const source = path.join(root, 'design');
const preset = path.join(root, 'server/src/uiDesign/assets/spec/presets/cosyee');
const designs = fs.readdirSync(path.join(source, 'designs')).filter(name => name.endsWith('.json'));
fs.mkdirSync(path.join(preset, 'designs'), { recursive: true });

const changes = [];
for (const file of ['ui-spec.json', 'active.json', ...designs.map(name => path.join('designs', name))]) {
  const data = fs.readFileSync(path.join(source, file));
  const target = path.join(preset, file);
  if (fs.existsSync(target) && data.equals(fs.readFileSync(target))) continue;
  fs.writeFileSync(target, data);
  changes.push(`写入 ${file}`);
}
for (const name of fs.readdirSync(path.join(preset, 'designs'))) {
  if (!name.endsWith('.json') || designs.includes(name)) continue;
  fs.unlinkSync(path.join(preset, 'designs', name));
  changes.push(`删除 designs/${name}`);
}
console.log(changes.join('\n') || '预设已同步，无改动');
