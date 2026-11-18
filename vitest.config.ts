import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (p: string) => fileURLToPath(new URL(`./packages/${p}`, import.meta.url));

export default defineConfig({
  resolve: {
    // Resolve workspace packages to source so tests never need a build.
    alias: [
      { find: '@princenedjoh/livecall-core/testing', replacement: src('core/src/testing.ts') },
      { find: '@princenedjoh/livecall-core', replacement: src('core/src/index.ts') },
      { find: '@princenedjoh/livecall-livekit', replacement: src('livekit/src/index.ts') },
      { find: '@princenedjoh/livecall-react', replacement: src('react/src/index.ts') },
    ],
  },
  test: {
    include: ['packages/*/test/**/*.test.{ts,tsx}', 'examples/*/test/**/*.test.ts'],
  },
});
