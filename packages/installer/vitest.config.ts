import { defineConfig } from 'vitest/config';

// As in the workers: a test takes well under this, but many times longer on a busy machine.
export default defineConfig({
  test: { testTimeout: 60_000, hookTimeout: 60_000 },
});
