import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'packages/core/test/**/*.test.ts',
      'apps/remote/test/**/*.test.ts',
      'test/**/*.test.ts',
    ],
    environment: 'node',
    globals: false,
  },
});
