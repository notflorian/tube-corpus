import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  globalIgnores(['dist/', 'playwright-report/', 'test-results/']),
  {
    files: ['**/*.ts'],
    extends: [tseslint.configs.recommended],
  },
);
