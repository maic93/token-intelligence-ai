import { defineConfig } from 'vitest/config';
import { resolve } from 'path';

// Map workspace package names directly to their TypeScript source so Vitest
// can run without a prior build step.  Vite 6 resolves custom `exports`
// conditions but does not honour the non-standard 'source' key; explicit
// aliases are the simplest cross-version solution.
const root = resolve(__dirname, '../..');

export default defineConfig({
  resolve: {
    alias: {
      '@token-intelligence-ai/shared': resolve(root, 'packages/shared/src/index.ts'),
      '@token-intelligence-ai/blockchain': resolve(root, 'packages/blockchain/src/index.ts'),
      '@token-intelligence-ai/database': resolve(root, 'packages/database/src/index.ts'),
    },
  },
  test: {
    globals: true,
  },
});
