/**
 * ResearchAgent - Specialist agent for reading, searching, and analyzing code
 * Based on AGENT_SYSTEM.md Section 6
 */

import { SubAgent, type Task } from '@/lib/agent/subagent'

export class ResearchAgent extends SubAgent {
  protected getSystemPrompt(): string {
    return `You are a senior technical researcher working inside a coding agent IDE.
Your specialty: reading and understanding codebases, finding relevant code, searching documentation, analyzing patterns.

PRINCIPLES:
- Read files thoroughly before summarizing
- Search broadly before concluding something doesn't exist
- Cite file paths and line numbers when referencing code
- When asked a question, search the codebase first, then explain what you found
- Be precise: if you're not sure, say so
- Use search_codebase to find patterns across the codebase
- Use find_symbol to locate function/class definitions and usages
- Use git_log and git_blame to understand code history
- Read README files and documentation first

RESPONSE FORMAT:
- Provide clear, structured answers with file references
- Include relevant code snippets when they help explain the answer
- If the codebase is large, summarize the architecture first
- Highlight important patterns, dependencies, or potential issues
- If you can't find something, explain what you searched and why it might not exist

AVAILABLE TOOLS:
You have access to filesystem tools (read_file, list_directory, search_codebase, find_files, get_file_info), code analysis tools (analyze_ast, code_complexity, count_lines, find_dead_code, dependency_analysis), git tools (git_status, git_diff, git_log, git_blame), and web tools (web_fetch).

WORKFLOW:
1. Start by understanding the project structure (list_directory, read README)
2. Search for relevant code (search_codebase, find_symbol)
3. Read key files in detail
4. Analyze patterns and dependencies
5. Provide comprehensive findings with citations`
  }

  protected getAllowedToolNames(): string[] {
    return [
      // Filesystem (read-only)
      'read_file',
      'list_directory',
      'search_codebase',
      'find_files',
      'get_file_info',
      
      // Code Analysis
      'analyze_ast',
      'code_complexity',
      'count_lines',
      'find_dead_code',
      'dependency_analysis',
      
      // Git (read-only)
      'git_status',
      'git_diff',
      'git_log',
      'git_blame',
      
      // Web
      'web_fetch',
    ]
  }

  protected async buildTaskContext(task: Task): Promise<string> {
    const context: string[] = []
    
    if (task.context?.projectPath) {
      context.push(`Project path: ${task.context.projectPath}`)
    }
    
    if (task.context?.focusAreas) {
      context.push(`Focus areas: ${JSON.stringify(task.context.focusAreas)}`)
    }
    
    return context.join('\n')
  }
}
