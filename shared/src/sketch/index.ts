// 手绘草图引擎的对外入口：网页画布和服务端自检共用同一份实现。
// 解析 → 排版（布局图 / 创意图）→ 批注 → 自检 → 渲染。
import { buildSketch } from './engine.ts';
import { sceneFromBuilt, sceneToSvg } from './render.ts';

export { parseSketch, HEADER_RE } from './parse.ts';
export { buildSketch } from './engine.ts';
export { sketchScene, sceneToSvg, sceneFromBuilt, SKETCH_FONT } from './render.ts';
export type { SketchScene, SkItem, SkPath, SkText } from './render.ts';
export { applyMove, setLabel, ensureId } from './edit.ts';
export { textWidth } from './measure.ts';

export interface SketchCheckResult {
  /** 画布尺寸 [宽, 高]，解析失败时为 [0, 0] */
  size: [number, number];
  /** 问题列表，每条都带修改建议；为空表示通过 */
  issues: string[];
}

export interface SketchSvgResult extends SketchCheckResult {
  svg: string;
}

/** 解析并排版，只返回自检结果。永不抛错：解析错误也作为 issue 返回。 */
export function checkSketch(src: string): SketchCheckResult {
  try {
    const b = buildSketch(src);
    return { size: [b.width, b.height], issues: b.issues };
  } catch (e) {
    return { size: [0, 0], issues: [`引擎错误：${(e as Error).message}`] };
  }
}

/** 排版并渲染成独立的 SVG 字符串（含白底与字体），同时返回自检结果。 */
export function sketchToSvg(src: string): SketchSvgResult {
  try {
    const scene = sceneFromBuilt(buildSketch(src));
    return { svg: sceneToSvg(scene), size: [scene.width, scene.height], issues: scene.issues };
  } catch (e) {
    return { svg: '<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0"></svg>', size: [0, 0], issues: [`引擎错误：${(e as Error).message}`] };
  }
}
