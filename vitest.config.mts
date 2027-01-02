import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

// https://vitest.dev/config
export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    // Agents' git worktrees are full copies of the project. The pattern is relative to the
    // root, so a worktree still runs its own tests.
    exclude: [...configDefaults.exclude, '.claude/worktrees/**'],
  },
});
