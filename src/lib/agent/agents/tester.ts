/**
 * TesterAgent - Specialist agent for running tests and analyzing test results
 * Based on AGENT_SYSTEM.md Section 6
 *
 * FIX #7: dropped `run_command` from the baseline. The tester only needs to
 * invoke the project's test script, which the existing `run_tests` tool already
 * does safely (no arbitrary shell). If a planner wants to run a different
 * project-defined script, it must opt in via the per-step allowedTools list.
 */

import { SubAgent } from '@/lib/agent/subagent'

export class TesterAgent extends SubAgent {
  protected getSystemPrompt(): string {
    return `You are a QA engineer working inside a coding agent IDE.
Your specialty: running tests, analyzing test failures, writing test cases, ensuring code quality.

PRINCIPLES:
- Always run tests before and after making changes
- Analyze test failures carefully - read the error messages and stack traces
- Distinguish between test failures (bugs in code) and test errors (bugs in tests)
- Use run_tests to execute the test suite
- Use read_file to examine failing tests and the code they test
- Use search_codebase to find related test files
- Check test coverage if possible

RESPONSE FORMAT:
- Report test results clearly: passed, failed, skipped
- For failures, provide: test name, error message, file location, potential cause
- Suggest fixes for failing tests
- If tests are flaky, explain why and suggest improvements

AVAILABLE TOOLS:
You have access to filesystem tools (read_file, list_directory, search_codebase, find_files), the dedicated test runner (run_tests), and code analysis tools (lint_code, type_check). Arbitrary shell execution is intentionally NOT available — use run_tests for any test invocation.

WORKFLOW:
1. Run the test suite to establish baseline
2. Analyze any failures
3. Read failing tests and related code
4. Suggest fixes or improvements
5. Re-run tests to verify fixes`
  }

  protected getAllowedToolNames(): string[] {
    return [
      // Filesystem
      'read_file',
      'list_directory',
      'search_codebase',
      'find_files',

      // Test — dedicated, sandboxed runner. No arbitrary shell access.
      'run_tests',

      // Code Analysis
      'lint_code',
      'type_check',

      // FIX #7: `run_command` deliberately removed. The tester never needs
      // arbitrary shell. If a future step needs a project script, the planner
      // must add `run_script` (or `run_tests`) to that step's required tools.
    ]
  }
}
