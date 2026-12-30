import assert from 'node:assert/strict';
import test from 'node:test';
import { plan, PLATFORMS } from './release.mjs';

const tags = PLATFORMS.map((p) => `${p}-v0.1.80`);
const preview = (platforms, options = {}) => plan({
  tags, platforms, changedSince: () => ['client/src-tauri/src/lib.rs'], ...options,
});
const targets = (result) => PLATFORMS.filter((p) => result.platforms[p].build);

test('explicit windows excludes other changed platforms, even without a baseline', () => {
  for (const baseline of [tags, []]) {
    const result = preview('windows', { tags: baseline });
    assert.deepEqual(targets(result), ['windows']);
    assert.equal(result.platforms.android.reason, '未选中该端');
  }
  assert.equal(preview('windows').platforms.windows.tag, 'windows-v0.1.81');
});

test('explicit list can force unchanged targets and rejects invalid names', () => {
  const result = preview('windows, android', { changedSince: () => [], publish: 'false', run: '17' });
  assert.deepEqual(targets(result), ['windows', 'android']);
  assert.equal(result.publish, false);
  assert.equal(result.platforms.windows.version, '0.1.81-dev.17');
  assert.throws(() => preview('windows,typo'), /未知的端/);
});

test('auto follows changes, all and release tags still select every platform', () => {
  assert.deepEqual(targets(preview('auto', { changedSince: () => ['tailnet/VERSION'] })), ['android']);
  assert.deepEqual(targets(preview(undefined)), PLATFORMS);
  assert.deepEqual(targets(preview('all', { changedSince: () => [] })), PLATFORMS);
  const full = preview('windows', { event: 'tag', tag: 'v1.2.3' });
  assert.deepEqual(targets(full), PLATFORMS);
  assert.equal(full.platforms.macos.tag, 'v1.2.3');
});
