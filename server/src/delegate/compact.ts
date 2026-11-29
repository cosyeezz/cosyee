// 委派子代理的上下文自动压缩触发点（token 数）：上下文用量涨到这里就自动压缩，与主代理一样不让上下文一直涨下去。
// 各后端的配置口径不同（窗口 / 比例 / 百分比 / 直接阈值），都换算成这个触发点；模型窗口太小达不到时尽量接近。
export const DELEGATE_AUTO_COMPACT_TOKENS = 190_000;

/**
 * Claude CLI 的触发点 = min(模型窗口, CLAUDE_CODE_AUTO_COMPACT_WINDOW) − min(最大输出, 20k) − 13k，
 * 当前模型即 窗口 − 33k；要在 19 万触发，窗口设成 22.3 万（200k 模型会被截到 200k，触发点约 16.7 万）。
 */
export const CLAUDE_COMPACT_BUFFER = 33_000;
export const DELEGATE_CLAUDE_COMPACT_WINDOW = DELEGATE_AUTO_COMPACT_TOKENS + CLAUDE_COMPACT_BUFFER;
