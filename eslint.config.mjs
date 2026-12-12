import tseslint from '@typescript-eslint/eslint-plugin'
import tsparser from '@typescript-eslint/parser'
import react from 'eslint-plugin-react'
import reactHooks from 'eslint-plugin-react-hooks'
import globals from 'globals'

/**
 * Flat config (ESLint 9+, native ESM `.mjs` to avoid MODULE_TYPELESS_PACKAGE_JSON).
 *
 * TYPE-AWARE LINTING IS ON. Without `projectService` the two rules that actually
 * prevent silent failure — `no-floating-promises` and `no-misused-promises` —
 * cannot be enabled at all.
 */

/** Directories held to the strict (error-level) standard. */
const STRICT = [
  'src/main/security/**/*.ts',
  'src/main/core/**/*.ts',
  'src/main/db/**/*.ts',
  'src/main/provider/**/*.ts'
]

/** Rules whose violations must be surfaced but are not yet at zero repo-wide. */
const BACKLOG_RULES = {
  'no-restricted-syntax': [
    'warn',
    {
      selector: 'CatchClause[param=null]',
      message:
        'Bind the error (`catch (err)`) and report it — logEvent / log.warn / reportError. An unbindable catch can never be made loud later.'
    },
    {
      selector:
        'CallExpression[callee.property.name="catch"] > ArrowFunctionExpression[body.type=/^(Identifier|ObjectExpression|BlockStatement)$/][params.length=0]',
      message:
        'A no-op rejection handler discards the failure. Use a `swallow(err, ctx)` helper that logs + counts it.'
    }
  ],
  '@typescript-eslint/no-floating-promises': ['warn', { ignoreVoid: false }],
  '@typescript-eslint/no-misused-promises': [
    'warn',
    { checksVoidReturn: { attributes: false, arguments: false } }
  ]
}

const SHARED_RULES = {
  'no-console': ['warn', { allow: ['warn', 'error'] }],
  '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
  '@typescript-eslint/no-explicit-any': 'warn',
  '@typescript-eslint/no-empty-function': 'error',
  '@typescript-eslint/no-this-alias': 'error',
  '@typescript-eslint/consistent-type-imports': [
    'warn',
    { prefer: 'type-imports', fixStyle: 'inline-type-imports' }
  ],
  '@typescript-eslint/no-non-null-assertion': 'warn',
  '@typescript-eslint/only-throw-error': 'error',
  '@typescript-eslint/await-thenable': 'error',
  '@typescript-eslint/no-unnecessary-type-assertion': 'warn',
  'react/react-in-jsx-scope': 'off',
  'react/prop-types': 'off',
  'react-hooks/rules-of-hooks': 'error',
  'react-hooks/exhaustive-deps': 'error',
  'prefer-const': 'error',
  'no-var': 'error',
  eqeqeq: ['error', 'always', { null: 'ignore' }],
  'no-duplicate-imports': 'error',
  'no-empty': ['error', { allowEmptyCatch: false }],
  'no-undef': 'off'
}

export default [
  {
    ignores: [
      'dist/**',
      'node_modules/**',
      'release/**',
      '*.config.*',
      'out/**',
      'eslint.config.mjs',
      'electron.vite.config.ts',
      'resources/remotion-mcp/node_modules/**',
      'resources/remotion-mcp/out/**'
    ]
  },
  {
    files: ['src/**/*.ts', 'src/**/*.tsx'],
    languageOptions: {
      parser: tsparser,
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node, ...globals.browser, ...globals.es2022 },
      parserOptions: { projectService: true, ecmaFeatures: { jsx: true } }
    },
    plugins: {
      '@typescript-eslint': tseslint,
      react,
      'react-hooks': reactHooks
    },
    settings: { react: { version: 'detect' } },
    rules: { ...SHARED_RULES, ...BACKLOG_RULES }
  },
  {
    // Tooling scripts and Remotion MCP server are linted with standard Node ESM rules.
    files: ['scripts/**/*.mjs', 'resources/remotion-mcp/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node, ...globals.es2022 }
    },
    rules: {
      'prefer-const': 'error',
      'no-var': 'error',
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-empty': ['error', { allowEmptyCatch: false }],
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }]
    }
  },
  {
    // Strict set: the backlog rules are ERRORS here and kept at zero.
    files: STRICT,
    rules: {
      'no-restricted-syntax': ['error', ...BACKLOG_RULES['no-restricted-syntax'].slice(1)],
      '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: false }],
      '@typescript-eslint/no-misused-promises': [
        'error',
        { checksVoidReturn: { attributes: false, arguments: false } }
      ]
    }
  },
  {
    files: ['src/__tests__/**/*.ts', 'src/**/__tests__/**/*.ts', 'src/evals/fixtures/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unnecessary-type-assertion': 'off',
      '@typescript-eslint/no-floating-promises': 'off',
      '@typescript-eslint/no-misused-promises': 'off',
      '@typescript-eslint/no-empty-function': 'off',
      'no-duplicate-imports': 'off',
      'no-restricted-syntax': 'off',
      'no-console': 'off'
    }
  }
]
