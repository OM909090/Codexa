import type { Pipeline } from './PipelineRunner'

/**
 * Built-in pipelines. The first one shipped is `web-saas-v1` — a full SaaS
 * build from a one-line brief, walking through architect → db → auth →
 * api → billing → ui → tests → review → qa → deploy. Each stage produces
 * structured output that the next stage consumes.
 */
export const BUILTIN_PIPELINES: Pipeline[] = [
  {
    id: 'web-saas-v1',
    name: 'Build a Web SaaS (v1)',
    description: 'A complete SaaS product from a one-line brief: scaffold → DB → auth → API → billing → UI → tests → review → e2e QA → deploy artifacts.',
    stages: [
      {
        id: 'architect',
        name: 'Architect',
        role: 'architect',
        dependsOn: [],
        taskTemplate:
          'Product brief: "{brief}".\n\n' +
          'You are the architect. Produce a CONCRETE plan, not prose:\n' +
          '1. Tech stack: framework, language, database, ORM, auth library, payments library.\n' +
          '2. Directory layout (paths only, 1-2 levels deep).\n' +
          '3. Data model: each table, key columns, relationships.\n' +
          '4. Page list: every route and its purpose.\n' +
          '5. API surface: every endpoint, method, request/response shape.\n' +
          '6. Acceptance criteria: how we will know the build is "done".\n\n' +
          'Use list_directory first to understand what (if anything) already exists in the project root. ' +
          'Create files only via write_file — do not start coding yet, just the plan. ' +
          'Keep the whole plan under 200 lines.'
      },
      {
        id: 'db',
        name: 'Database',
        role: 'coder',
        dependsOn: ['architect'],
        taskTemplate:
          'Brief: {brief}\n\nArchitect plan:\n{prior}\n\n' +
          'You are the database engineer. Output a single SQL migration file `db/migrations/0001_init.sql` ' +
          'with all tables from the plan, plus matching ORM model files (Prisma schema or Drizzle definitions, ' +
          'whichever the architect chose). Every column needs a type and constraint. ' +
          'Run `get_diagnostics` after writing and fix any errors.'
      },
      {
        id: 'auth',
        name: 'Auth',
        role: 'coder',
        dependsOn: ['db'],
        taskTemplate:
          'Brief: {brief}\n\nDB output:\n{prior}\n\n' +
          'You are the auth engineer. Implement signup, login, logout, session, and password reset using ' +
          'the libraries chosen in the architect plan. Hash passwords (bcrypt/argon2). ' +
          'Add a `/api/auth/*` route group. Run `get_diagnostics` + `run_tests` after.'
      },
      {
        id: 'api',
        name: 'API',
        role: 'coder',
        dependsOn: ['auth'],
        taskTemplate:
          'Brief: {brief}\n\nEarlier work:\n{prior}\n\n' +
          'You are the API engineer. Implement every endpoint from the architect plan, except billing routes. ' +
          'Every route must: (1) be authenticated unless explicitly public, (2) validate input with zod/yup, ' +
          '(3) return proper HTTP status codes, (4) have at least one happy-path test. ' +
          'Add a `/api/health` route. Run `get_diagnostics` + `run_tests`.'
      },
      {
        id: 'billing',
        name: 'Billing',
        role: 'coder',
        dependsOn: ['api'],
        taskTemplate:
          'Brief: {brief}\n\nEarlier work:\n{prior}\n\n' +
          'You are the billing engineer. Wire Stripe (or the chosen payments library) for the SaaS:\n' +
          '- Customer creation on signup.\n' +
          '- Subscription checkout (one product, monthly + annual).\n' +
          '- Webhook handler at `/api/billing/webhook` with signature verification.\n' +
          '- Secret read from env (STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET). Never hard-code.\n' +
          'Run `get_diagnostics` + `run_tests`.'
      },
      {
        id: 'ui',
        name: 'UI',
        role: 'coder',
        dependsOn: ['api'],
        taskTemplate:
          'Brief: {brief}\n\nEarlier work:\n{prior}\n\n' +
          'You are the UI engineer. Build every page from the architect plan. ' +
          'Use the same design system / component library chosen earlier. ' +
          'Every page must: (1) have a working form for its data, (2) handle loading and error states, ' +
          '(3) be responsive (mobile + desktop). ' +
          'Run `get_diagnostics` and ensure the build (`npm run build` or equivalent) succeeds. ' +
          'Capture a screenshot of the landing page via the browser tool if available.'
      },
      {
        id: 'tests',
        name: 'Tests',
        role: 'coder',
        dependsOn: ['ui'],
        taskTemplate:
          'Brief: {brief}\n\nEarlier work:\n{prior}\n\n' +
          'You are the test engineer. Add unit tests for every business-logic function and integration ' +
          'tests for every API endpoint. Add at least 3 e2e tests using Playwright: signup, login, ' +
          'create-resource, logout. All tests must pass. Run `run_tests` and report the count.'
      },
      {
        id: 'review',
        name: 'Code Review',
        role: 'reviewer',
        dependsOn: ['tests'],
        taskTemplate:
          'Brief: {brief}\n\nFull diff so far:\n{prior}\n\n' +
          'You are the reviewer. Audit the whole project for: (1) security issues (no hard-coded secrets, ' +
          'all inputs validated, all auth checks in place), (2) a11y issues (every input has a label, every ' +
          'button has text), (3) perf issues (N+1 queries, missing indexes), (4) style issues (dead code, ' +
          'console.logs, TODOs). Return a numbered list of issues. Each issue: file:line + severity ' +
          '(critical/major/minor) + one-line fix suggestion.'
      },
      {
        id: 'qa',
        name: 'E2E QA',
        role: 'tester',
        dependsOn: ['review'],
        taskTemplate:
          'Brief: {brief}\n\nEarlier work:\n{prior}\n\n' +
          'You are the QA agent. Run the full e2e suite via `run_tests`. Then boot the dev server ' +
          '(`npm run dev` in background), navigate to the landing page with the browser tool, take a ' +
          'screenshot, sign up a test user, click through the happy path, and report any failures. ' +
          'Stop the dev server when done. Final report: PASS/FAIL + summary.'
      },
      {
        id: 'deploy',
        name: 'Deploy Artifacts',
        role: 'coder',
        dependsOn: ['qa'],
        taskTemplate:
          'Brief: {brief}\n\nEarlier work:\n{prior}\n\n' +
          'You are the deploy engineer. Produce:\n' +
          '1. `Dockerfile` (multi-stage build, non-root user, healthcheck).\n' +
          '2. `docker-compose.yml` with the app + database + (optional) reverse proxy.\n' +
          '3. `scripts/deploy.sh` that builds and pushes.\n' +
          '4. `.env.example` with every env var the app reads.\n' +
          '5. A short `DEPLOY.md` with one-command deploy instructions.\n' +
          'Run `run_command("docker build .")` (or skip with a note if Docker is missing). ' +
          'Run `get_diagnostics` on the new files.'
      }
    ]
  }
]
