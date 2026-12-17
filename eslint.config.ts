import * as config from '@lvce-editor/eslint-config'
import { defineConfig } from 'eslint/config'

export default defineConfig([
  ...config.default,
  {
    files: ['packages/**/*.ts'],
    rules: {
      // Recordings, RPC messages and DOM input are validated at runtime after casts, lazily started recorder state is
      // declared without undefined, and index lookups can miss (no noUncheckedIndexedAccess); the rule reports these guards.
      '@typescript-eslint/no-unnecessary-condition': 'off',
      // DOM objects, recorder state and Playwright fixtures are intentionally mutable.
      '@typescript-eslint/prefer-readonly-parameter-types': 'off',
      // Promise chains preserve the recorder's shared flush promise and worker queue.
      'unicorn/prefer-await': 'off',
      // Prefer arrays and null-prototype objects for internal collections.
      'unicorn/prefer-set-has': 'off',
    },
  },
  {
    files: ['packages/{e2e,e2e-integration}/**/*.ts'],
    rules: {
      'e2e/no-direct-click': 'off',
      // These are standalone Playwright tests, not LVCE command-runner tests.
      'e2e/no-imports': 'off',
      'sonarjs/assertions-in-tests': 'off',
      'unicorn/isolated-functions': 'off',
      'unicorn/no-global-object-property-assignment': 'off',
      'unicorn/prefer-global-this': 'off',
    },
  },
  {
    files: ['packages/session-replay-worker/src/parts/Worker/Worker.ts'],
    rules: {
      'unicorn/no-global-object-property-assignment': 'off',
      // This module owns the worker's state and message handler.
      'unicorn/no-top-level-assignment-in-function': 'off',
    },
  },
  {
    files: ['packages/session-replay-worker/src/parts/{Capture,ReplayDom}/*.ts'],
    rules: {
      // The existing HTML/SVG allowlist has many literal alternatives.
      'sonarjs/regex-complexity': ['error', { threshold: 35 }],
      // Capture also visits XML elements, which have no dataset property.
      'unicorn/dom-node-dataset': ['error', { preferAttributes: true }],
    },
  },
  {
    ignores: ['**/playwright-report/**', '**/test-results/**'],
  },
  {
    // The pinned application runtime and manual test workflow are intentional.
    files: ['.github/workflows/integration.yml'],
    rules: { 'github-actions/node-version-file': 'off', 'github-actions/on': 'off' },
  },
  {
    // Preserve real DOM input events covered by the migrated application scenarios.
    files: ['packages/e2e-integration/src/session-replay.settings.ts'],
    rules: { '@typescript-eslint/no-deprecated': 'off' },
  },
])
