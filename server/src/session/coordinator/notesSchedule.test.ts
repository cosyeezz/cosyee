import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendBullets, parseNotes } from '../../notes/markdown.js';
import { countChars, notesInterval, parseNotesCharsEnv, pendingText, scheduleNotes } from './notesSchedule.js';

const sample = { segmentId: 'B', generation: 1, raw: '', initial: 100_000 };

test('interval clamps and rounds up; token equality triggers', () => {
  assert.deepEqual([1, 150_000, 150_001, 500_000].map(notesInterval), [40_000, 60_000, 60_001, 80_000]);
  assert.equal(scheduleNotes({ ...sample, tokens: 159_999 }).due, false);
  assert.equal(scheduleNotes({ ...sample, tokens: 160_000 }).due, true);
});

test('controlled frames exclude core and framing; code points not UTF-16 units', () => {
  const frame = '\n\n<!--cosyee:append:v2-->\n+ <!--cosyee:fact:v1:3--> 🐈好\n';
  assert.equal(countChars(pendingText('core' + frame)), 2);
  assert.equal(pendingText('core' + frame + '- 已整理至此\n'), '');
  assert.equal(pendingText('core\r\n- 已整理至此\r\n- 新\r\n'), '新');
  assert.equal(pendingText('core'.repeat(5000)), '');
});

test('first ordinary append is pending; published core and unmarked prose are not', () => {
  const text = '字'.repeat(5000);
  const raw = appendBullets(parseNotes('').separate, [text]);
  assert.equal(raw, `- ${text}\n`);
  assert.equal(pendingText(raw), text);
  assert(scheduleNotes({ ...sample, raw, tokens: 0 }, undefined, {}).due);
  for (const core of [text + text, `# 标题\n${text}${text}`, `${raw}${raw}- 已整理至此\n`]) {
    assert.equal(pendingText(core), '');
    assert(!scheduleNotes({ ...sample, raw: core }, undefined, {}).due);
  }
});

test('framed facts keep literal list prefixes; ordinary bullets lose only the outer prefix', () => {
  const text = '- ' + '字'.repeat(4998);
  const title = '标题\n';
  const raw = title + appendBullets(parseNotes(title).separate, [text]);
  assert(raw.includes('<!--cosyee:append:v2-->'));
  assert.equal(pendingText(raw), text);
  assert.equal(countChars(pendingText(raw)), 5000);
  assert(scheduleNotes({ ...sample, raw, tokens: 0 }, undefined, {}).due);
  const mixed = appendBullets(false, ['普通']) + appendBullets(true, [text, '- 后续']);
  assert.equal(pendingText(mixed.replace(/\n/g, '\r\n')), `普通\n${text}\n- 后续`);
});

test('Unicode separators stay inside bullets and UTF-16 frames; damaged frames contribute nothing', () => {
  const header = '<!--cosyee:append:v2-->\n';
  const prefix = '+ <!--cosyee:fact:v1:';
  const text = '字'.repeat(5000);
  for (const suffix of ['\u2028已整理至此', '\u2029- 已整理至此']) {
    const raw = `- ${text}${suffix}\n`;
    assert.equal(pendingText(raw), text + suffix);
    assert(scheduleNotes({ ...sample, raw }, undefined, {}).due);
  }
  for (const body of ['- 🐈', '已整理至此', '🐈\u2028- 已整理至此']) {
    assert.equal(pendingText(`${header}${prefix}${body.length}--> ${body}`), body);
  }
  for (const tail of [`x--> ${text}`, '5000-->', '5000--> 短', '2--> 太长了', '3', '']) {
    const raw = header + prefix + tail;
    assert.equal(pendingText(raw), '');
    assert.equal(pendingText(raw + '\n- 后续'), tail === '5000--> 短' ? '' : '后续');
  }
});

test('short authorized frames consume physical lines before list, header and fence recognition', () => {
  const next = appendBullets(true, ['🐈好']);
  for (const body of ['甲\n- 乙', '甲\n```', '甲\n~~~', '\n- 空首行', '🐈\n* 子项\n- 乙\n```',
    '甲\n\n<!--cosyee:append:v2-->\n+ <!--cosyee:fact:v1:1--> 假\n- 乙', '甲\n- 已整理至此\n- 乙']) {
    const raw = '- 前\n' + appendBullets(true, [body]);
    assert.equal(pendingText(raw), '前');
    assert.equal(pendingText(raw + next), '前\n🐈好');
    assert.equal(pendingText(raw + '- 后续\n'), '前\n后续');
  }
  const prefix = '<!--cosyee:append:v2-->\n+ <!--cosyee:fact:v1:';
  assert.equal(pendingText(prefix + '3--> 甲\n```余部\n' + next), '🐈好');
  assert.equal(pendingText(prefix + '99999999999999999999--> 甲\n- 乙\n~~~\n' + next), '🐈好');
});

test('controlled malformed markers and whitespace-only facts cannot contribute pending characters', () => {
  const header = '<!--cosyee:append:v2-->\n';
  const text = '字'.repeat(5000);
  const marker = `<!--cosyee:fact:v1:5000--> ${text}`;
  for (const line of [` + ${marker}`, `+  ${marker}`, `+\t${marker}`, `+${marker}`, marker,
    `正文 ${marker}`, ` + ${marker.replace('5000', 'x')}`, `+  ${marker.replace('5000', 'x')}`,
    '- ' + ' '.repeat(5000), '+ <!--cosyee:fact:v1:5000--> ' + ' '.repeat(5000),
    '+ <!--cosyee:fact:v1:5000--> ' + '\t\u3000\u2028\u2029'.repeat(1250)]) {
    const raw = header + line;
    assert.equal(pendingText(raw), '');
    assert(!scheduleNotes({ ...sample, raw, tokens: 0 }, undefined, {}).due);
    assert.equal(pendingText(raw + '\n- 后续'), '后续');
  }
  const valid = appendBullets(true, ['  🐈\u2028\u2029  ']) + appendBullets(true, ['后续']);
  assert.equal(pendingText(valid), parseNotes(valid).items.join('\n'));
});

test('ordinary bullets keep literal frame examples even immediately after a header', () => {
  const text = '字'.repeat(5000);
  for (const body of [`<!--cosyee:fact:v1:5000--> ${text}`, `含 <!--cosyee:fact id="x"--> 字面量${text}`]) {
    const bullet = appendBullets(false, [body]);
    assert.equal(bullet, `- ${body}\n`);
    for (const prefix of ['', '- 已整理至此\n', '<!--cosyee:append:v2-->\n']) {
      const raw = prefix + bullet;
      assert.equal(pendingText(raw), body);
      assert(scheduleNotes({ ...sample, raw, tokens: 0 }, undefined, {}).due);
    }
  }
});

test('broken frames and stray lines are skipped until the next bullet or independent frame', () => {
  const text = '坏'.repeat(6001);
  const header = '- 已整理至此\n\n<!--cosyee:append:v2-->\n';
  for (const eol of ['\n', '\r\n']) {
    for (const damaged of ['<!-cosyee:fact ', '<!-- cosyee:fact ', '+ <!-cosyee:fact:v1:6001--> ',
      '+ <!--cosyee:fact:v1:6001\n残片\n--> ', '+ <!--cosyee:fact:v1:6001--> 短\n', '']) {
      const raw = (header + damaged + text + '\n残余\n').replace(/\n/g, eol);
      assert.equal(pendingText(raw), '');
      assert(!scheduleNotes({ ...sample, raw, tokens: 0 }, undefined, {}).due);
      const frame = appendBullets(true, ['🐈好']).replace(/\n/g, eol);
      assert.equal(pendingText(raw + frame), '🐈好');
      const tail = pendingText(raw + `- 事实${eol}` + frame);
      assert.equal(tail, '事实\n🐈好');
      assert.equal(countChars(tail), 5);
    }
  }
});

test('top-level fences hide bullets, headers and dividers until a matching close', () => {
  const hidden = '\n- 已整理至此\n\n<!--cosyee:append:v2-->\n- ' + '字'.repeat(5000);
  for (const mark of ['`', '~']) {
    const open = '   ' + mark.repeat(4) + ' ts';
    const other = mark === '`' ? '~~~' : '```';
    const raw = ['- 前', open, other, mark.repeat(3), '    ' + mark.repeat(4), mark.repeat(4) + ' x', hidden].join('\n');
    assert.equal(pendingText(raw), '前');
    assert.equal(pendingText(`${raw}\n  ${mark.repeat(5)} \t\n静态\n- 后`.replace(/\n/g, '\r\n')), '前\n后');
  }
  for (const invalid of ['    ```', '```ts`', '~~']) assert.equal(pendingText(invalid + '\n- 正文'), '正文');
});

test('character fallback independent of token delta; zero disables', () => {
  for (const value of ['-1', '3.4', ' ', 'NaN', '1e3', '5x']) assert.equal(parseNotesCharsEnv(value), undefined);
  const raw = '<!--cosyee:append:v2-->\n- ' + '🐈'.repeat(5000);
  for (const tokens of [0, undefined, sample.initial]) {
    const input = { ...sample, raw, tokens };
    assert(scheduleNotes(input, undefined, {}).due);
    assert(scheduleNotes(input, undefined, { COSYEE_NOTES_CHARS: '-1' }).due);
    assert(!scheduleNotes(input, undefined, { COSYEE_NOTES_CHARS: '0' }).due);
    assert(!scheduleNotes({ ...input, raw: raw.slice(0, -2) }, undefined, {}).due);
  }
});

test('exact multiline length hides embedded markers; one missing UTF-16 unit permits recovery', () => {
  const prefix = '<!--cosyee:append:v2-->\n+ <!--cosyee:fact:v1:';
  const text = '字'.repeat(5000);
  for (const tail of [`\n${prefix}5000--> ${text}`, `- 已整理至此\n- ${text}`]) {
    const body = `🐈\n${tail}`;
    for (const extra of [0, 1]) {
      const lf = `${prefix}${body.length + extra}--> ${body}`;
      for (const raw of [lf, lf.replaceAll('\n', '\r\n'), lf.replace('🐈\n', '🐈\r\n')]) {
        assert.equal(pendingText(raw), extra ? text : '');
        assert.equal(scheduleNotes({ ...sample, raw, tokens: 0 }, undefined, {}).due, !!extra);
      }
    }
  }
});

test('only real positive token levels rebase at a full interval', () => {
  for (const tokens of [0, undefined, -1, NaN, 1.5, 40_001]) assert(!scheduleNotes({ ...sample, tokens }).rebased);
  assert(scheduleNotes({ ...sample, tokens: 40_000 }).rebased);
});
