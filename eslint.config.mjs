import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'
import globals from 'globals'

export default tseslint.config(
  {
    ignores: [
      'node_modules/**', 'dist/**', 'storybook-static/**', 'data/**',
      '.alice-dev/**', '.alice-test/**', '.codex-attachments/**',
      '.claude/worktrees/**',
      'test-results/**', 'playwright-report/**',
      'src-tauri/target/**', 'src-tauri/binaries/**',
    ],
  },
  js.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    extends: tseslint.configs.recommended,
  },
  { languageOptions: { globals: globals.node } },
  {
    // These helpers execute browser functions directly or through Playwright.
    files: ['skill/alice-demo/demo-{capture,html,motion,review,styles}.mjs'],
    languageOptions: { globals: globals.browser },
  },
  {
    files: ['src/web/**/*.{ts,tsx}'],
    languageOptions: { globals: globals.browser },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
    },
  },
)
