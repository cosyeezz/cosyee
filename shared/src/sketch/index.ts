// 手绘草图引擎的对外入口：网页画布和服务端自检共用同一份实现。
// 解析 → 排版（布局图 / 创意图）→ 批注 → 自检 → 渲染。
import { buildSketch } from './engine.ts';
import { sceneFromBuilt, sceneToSvg, type SketchScene } from './render.ts';

export { parseSketch, HEADER_RE } from './parse.ts';
export { buildSketch } from './engine.ts';
export { sketchScene, sceneToSvg, sceneFromBuilt, SKETCH_FONT } from './render.ts';
export type { SketchScene, SkItem, SkPath, SkText } from './render.ts';
export { applyMove, setLabel, ensureId } from './edit.ts';
export { textWidth } from './measure.ts';

/** 画布里的字缩到小于这个像素就不再缩，改为横向滚动 */
export const SKETCH_MIN_TEXT_PX = 11;
/** 会话栏常见可用宽度（px）：草图最多能缩到的宽度超过它，窄栏里就只能横向滚动 */
export const SKETCH_CHAT_WIDTH = 600;

/** 保持字号不小于 SKETCH_MIN_TEXT_PX 时，画布最多能缩到多窄 */
export function sketchMinWidth(scene: SketchScene): number {
  let m = Infinity;
  for (const it of scene.items) for (const t of it.texts) m = Math.min(m, t.size);
  const minText = Number.isFinite(m) ? m : 14;
  return Math.min(scene.width, Math.ceil((scene.width * SKETCH_MIN_TEXT_PX) / minText));
}

function widthIssue(scene: SketchScene): string[] {
  const w = sketchMinWidth(scene);
  if (w <= SKETCH_CHAT_WIDTH) return [];
  return [
    `过宽：画布最窄只能缩到 ${w}px（再缩字就太小），超过会话栏常见宽度 ${SKETCH_CHAT_WIDTH}px，窄栏里要横向滚动（并排的大块改竖排：外层 row 换成 col，或减少并排元素、缩短文字）`,
  ];
}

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
    return { size: [b.width, b.height], issues: [...b.issues, ...widthIssue(sceneFromBuilt(b))] };
  } catch (e) {
    return { size: [0, 0], issues: [`引擎错误：${(e as Error).message}`] };
  }
}

/** 排版并渲染成独立的 SVG 字符串（含白底与字体），同时返回自检结果。 */
export function sketchToSvg(src: string): SketchSvgResult {
  try {
    const scene = sceneFromBuilt(buildSketch(src));
    return { svg: sceneToSvg(scene), size: [scene.width, scene.height], issues: [...scene.issues, ...widthIssue(scene)] };
  } catch (e) {
    return { svg: '<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0"></svg>', size: [0, 0], issues: [`引擎错误：${(e as Error).message}`] };
  }
}
