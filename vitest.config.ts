import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Stops any test from opening a database that is not a local test database.
  test: { setupFiles: ['./scripts/test-guard.ts'] },
});
