import { defineConfig } from 'vitest/config';
import preact from '@preact/preset-vite';

/* Runs only inside `firebase emulators:exec` (npm run test:deep), against a demo- project */
export default defineConfig({
  plugins: [preact()],
  test: {
    environment: 'node',
    include: ['src/__deep__/**/*.deep.ts'],
    setupFiles: ['src/__deep__/setup.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
