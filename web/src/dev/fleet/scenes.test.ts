import { describe, expect, it } from 'vitest';
import { act, advance, autoAction, finished, type DemoAction, type DemoState, type Playback } from './engine';
import { SCENES, type Scene } from './scenes';
import { FIXED, MAIN } from './data';

/** 从头跑到停；reply 决定每张卡怎么回答，返回经过的全部状态 */
function play(scene: Scene, reply?: (p: Playback) => DemoAction | undefined): DemoState[] {
  let p: Playback = { state: scene.start(), index: 0 };
  const seen = [p.state];
  for (let n = 0; n < 200 && !finished(p, scene.steps); n++) {
    const step = scene.steps[p.index];
    if (step.until) {
      const a = reply?.(p) ?? autoAction(p.state, step);
      if (!a) throw new Error(`${scene.id} 第 ${p.index} 步没有可回答的卡片`);
      const next = act(p, scene.steps, a);
      if (next.index === p.index && !next.state.ended) throw new Error(`${scene.id} 第 ${p.index} 步卡住`);
      p = next;
    } else {
      // 卡片一出现就得能答；否则手快的人点完，脚本会一直等
      expect(p.state.flow.some((e) => e.kind === 'choose' || ('seconds' in e || 'options' in e || 'choices' in e) && !('settled' in e && e.settled))).toBe(false);
      p = advance(p, scene.steps);
    }
    seen.push(p.state);
  }
  expect(finished(p, scene.steps)).toBe(true);
  return seen;
}
const byId = (id: string) => SCENES.find((s) => s.id === id)!;
const last = <T,>(list: T[]) => list[list.length - 1];

describe('演示场景', () => {
  it('共 18 个，编号不重复', () => {
    expect(SCENES).toHaveLength(18);
    expect(new Set(SCENES.map((s) => s.id)).size).toBe(18);
  });

  it.each(SCENES.map((s) => [s.title, s] as const))('%s：能跑到终点，引用都存在', (_, scene) => {
    for (const s of play(scene)) {
      const ids = new Set(s.items.map((i) => i.id));
      expect(new Set(s.flow.map((e) => e.key)).size).toBe(s.flow.length);
      expect(ids.size).toBe(s.items.length);
      expect(s.caption).not.toBe('');
      if (typeof s.open?.view === 'number') expect(ids).toContain(s.open.view);
      for (const e of s.flow) {
        if ('itemId' in e && e.itemId != null) expect(ids).toContain(e.itemId);
        if (e.kind === 'front') for (const r of e.receipts ?? []) expect(ids).toContain(r.id);
        if (e.kind === 'choose') for (const c of e.candidates) expect(ids).toContain(c.id);
        if (e.kind === 'match') expect(s.workspaces.map((w) => w.id)).toContain(e.workspaceId);
        if (e.kind === 'match' && !e.settled) expect(e.seconds).toBe(Math.max(5, 100 - e.confidence));
        if (e.kind === 'decide') {
          expect(e).not.toHaveProperty('seconds');
          expect(e.options.length).toBeLessThanOrEqual(3);
        }
      }
      for (const { task: t } of s.items) {
        if (!t) continue;
        const members = new Set(t.members.map((m) => m.id));
        const blocks = new Set(t.blocks.map((b) => b.id));
        const modules = new Set(t.modules.map((m) => m.id));
        for (const b of t.blocks) {
          if (b.owner) expect(members).toContain(b.owner);
          for (const d of b.deps) expect(blocks).toContain(d);
        }
        for (const m of t.members) if (m.blockId) expect(blocks).toContain(m.blockId);
        for (const m of t.messages) { expect(members).toContain(m.from); expect(members).toContain(m.to); }
        for (const e of t.edges) { expect(modules).toContain(e.from); expect(modules).toContain(e.to); }
        // 同时开发的块不能改同一个文件，最多 3 块
        const live = t.blocks.filter((b) => ['building', 'testing', 'returned', 'blocked'].includes(b.state));
        const files = live.flatMap((b) => b.files);
        expect(live.length).toBeLessThanOrEqual(3);
        expect(new Set(files).size).toBe(files.length);
      }
    }
  });

  it('交付的四个按钮结果各不相同', () => {
    const run = (op: 'merge' | 'merge-push' | 'revise' | 'abandon') =>
      last(play(byId('deliver'), ({ state }) => ({ type: 'deliver', key: last(state.flow).key, op, text: '文件名带上日期' })));
    const meta = (s: DemoState, id: number) => s.items.find((i) => i.id === id)!.meta;
    const all = (['merge', 'merge-push', 'revise', 'abandon'] as const).map(run);
    expect(new Set(all.map((s) => meta(s, MAIN))).size).toBe(4);
    expect(all.map((s) => meta(s, FIXED))).toEqual(['已合并，未推送', '已推送到远程', '已合并，未推送', '已合并，未推送']);
  });

  it('只合并不触发主干同步，合并并提交才触发', () => {
    const run = (op: 'merge' | 'merge-push') =>
      play(byId('sync'), ({ state }) => ({ type: 'deliver', key: state.flow.find((e) => e.kind === 'deliver')!.key, op }));
    const paused = (list: DemoState[]) => list.some((s) => s.items.some((i) => i.task?.blocks.some((b) => b.state === 'paused')));
    expect(paused(run('merge'))).toBe(false);
    expect(paused(run('merge-push'))).toBe(true);
  });

  it('处理过的卡片再点不会重复生效', () => {
    const scene = byId('intent');
    let p = advance({ state: scene.start(), index: 0 }, scene.steps);
    const a = autoAction(p.state, scene.steps[p.index])!;
    p = act(p, scene.steps, a);
    expect(act(p, scene.steps, a).state).toEqual(p.state);
  });
});
