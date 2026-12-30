import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { piModelsRevision } from './levels.js';

it('自动鉴权按精确 Authorization 键位写入，不提前折叠大小写', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-auth-'));
  try {
    const revision = (headers: Record<string, string>, authHeader: boolean) => {
      const p = { headers, authHeader, apiKey: 'dummy', models: [{ id: 'm' }] };
      fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify({ providers: { p } }));
      return piModelsRevision(dir);
    };
    const a = { Authorization: 'A', authorization: 'B' }, b = { authorization: 'B' };
    expect(revision({ 'X-Test': 'one', 'x-test': 'two' }, false)).not.toBe(revision({ 'x-test': 'two' }, false));
    expect(revision(a, true)).not.toBe(revision(b, true));
    expect(revision(a, false)).not.toBe(revision(b, false));
    expect(revision(b, true)).not.toBe(revision({ AUTHORIZATION: 'B' }, true));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('只在自动鉴权启用时跟踪 apiKey 环境引用', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-auth-'));
  const saved = process.env.COSY_PI_TEST_A;
  try {
    for (const authHeader of [true, false]) {
      const p = { authHeader, apiKey: '$COSY_PI_TEST_A' };
      fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify({ providers: { p } }));
      const states = [undefined, '', ' ', 'a', 'b'].map(value => {
        if (value === undefined) delete process.env.COSY_PI_TEST_A;
        else process.env.COSY_PI_TEST_A = value;
        return piModelsRevision(dir);
      });
      expect(new Set(states).size).toBe(authHeader ? 5 : 1);
    }
  } finally {
    if (saved === undefined) delete process.env.COSY_PI_TEST_A;
    else process.env.COSY_PI_TEST_A = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each(['provider', 'model', 'override'])('%s 请求头忽略空对象和独立键顺序，保留有效改动', scope => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-revision-'));
  try {
    const revision = (headers?: Record<string, unknown>) => {
      const provider = {
        headers: scope === 'provider' ? headers : undefined,
        models: [{ id: 'm', headers: scope === 'model' ? headers : undefined }],
        modelOverrides: { m: { headers: scope === 'override' ? headers : undefined } },
      };
      fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify({ providers: { headers: provider } }));
      return piModelsRevision(dir);
    };
    const saved = process.env.COSY_PI_TEST_A;
    try {
      const states = [undefined, '', 'a', 'b'].map(value => {
        if (value === undefined) delete process.env.COSY_PI_TEST_A;
        else process.env.COSY_PI_TEST_A = value;
        return [revision({ X: '${COSY_PI_TEST_A}' }), revision({ X: '${bad$COSY_PI_TEST_A}' })];
      });
      expect(new Set(states.map(row => row[0])).size).toBe(4);
      expect(new Set(states.map(row => row[1])).size).toBe(1);
    } finally {
      if (saved === undefined) delete process.env.COSY_PI_TEST_A;
      else process.env.COSY_PI_TEST_A = saved;
    }
    const valid = revision({ x: 'a' });
    for (const X of [5, false, null, [], {}]) expect(revision({ X, x: 'a' })).not.toBe(valid);
    const empty = revision();
    expect(empty).toMatch(/^[a-f0-9]{64}$/);
    expect(revision({})).toBe(empty);
    expect(revision({ ['__proto__']: 'x' })).not.toBe(empty);
    expect(revision({ __PROTO__: 'x' })).not.toBe(empty);
    expect(revision({ X: '$MISSING_VAR', x: 'a' })).not.toBe(valid);
    expect(revision({ X: '!cmd', x: 'a' })).not.toBe(valid);
    expect(revision({ ' ': 'x', X: ' \t' })).not.toBe(empty);
    const populated = revision({ B: '2', A: '1' });
    expect(populated).not.toBe(empty);
    expect(revision({ A: '1', B: '2' })).toBe(populated);
    expect(revision({ ' A ': ' 1 ', B: '2', X: '' })).not.toBe(populated);
    expect(revision({ A: '1', B: '3' })).not.toBe(populated);
    const a = revision({ Authorization: 'Bearer A', authorization: 'Bearer B' });
    const b = revision({ authorization: 'Bearer B', Authorization: 'Bearer A' });
    expect(a).not.toBe(b);
    expect(a).not.toBe(revision({ AUTHORIZATION: 'Bearer B' }));
    expect(b).not.toBe(revision({ authorization: 'Bearer B', ' Authorization ': ' Bearer A ' }));
    expect(revision({ Authorization: 'A', authorization: '' })).not.toBe(revision({ Authorization: 'A' }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
