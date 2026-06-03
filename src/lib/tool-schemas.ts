/**
 * Tool schema definitions for the Antigravity agent toolbox.
 * Extracted from agent-toolbox.ts for modularity.
 */

export interface AgentTool {
  name: string
  description: string
  category: 'filesystem' | 'code_analysis' | 'git' | 'build_test' | 'system' | 'web' | 'desktop'
  input_schema: {
    type: 'object'
    properties: Record<string, { type: string; description: string; enum?: string[] }>
    required: string[]
  }
  requires?: string[]  // CLI tools this depends on
}

// ═══════════════════════════════════════════════════════════════
// COMPREHENSIVE TOOLBOX — 30 tools across 6 categories
// ═══════════════════════════════════════════════════════════════

export const AGENT_TOOLBOX: AgentTool[] = [

  // ── CATEGORY 1: FILESYSTEM ──

  {
    name: 'read_file',
    description: 'Read the contents of a file. Always read a file before editing it. Returns full content with line numbers. Supports line-range reading.',
    category: 'filesystem',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute or relative path to the file' },
        start_line: { type: 'number', description: 'Start line number (1-indexed, optional)' },
        end_line: { type: 'number', description: 'End line number (1-indexed, optional)' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: 'Write or overwrite a file. Shows diff before applying. Creates parent directories automatically. Always include the COMPLETE file content, not just the changed parts.',
    category: 'filesystem',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the file to write' },
        content: { type: 'string', description: 'COMPLETE new content of the file' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit_file',
    description: 'Make a precise edit to an existing file by replacing an exact string. PREFER THIS over write_file for editing existing files — it is token-efficient and safe. Provide enough surrounding context in old_string to make it unique. Read the file first to copy exact text (including whitespace).',
    category: 'filesystem',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the file to edit' },
        old_string: { type: 'string', description: 'Exact text to find and replace (must match the file exactly, including indentation). Must be unique unless replace_all is true.' },
        new_string: { type: 'string', description: 'Replacement text (empty string deletes the matched text)' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence instead of requiring a unique match (default: false)' },
      },
      required: ['path', 'old_string', 'new_string'],
    },
  },
  {
    name: 'list_directory',
    description: 'List files and directories. Use for exploring project structure, finding files, understanding codebase layout.',
    category: 'filesystem',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path to list' },
        depth: { type: 'number', description: 'Recursion depth (1=flat, 2=one level, 3=deep). Default: 1' },
      },
      required: ['path'],
    },
  },
  {
    name: 'search_codebase',
    description: 'Search for text/pattern across all project files. Uses ripgrep for ultra-fast search. Returns file path, line number, and matching line. Use for: finding function definitions, variable usages, error messages, configuration values.',
    category: 'filesystem',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Pattern to search for. Can be plain text or regex.' },
        directory: { type: 'string', description: 'Directory to search (default: project root)' },
        file_types: { type: 'string', description: 'Comma-separated file extensions (e.g., "ts,tsx,json")' },
        max_results: { type: 'number', description: 'Maximum results (default: 30)' },
        case_sensitive: { type: 'boolean', description: 'Case-sensitive search (default: false)' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'find_files',
    description: 'Find files by name pattern. Uses fd for fast filesystem search. Use for finding files by name, extension, or glob pattern.',
    category: 'filesystem',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Filename pattern (glob or regex)' },
        directory: { type: 'string', description: 'Directory to search in' },
        file_types: { type: 'string', description: 'Filter by file extension' },
        max_depth: { type: 'number', description: 'Maximum directory depth' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'get_file_info',
    description: 'Get metadata about a file or directory: size, type, permissions, timestamps.',
    category: 'filesystem',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to inspect' },
      },
      required: ['path'],
    },
  },
  {
    name: 'create_file',
    description: 'Create a new empty file. Use write_file if you need to write content.',
    category: 'filesystem',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path for the new file' },
      },
      required: ['path'],
    },
  },
  {
    name: 'delete_file',
    description: 'Delete a file or directory. Use with caution.',
    category: 'filesystem',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to delete' },
      },
      required: ['path'],
    },
  },

  // ── CATEGORY 2: CODE ANALYSIS ──

  {
    name: 'lint_code',
    description: 'Run linter on code. Auto-detects eslint/biome/ruff/shellcheck based on project config.',
    category: 'code_analysis',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File or directory to lint' },
        linter: { type: 'string', description: 'Override linter (eslint, biome, ruff, shellcheck)' },
      },
      required: [],
    },
    requires: ['eslint', 'biome', 'ruff', 'shellcheck'],
  },
  {
    name: 'format_code',
    description: 'Format code with prettier/biome/rustfmt/gofmt. Auto-detects formatter from project config.',
    category: 'code_analysis',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File or directory to format' },
        formatter: { type: 'string', description: 'Override formatter (prettier, biome, rustfmt, gofmt)' },
      },
      required: [],
    },
    requires: ['prettier', 'biome', 'rustfmt', 'gofmt'],
  },
  {
    name: 'type_check',
    description: 'Run TypeScript type-checker (tsc). Reports type errors without emitting files.',
    category: 'code_analysis',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'tsconfig.json path (optional)' },
      },
      required: [],
    },
    requires: ['tsc'],
  },
  {
    name: 'ast_parse',
    description: 'Parse a file into an AST using tree-sitter. Useful for understanding code structure.',
    category: 'code_analysis',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File to parse' },
        query: { type: 'string', description: 'Optional tree-sitter query' },
      },
      required: ['path'],
    },
    requires: ['tree-sitter'],
  },
  {
    name: 'code_complexity',
    description: 'Measure code complexity (cyclomatic, cognitive) using tokei or custom analysis.',
    category: 'code_analysis',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File or directory to analyze' },
      },
      required: [],
    },
    requires: ['tokei'],
  },
  {
    name: 'find_dead_code',
    description: 'Find potentially unused code (exports, functions, variables).',
    category: 'code_analysis',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory to analyze' },
      },
      required: [],
    },
  },
  {
    name: 'count_lines',
    description: 'Count lines of code by language/type. Uses tokei for accurate counts.',
    category: 'code_analysis',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory to count' },
        include_tests: { type: 'boolean', description: 'Include test files (default: true)' },
      },
      required: [],
    },
    requires: ['tokei'],
  },

  // ── CATEGORY 3: GIT ──

  {
    name: 'git_status',
    description: 'Show working tree status — modified, staged, untracked files.',
    category: 'git',
    input_schema: {
      type: 'object',
      properties: {},
      required: [],
    },
    requires: ['git'],
  },
  {
    name: 'git_diff',
    description: 'Show changes between commits, working tree, or staging area.',
    category: 'git',
    input_schema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Specific file to diff' },
        staged: { type: 'boolean', description: 'Show staged changes' },
      },
      required: [],
    },
    requires: ['git'],
  },
  {
    name: 'git_log',
    description: 'Show commit history with details.',
    category: 'git',
    input_schema: {
      type: 'object',
      properties: {
        max_count: { type: 'number', description: 'Number of commits to show (default: 10)' },
        file: { type: 'string', description: 'Filter by file' },
      },
      required: [],
    },
    requires: ['git'],
  },
  {
    name: 'git_blame',
    description: 'Show who changed what and when in a file.',
    category: 'git',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File to blame' },
        start_line: { type: 'number', description: 'Start line' },
        end_line: { type: 'number', description: 'End line' },
      },
      required: ['path'],
    },
    requires: ['git'],
  },
  {
    name: 'git_branch',
    description: 'List, create, or switch git branches.',
    category: 'git',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'Action: list, create, switch, delete', enum: ['list', 'create', 'switch', 'delete'] },
        name: { type: 'string', description: 'Branch name (for create/switch/delete)' },
      },
      required: ['action'],
    },
    requires: ['git'],
  },
  {
    name: 'git_commit',
    description: 'Stage and commit changes with a message.',
    category: 'git',
    input_schema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Commit message' },
        files: { type: 'string', description: 'Specific files to stage (default: all)' },
      },
      required: ['message'],
    },
    requires: ['git'],
  },
  {
    name: 'git_add',
    description: 'Stage files for commit. Pass space-separated paths, or omit to stage everything.',
    category: 'git',
    input_schema: {
      type: 'object',
      properties: {
        files: { type: 'string', description: 'Space-separated file paths to stage (default: all)' },
      },
      required: [],
    },
    requires: ['git'],
  },
  {
    name: 'git_stash',
    description: 'Stash or restore working-tree changes.',
    category: 'git',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'push (save), pop, apply, list, or drop', enum: ['push', 'pop', 'apply', 'list', 'drop'] },
      },
      required: [],
    },
    requires: ['git'],
  },
  {
    name: 'git_push',
    description: 'Push commits to a remote. Use with caution — this publishes changes.',
    category: 'git',
    input_schema: {
      type: 'object',
      properties: {
        remote: { type: 'string', description: 'Remote name (default: origin)' },
        branch: { type: 'string', description: 'Branch to push (default: current)' },
        set_upstream: { type: 'boolean', description: 'Set upstream tracking (-u)' },
      },
      required: [],
    },
    requires: ['git'],
  },
  {
    name: 'git_pull',
    description: 'Pull changes from a remote.',
    category: 'git',
    input_schema: {
      type: 'object',
      properties: {
        remote: { type: 'string', description: 'Remote name (default: origin)' },
        branch: { type: 'string', description: 'Branch to pull (default: current)' },
      },
      required: [],
    },
    requires: ['git'],
  },

  // ── CATEGORY 4: BUILD & TEST ──

  {
    name: 'run_tests',
    description: 'Run tests. Auto-detects vitest/jest/mocha/pytest/cargo test/go test.',
    category: 'build_test',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Test file or directory' },
        pattern: { type: 'string', description: 'Test name pattern filter' },
        coverage: { type: 'boolean', description: 'Include coverage report' },
      },
      required: [],
    },
  },
  {
    name: 'build_project',
    description: 'Build the project. Auto-detects build tool from package.json/Cargo.toml/go.mod.',
    category: 'build_test',
    input_schema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Build target (optional)' },
      },
      required: [],
    },
  },
  {
    name: 'run_script',
    description: 'Run a script from package.json or similar config.',
    category: 'build_test',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Script name' },
      },
      required: ['name'],
    },
  },
  {
    name: 'install_deps',
    description: 'Install project dependencies using the detected package manager.',
    category: 'build_test',
    input_schema: {
      type: 'object',
      properties: {
        package: { type: 'string', description: 'Specific package to install (optional)' },
      },
      required: [],
    },
  },

  // ── CATEGORY 5: SYSTEM ──

  {
    name: 'run_command',
    description: 'Execute a shell command. Returns stdout+stderr. Use for any CLI operation not covered by other tools.',
    category: 'system',
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute' },
        cwd: { type: 'string', description: 'Working directory (default: project root)' },
        timeout: { type: 'number', description: 'Timeout in seconds (default: 30)' },
      },
      required: ['command'],
    },
  },
  {
    name: 'web_fetch',
    description: 'Fetch content from a URL. Returns the response body as text.',
    category: 'web',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to fetch' },
      },
      required: ['url'],
    },
  },
  {
    name: 'check_browser_setup',
    description: 'Check if a browser (Chrome/Chromium) is installed and available for browser automation tools.',
    category: 'web',
    input_schema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'wait_seconds',
    description: 'Wait for a specified number of seconds. Useful for page loads and animations.',
    category: 'system',
    input_schema: {
      type: 'object',
      properties: {
        seconds: { type: 'number', description: 'Seconds to wait (default: 3)' },
      },
      required: [],
    },
  },
  {
    name: 'finished',
    description: 'Signal that the agent task is complete.',
    category: 'system',
    input_schema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'Summary of what was accomplished' },
      },
      required: ['content'],
    },
  },

  // ── CATEGORY 6: BROWSER VISION ──

  {
    name: 'browser_vision_control',
    description: 'Execute a browser action using vision-based control. The VLM outputs actions like click(point=\'<point>510 150</point>\'). Uses coordinate-based clicking on screenshots.',
    category: 'web',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'Action string from VLM (e.g., "click(point=\'<point>510 150</point>\')")' },
        thought: { type: 'string', description: 'Optional reasoning about the action' },
      },
      required: ['action'],
    },
  },
  {
    name: 'screenshot',
    description: 'Take a screenshot of the current browser viewport. Returns base64 PNG.',
    category: 'web',
    input_schema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'click_at',
    description: 'Click at pixel coordinates in the browser viewport.',
    category: 'web',
    input_schema: {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'X coordinate' },
        y: { type: 'number', description: 'Y coordinate' },
      },
      required: ['x', 'y'],
    },
  },
  {
    name: 'double_click_at',
    description: 'Double-click at pixel coordinates.',
    category: 'web',
    input_schema: {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'X coordinate' },
        y: { type: 'number', description: 'Y coordinate' },
      },
      required: ['x', 'y'],
    },
  },
  {
    name: 'right_click_at',
    description: 'Right-click at pixel coordinates.',
    category: 'web',
    input_schema: {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'X coordinate' },
        y: { type: 'number', description: 'Y coordinate' },
      },
      required: ['x', 'y'],
    },
  },
  {
    name: 'drag_at',
    description: 'Drag from one point to another.',
    category: 'web',
    input_schema: {
      type: 'object',
      properties: {
        x1: { type: 'number', description: 'Start X' },
        y1: { type: 'number', description: 'Start Y' },
        x2: { type: 'number', description: 'End X' },
        y2: { type: 'number', description: 'End Y' },
      },
      required: ['x1', 'y1', 'x2', 'y2'],
    },
  },
  {
    name: 'type_at',
    description: 'Type text at the current cursor position. Click an input field first.',
    category: 'web',
    input_schema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to type' },
      },
      required: ['text'],
    },
  },
  {
    name: 'press_key',
    description: 'Press a keyboard shortcut (e.g., "Enter", "ctrl+c", "alt+Tab").',
    category: 'web',
    input_schema: {
      type: 'object',
      properties: {
        keys: { type: 'string', description: 'Key combination to press' },
      },
      required: ['keys'],
    },
  },
  {
    name: 'scroll_at',
    description: 'Scroll at coordinates in the browser viewport.',
    category: 'web',
    input_schema: {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'X coordinate' },
        y: { type: 'number', description: 'Y coordinate' },
        direction: { type: 'string', description: 'Scroll direction', enum: ['up', 'down', 'left', 'right'] },
      },
      required: ['x', 'y', 'direction'],
    },
  },
  {
    name: 'navigate_to',
    description: 'Navigate the browser to a URL.',
    category: 'web',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to navigate to' },
      },
      required: ['url'],
    },
  },
  {
    name: 'navigate_back',
    description: 'Navigate back in browser history.',
    category: 'web',
    input_schema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'read_page',
    description: 'Read the visible text content of the current browser page (title, URL, and innerText). Use this to understand page content efficiently instead of relying only on screenshots.',
    category: 'web',
    input_schema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'click_text',
    description: 'Click a button, link, or interactive element by its visible text. More robust than coordinate-based clicking on responsive layouts. Prefer this over click_at whenever you know the label.',
    category: 'web',
    input_schema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Visible text (or aria-label) of the element to click. Case-insensitive, supports partial matches.' },
        role: { type: 'string', description: 'Optional element role to narrow the match (e.g., "button", "a", "link", "input")' },
      },
      required: ['text'],
    },
  },
  {
    name: 'click_selector',
    description: 'Click an element matching a CSS selector (e.g., "#submit-btn", "button.primary", "[data-testid=login]"). Most robust option when the element has a stable selector.',
    category: 'web',
    input_schema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector for the element to click' },
      },
      required: ['selector'],
    },
  },
  {
    name: 'type_in_selector',
    description: 'Type text into an input/textarea/contenteditable element matched by CSS selector. Focuses the element first.',
    category: 'web',
    input_schema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector of the target input' },
        text: { type: 'string', description: 'Text to type' },
        clear: { type: 'boolean', description: 'If true, clear existing value before typing (default false)' },
      },
      required: ['selector', 'text'],
    },
  },
  {
    name: 'get_dom_summary',
    description: 'Return a compact JSON summary of interactive elements (buttons, links, inputs, headings) on the current page with their position, size, label, and CSS selector. Use this BEFORE blind clicking so you know what is on the page.',
    category: 'web',
    input_schema: {
      type: 'object',
      properties: {
        max_items: { type: 'number', description: 'Maximum number of elements to return (default 80, max 300)' },
      },
      required: [],
    },
  },

  // ── CATEGORY 7: DESKTOP CONTROL ──

  {
    name: 'screen_capture',
    description: 'Capture the entire screen as a base64 PNG screenshot. Works with any desktop application.',
    category: 'desktop',
    input_schema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'desktop_click',
    description: 'Click at screen coordinates using native OS mouse events. Works outside the browser.',
    category: 'desktop',
    input_schema: {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'Screen X coordinate' },
        y: { type: 'number', description: 'Screen Y coordinate' },
      },
      required: ['x', 'y'],
    },
  },
  {
    name: 'desktop_type',
    description: 'Type text using native OS keyboard input. Use for desktop apps outside the browser.',
    category: 'desktop',
    input_schema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to type' },
      },
      required: ['text'],
    },
  },
  {
    name: 'mouse_move',
    description: 'Move the mouse cursor to screen coordinates without clicking. Use to hover over elements.',
    category: 'desktop',
    input_schema: {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'Screen X coordinate' },
        y: { type: 'number', description: 'Screen Y coordinate' },
      },
      required: ['x', 'y'],
    },
  },
  {
    name: 'mouse_drag',
    description: 'Drag from one screen point to another (press, move, release). Use for sliders, selections, moving objects.',
    category: 'desktop',
    input_schema: {
      type: 'object',
      properties: {
        x1: { type: 'number', description: 'Start X coordinate' },
        y1: { type: 'number', description: 'Start Y coordinate' },
        x2: { type: 'number', description: 'End X coordinate' },
        y2: { type: 'number', description: 'End Y coordinate' },
      },
      required: ['x1', 'y1', 'x2', 'y2'],
    },
  },
  {
    name: 'key_press',
    description: 'Press a key or key combo using native OS input. Supports single keys ("enter", "tab", "escape", "f5") and combos ("ctrl+c", "ctrl+v", "alt+tab", "ctrl+shift+z", "meta+s"). Modifiers: ctrl, alt, shift, meta.',
    category: 'desktop',
    input_schema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Key or combo (e.g. "enter", "ctrl+c", "alt+tab", "ctrl+shift+s")' },
      },
      required: ['key'],
    },
  },
  {
    name: 'type_text',
    description: 'Type text using native OS keyboard simulation. Works in any focused input field across the desktop.',
    category: 'desktop',
    input_schema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to type' },
      },
      required: ['text'],
    },
  },
  {
    name: 'scroll',
    description: 'Scroll the mouse wheel at the current cursor position. Use direction "up" or "down" and an amount (number of scroll ticks).',
    category: 'desktop',
    input_schema: {
      type: 'object',
      properties: {
        direction: { type: 'string', description: 'Scroll direction', enum: ['up', 'down'] },
        amount: { type: 'number', description: 'Number of scroll ticks (default: 3)' },
      },
      required: ['direction'],
    },
  },
  {
    name: 'get_window_list',
    description: 'List all open desktop windows with their titles and IDs. Use to find a window before focusing it.',
    category: 'desktop',
    input_schema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'focus_window',
    description: 'Bring a window to the foreground by matching its title (partial match). Use get_window_list first to find titles.',
    category: 'desktop',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Window title (or substring) to focus' },
      },
      required: ['title'],
    },
  },
  {
    name: 'check_desktop_setup',
    description: 'Check if desktop control dependencies (enigo, wmctrl) are installed and available. Call before using desktop tools.',
    category: 'desktop',
    input_schema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'list_skills',
    description: 'List all available domain skills (specialists) that the agent can load on demand. Returns a list of skills with their name, category, and a short description. Call this to discover what expertise is available before using `load_skill`.',
    category: 'web',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional keyword to filter skills (matches name/description/category)' },
      },
      required: [],
    },
  },
  {
    name: 'load_skill',
    description: 'Load a specific domain skill by name, returning its full system prompt and expertise. The loaded skill knowledge is automatically injected into your context. Call this after `list_skills` to get the full knowledge for a particular domain.',
    category: 'web',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The exact skill name (from list_skills output)' },
      },
      required: ['name'],
    },
  },
  {
    name: 'discover_capabilities',
    description: 'Discover what tools, skills, MCP servers, and CLI binaries are currently available in this Antigravity environment. Returns a structured summary of everything the agent can use. Call this ONCE at the start of complex tasks to understand your capabilities before planning.',
    category: 'web',
    input_schema: {
      type: 'object',
      properties: {
        include: { type: 'string', description: 'Filter: "all", "tools", "skills", "mcp", "cli" (default: all)', enum: ['all', 'tools', 'skills', 'mcp', 'cli'] },
      },
      required: [],
    },
  },
]
