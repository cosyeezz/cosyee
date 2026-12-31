import { link, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { DriverStart } from '../contract.js';
import { buildSessionSpec } from '../spec.js';
import { systemText, textContent } from './acp/resources.js';
import { expand, instructions } from './codex/common/resources.js';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), 'skill-test-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

function start(engine: string): DriverStart {
  const account = { accountId: 'a', machine: 'local', type: engine };
  return {
    sessionId: 's', cwd: dir, systemPrompt: 'base', account: { accountId: 'a', home: dir, env: {} },
    spec: buildSessionSpec({ engine, account, mode: 'chat', cwd: dir }),
    resources: { revision: '', tools: {}, mcp: [],
      cosyeeTools: [{ name: 'Skill', description: '', inputSchema: {}, category: 'other' }],
      skills: [
        { name: 'demo', id: 'demo', dir, source: 'user', mode: 'on', description: 'demo description' },
        { name: 'manual', id: 'manual', dir, source: 'user', mode: 'user-invocable-only' },
      ] },
  };
}

it.each([
  ['pi', systemText, 'Skill'], ['codebuddy', systemText, 'mcp__cosyee__Skill'],
  ['agy', instructions, 'mcp_cosyee_Skill'], ['codex', instructions, 'mcp__cosyee__Skill'],
] as const)('%s lists only enabled skills and names the available tool', (engine, prompt, name) => {
  const s = start(engine);
  expect(prompt(s)).toContain(`调用 ${name} 工具`);
  expect(prompt(s)).toContain('demo description');
  expect(prompt(s)).not.toMatch(/manual|SKILL\.md|skill-test-/);
  s.resources.tools = { only: ['Read'] };
  expect(prompt(s)).not.toContain('调用');
  s.resources.tools = {};
  s.resources.cosyeeTools = [];
  expect(prompt(s)).not.toMatch(/调用|SKILL\.md|skill-test-/);
});

for (const engine of ['codebuddy', 'codex']) {
  async function send(text = '/manual arg') {
    const s = start(engine);
    const content = [{ type: 'text' as const, text }];
    if (engine === 'codebuddy') return textContent([{ messageId: '1', source: 'user', content }], s.resources);
    return (await expand(s, content)).map(b => b.type === 'text' ? b.text : '').join('\n');
  }

  it(`${engine} renders only the body, binds resources and preserves the request`, async () => {
    const file = path.join(dir, 'SKILL.md');
    await writeFile(file, '---\r\ndescription: references/hidden.md\r\n---\r\nplain');
    const plain = await send();
    expect(plain).toContain('Skill: manual\n\nplain');
    expect(plain).not.toMatch(/directory|hidden|skill-test-/);
    expect(plain.endsWith('/manual arg')).toBe(true);
    expect(await send('/missing')).toBe('/missing');
    await writeFile(file, '${SKILL_DIR}/a ${CLAUDE_SKILL_DIR}/b references/info.md');
    const root = dir.replaceAll('\\', '/');
    expect(await send()).toContain(`Base directory for this skill: ${root}\n\n${root}/a ${root}/b references/info.md`);
    await writeFile(file, 'a'.repeat(100_001));
    expect(await send()).toContain('Skill unavailable: manual');
    await writeFile(file, 'b'.repeat(1024 * 1024 + 1));
    await expect(send()).rejects.toThrow();
  });

  it(`${engine} rejects linked documents`, async () => {
    const other = path.join(dir, 'other');
    await writeFile(other, 'private');
    await link(other, path.join(dir, 'SKILL.md'));
    await expect(send()).rejects.toThrow();
  });
}
