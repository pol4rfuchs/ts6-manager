import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Runs before any test module is imported, so config.ts sees its required
    // secrets rather than aborting the runner.
    // Real-browser regression tests run in a separate, mandatory CI job.
    exclude: [...configDefaults.exclude, '**/*.browser.test.ts'],
    setupFiles: ['./src/test-setup.ts'],
  },
});
