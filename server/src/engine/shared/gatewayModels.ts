/*!
 * Catalog adapted from https://github.com/decolua/9router
 * commit 87a74e1bda3677193c6f71a7e2100c90311f0689.
 * MIT License — Copyright (c) 2024-2026 decolua and contributors
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

// Compatibility snapshot, not account permissions. Matching DeepSeek limits/images were rechecked
// against CLI 2.179.0; other limits/effort sets retain the existing documented snapshot provenance.
const defaultEfforts = ["minimal", "low", "medium", "high", "xhigh"];
const catalog: [string, string, number, number, boolean, string[]][] = [
  ["glm-5.2", "GLM-5.2", 1000000, 64000, true, ["high", "xhigh"]],
  ["glm-5.1", "GLM-5.1", 200000, 48000, false, defaultEfforts],
  ["minimax-m3", "MiniMax-M3", 512000, 524288, false, defaultEfforts],
  ["hy3", "Hy3", 192000, 64000, false, ["low", "high"]],
  ["hy4-preview", "Hy4-Preview", 1000000, 64000, false, ["high"]],
  ["glm-5.3", "GLM-5.3", 1000000, 64000, true, ["low", "high", "max"]],
  ["glm-5.3-flash", "GLM-5.3-Flash", 1000000, 131072, true, ["low", "high", "max"]],
  ["kimi-k3-1", "Kimi-K3", 1000000, 1048576, false, defaultEfforts],
  ["kimi-k2.8-preview", "Kimi-K2.8-Preview", 300000, 64000, true, ["low", "high", "max"]],
  ["deepseek-v4-pro", "DeepSeek-V4-Pro", 1000000, 128000, true, ["low", "high", "xhigh"]],
  ["deepseek-v4.1-flash", "DeepSeek-V4.1-Flash", 1000000, 128000, true, ["low", "high", "max"]],
];

export function codeBuddyBuiltinModels() {
  return catalog.map(([id, name, contextWindow, maxOutputTokens, canDisable, efforts]) => ({
    id, name, contextWindow, maxOutputTokens,
    input: (id === "glm-5.2" || id === "glm-5.1" ? ["text"] : ["text", "image"]) as ("text" | "image")[],
    thinking: { supported: true, levels: {
      off: canDisable ? "none" : null,
      minimal: null, low: null, medium: null, high: null, xhigh: null, max: null,
      ...Object.fromEntries(efforts.map(level => [level, level])),
    } },
  }));
}
