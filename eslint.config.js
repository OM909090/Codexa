import tseslint from '@typescript-eslint/eslint-plugin'
import tsparser from '@typescript-eslint/parser'
import react from 'eslint-plugin-react'
import reactHooks from 'eslint-plugin-react-hooks'
import globals from 'globals'

/**
 * Flat config (ESLint 9+).
 *
 * TYPE-AWARE LINTING IS ON. Without `projectService` the two rules that actually
 * prevent silent failure — `no-floating-promises` and `no-misused-promises` —
 * cannot be enabled at all, which is why 182 floating promises and 84 no-op
 * rejection handlers used to pass `npm run lint` untouched.
 *
 * Rule tiers:
 *   • `error` everywhere — the rules with ZERO existing violations, so they only
 *     ever block a NEW regression (`no-empty` with allowEmptyCatch:false is the
 *     important one: every current "empty" catch carries a comment, which the
 *     rule ignores, so a genuinely bodyless `catch {}` can never be introduced).
 *   • `error` in the STRICT SET (security / core / db / provider) — the highest
 *     blast-radius directories, kept at zero violations.
 *   • `warn` elsewhere for the rules with a known backlog (bindless catches,
 *     floating promises). `npm run lint:strict` fails on any warning, so the
 *     backlog is measurable and shrinking rather than invisible.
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
  // A catch that does not bind its error can NEVER be retrofitted to report the
  // failure without changing its signature — the error object is unreachable.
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
  // ignoreVoid:false is essential — the default (true) would whitelist every one
  // of the existing `void somethingAsync()` sites, which is exactly the pattern
  // that destroys attribution (they all collapse into one generic global handler).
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
  '@typescript-eslint/consistent-type-imports': ['warn', { prefer: 'type-imports' }],
  '@typescript-eslint/no-non-null-assertion': 'warn',
  // Type-aware correctness rules with no existing violations — pure regression
  // guards. `only-throw-error` stops a non-Error throw from reaching a catch
  // that assumes `.message`/`.stack`.
  '@typescript-eslint/only-throw-error': 'error',
  '@typescript-eslint/await-thenable': 'error',
  '@typescript-eslint/no-unnecessary-type-assertion': 'warn',
  'react/react-in-jsx-scope': 'off',
  'react/prop-types': 'off',
  'react-hooks/rules-of-hooks': 'error',
  'react-hooks/exhaustive-deps': 'warn',
  'prefer-const': 'error',
  'no-var': 'error',
  eqeqeq: ['error', 'always', { null: 'ignore' }],
  'no-duplicate-imports': 'error',
  // allowEmptyCatch:false is the point of this rule here. Every existing "empty"
  // catch in the repo carries an explanatory comment, and `no-empty` ignores
  // comment-bearing blocks — so this is at ZERO violations today and exists
  // purely to stop a bodyless `catch {}` from ever being added.
  'no-empty': ['error', { allowEmptyCatch: false }],
  'no-undef': 'off' // TS handles this better than ESLint
}

export default [
  {
    ignores: [
      'dist/**',
      'node_modules/**',
      'release/**',
      '*.config.*',
      'out/**',
      'eslint.config.js',
      'electron.vite.config.ts'
    ]
  },
  {
    files: ['src/**/*.ts', 'src/**/*.tsx'],
    languageOptions: {
      parser: tsparser,
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node, ...globals.browser, ...globals.es2022 },
      // Type-aware linting. `projectService` resolves each file against the
      // nearest tsconfig (rooted at the cwd npm sets), which is what makes the
      // promise rules above possible.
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
    // Tests are now linted (they were entirely excluded, including the tests that
    // verify the fail-loud spine) but with a relaxed profile: fixture doubles
    // legitimately need `any`, non-null assertions and bare awaits.
    files: ['src/__tests__/**/*.ts', 'src/**/__tests__/**/*.ts', 'src/evals/fixtures/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unnecessary-type-assertion': 'off',
      '@typescript-eslint/no-floating-promises': 'off',
      '@typescript-eslint/no-misused-promises': 'off',
      // Fixture doubles are legitimately no-op stubs, and a test file commonly
      // splits a value import from a type import of the same module.
      '@typescript-eslint/no-empty-function': 'off',
      'no-duplicate-imports': 'off',
      'no-restricted-syntax': 'off',
      'no-console': 'off'
    }
  }
]
