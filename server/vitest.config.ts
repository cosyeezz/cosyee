import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 30_000,
    // 测试里启动的服务不去访问官方价格页或拉取上游 skill-creator
    env: { COSYEE_NO_PRICING_FETCH: '1', COSYEE_NO_UPSTREAM_FETCH: '1' },
    // 测试绝不碰真实的 ~/.cosyee（账号目录会被当孤儿清理）
    setupFiles: ['./test-setup/isolate-home.ts'],
  },
});
