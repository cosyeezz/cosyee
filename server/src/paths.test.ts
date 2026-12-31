import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { builtinResourceRoot } from './paths.js';

describe('builtinResourceRoot', () => {
  let home: string;
  let legacy: string;
  let builtin: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-home-'));
    legacy = path.join(home, 'claude-plugin');
    builtin = path.join(home, 'builtin');
    vi.stubEnv('COSYEE_HOME', home);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('selects a dedicated builtin directory without creating resources', () => {
    expect(builtinResourceRoot()).toBe(builtin);
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it('keeps the entire legacy tree even when both roots exist', () => {
    fs.mkdirSync(path.join(legacy, 'skills'), { recursive: true });
    fs.mkdirSync(path.join(builtin, 'packs'), { recursive: true });
    expect(builtinResourceRoot()).toBe(legacy);
    expect(fs.readdirSync(legacy)).toEqual(['skills']);
    expect(fs.readdirSync(builtin)).toEqual(['packs']);
  });

  it('respects an explicit state or component home independently of COSYEE_HOME', () => {
    fs.mkdirSync(legacy);
    const custom = path.join(home, 'custom home');
    expect(builtinResourceRoot(custom)).toBe(path.join(custom, 'builtin'));
    expect(builtinResourceRoot()).toBe(legacy);
  });

  it('leaves a file occupying the legacy path intact', () => {
    fs.writeFileSync(legacy, 'keep');
    expect(builtinResourceRoot()).toBe(builtin);
    expect(fs.readFileSync(legacy, 'utf8')).toBe('keep');
  });

  it('does not mount the data home via a link or replace a broken link', () => {
    const target = path.join(home, 'target');
    fs.mkdirSync(target);
    fs.symlinkSync(target, legacy, 'junction');
    fs.rmdirSync(target);
    expect(builtinResourceRoot()).toBe(builtin);
    expect(fs.lstatSync(legacy).isSymbolicLink()).toBe(true);
    fs.symlinkSync(home, builtin, 'junction');
    expect(() => builtinResourceRoot()).toThrow('内置资源根不是独立目录');
  });

  it('fails closed instead of overwriting a file at the new root', () => {
    fs.writeFileSync(builtin, 'keep');
    expect(() => builtinResourceRoot()).toThrow('内置资源根不是独立目录');
    expect(fs.readFileSync(builtin, 'utf8')).toBe('keep');
  });
});
