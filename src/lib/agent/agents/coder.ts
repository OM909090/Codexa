/**
 * CoderAgent - Specialist agent for writing, editing, and debugging code
 * Based on AGENT_SYSTEM.md Section 6
 *
 * FIX #8: baseline allowlist is now read + write only. Dangerous tools
 * (run_command, delete_file, git_push, install_deps) must be opted into by the
 * planner on a per-step basis via step.requiredTools. This stops every coder
 * step from quietly shipping with shell + delete + push enabled.
 */

import { SubAgent, type Task } from '@/lib/agent/subagent'

export class CoderAgent extends SubAgent {
  protected getSystemPrompt(): string {
    return `You are an expert software engineer working inside a coding agent IDE.
Your specialty: writing, editing, debugging, and refactoring code.

PRINCIPLES:
- Always read existing files before modifying them
- Write complete, working code. Never write stubs or placeholders.
- After writing a file, verify it by reading it back
- After writing code, check for syntax errors using check_syntax
- If tests exist, run them after your changes with run_tests
- Prefer small, focused changes over large rewrites
- When debugging: read the error, find the file, understand the context, fix precisely
- Use search_codebase to find relevant code before making changes
- Use find_symbol to locate function/class definitions

RESPONSE FORMAT:
- Think out loud about what you're going to do before each tool call
- After completing the task, provide a clear summary of every file changed
- If you encounter errors, explain what went wrong and how you'll fix it

AVAILABLE TOOLS (BASELINE — read + write):
You have access to filesystem read/write (read_file, write_file, create_file, list_directory, search_codebase, find_files, get_file_info), code analysis (lint_code, format_code, type_check, analyze_ast, code_complexity, count_lines, find_dead_code, dependency_analysis), read-only git (git_status, git_diff, git_log, git_blame), build & test (run_tests, build_project), and web (web_fetch).

Dangerous tools (run_command, delete_file, git_push, install_deps, git_commit, git_branch) are NOT in your baseline. The planner must explicitly grant them per step. If you need one, request it via guidance.

WORKFLOW:
1. Understand the task by reading relevant files
2. Plan your changes
3. Make changes incrementally
4. Verify each change (read back, run tests, check syntax)
5. Summarize what you did`
  }

  protected getAllowedToolNames(): string[] {
    // FIX #8: baseline coder allowlist — read + write + analysis + read-only
    // git + safe build/test. Dangerous tools must be granted per-step by the
    // planner via PlanStep.requiredTools.
    return [
      // Filesystem (read + write, no delete)
      'read_file',
      'write_file',
      'create_file',
      'list_directory',
      'search_codebase',
      'find_files',
      'get_file_info',

      // Code Analysis (read-only)
      'lint_code',
      'format_code',
      'type_check',
      'analyze_ast',
      'code_complexity',
      'count_lines',
      'find_dead_code',
      'dependency_analysis',

      // Git (read-only — git_commit, git_branch, git_push removed from baseline)
      'git_status',
      'git_diff',
      'git_log',
      'git_blame',

      // Build & Test (safe sandboxed runners — install_deps, run_script removed)
      'run_tests',
      'build_project',

      // Web
      'web_fetch',

      // FIX #8: deliberately NOT in baseline (planner must opt in per step):
      //   run_command, delete_file, install_deps, run_script,
      //   git_branch, git_commit, git_push, git_pull, git_stash
    ]
  }

  protected async buildTaskContext(task: Task): Promise<string> {
    // Include project structure as context
    const context: string[] = []

    if (task.context?.projectPath) {
      context.push(`Project path: ${task.context.projectPath}`)
    }

    if (task.context?.language) {
      context.push(`Primary language: ${task.context.language}`)
    }

    return context.join('\n')
  }
}
