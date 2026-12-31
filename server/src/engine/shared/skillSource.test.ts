import { expect, it } from 'vitest';
import { renderSkillBlock, renderSkillBody } from './skillMention.js';
import { resolveSkillSource } from './skillSource.js';

it.each(['references/guide.md', '`guide.md`', './data', 'scripts/run.py', 'docs/examples/guide.md'])('keeps the execution directory for %s', ref => {
  expect(renderSkillBody('demo', `Read ${ref}`, 'C:\\skills\\demo')).toBe(
    `Skill: demo\nBase directory for this skill: C:/skills/demo\n\nRead ${ref}`);
});

it('limits both raw and bound instructions, including mixed blocks', () => {
  const body = 'a'.repeat(100_000);
  expect(renderSkillBody('ok', body, '/private')).toBe(`Skill: ok\n\n${body}`);
  const out = renderSkillBlock([
    { name: 'ok', dir: '/private', body: 'keep' },
    { name: 'big', dir: '/private/long/path', body: '${SKILL_DIR}'.repeat(8000) },
  ], 'note');
  expect(out).toContain('Skill: ok\n\nkeep');
  expect(out).toContain('Skill unavailable: big');
  expect(out).not.toMatch(/private|Skill: big/);
});

it('binds adjacent and repeated directory references literally, without interpreting other variables', () => {
  const root = "C:\\中文 目录\\$&-$`-$'-$$-$1";
  const raw = '${SKILL_DIR}${CLAUDE_SKILL_DIR}\n${SKILL_DIR}/ref ${OTHER} $SKILL_DIR ${CLAUDE_SKILL_DIR_SUFFIX}';
  expect(resolveSkillSource(raw, root)).toBe(root + root + '\n' + root + '/ref ${OTHER} $SKILL_DIR ${CLAUDE_SKILL_DIR_SUFFIX}');
});

it('does not rebind directory text when a loaded document passes through legacy mention rendering', () => {
  const dir = '/guest/${SKILL_DIR}/$&/${CLAUDE_SKILL_DIR}';
  const raw = '${CLAUDE_SKILL_DIR}/ref ${SKILL_DIR}/run';
  const resolved = resolveSkillSource(raw, dir);
  expect(resolved).toBe(`${dir}/ref ${dir}/run`);
  for (const body of [raw, resolved]) {
    expect(renderSkillBlock([{ name: 'demo', dir, body }], 'note')).toContain(`\n\n${resolved}\n</skill-content>`);
  }
});
