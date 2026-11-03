# Requirements Document

## Introduction

The code-workspace-hardening feature consolidates the existing Code Workspace of this repository into a mapped, tested, and hardened surface. The Code Workspace comprises the renderer CodeWorkspace view with explorer tree, editor tabs, Monaco editor, diff view, reconcile action, swarm/browser/file/whiteboard panes, terminal pane, recents list, and composer, plus main-process services for workspace switching, per-session agent workspaces, context assembly with compaction, context ledger, jailed file/search/shell/swarm tools, tool registry authorization, file service, and session-scoped chat and streaming isolation.

This spec maps every existing workspace capability, records known gaps and bugs, and defines new required behavior for batch file reading, agent context optimization, no-leak guarantees across sessions and workspaces, proof that simultaneous agents do not collide or leak outputs, and very small missing code-workspace micro-features expected of a code workspace.

## Glossary

- **Explorer**: Renderer tree component rendering FileService directory listings with expansion, selection, and filter.
- **Tab_Manager**: Renderer controller owning open editor tabs and Editor_Buffer lifecycle including dirty state.
- **Editor_Buffer**: In-memory representation of an open file with path, text, dirty flag, and cursor offset.
- **Monaco_Editor**: Embedded code editor instance providing syntax highlighting, editing, and cursor management.
- **Diff_Viewer**: Renderer tab displaying side-by-side original versus modified content.
- **Reconciler**: Renderer and service logic refreshing editor buffers from disk and merging external changes.
- **Terminal_Pane**: Renderer pane hosting shell PTY output and input for the active workspace.
- **Swarm_Panel**: Renderer pane displaying multi-agent status, tasks, and activity.
- **Browser_Pane**: Renderer pane displaying browser automation output for the active session.
- **File_Pane**: Renderer pane displaying file operation results for the active session.
- **Whiteboard_Pane**: Renderer pane for visual notes attached to the active session.
- **Recents_List**: Renderer list of recently opened files and workspaces with timestamps.
- **Composer**: Renderer input dispatching prompts to the active session.
- **Message_Router**: Renderer streaming filter delivering agent events only to the shown session.
- **Batch_Reader**: Shared logic and tool path reading 1 to 20 files in one call under concurrency and byte budgets.
- **File_Service**: Main-process service for directory listing, file read, and file write under workspace root.
- **FileTools**: Builtin agent tool exposing single and batched file reads and writes with jail checks.
- **SearchTools**: Builtin agent tool for text search scoped to workspace root.
- **ShellTools**: Builtin agent tool for shell execution under workspace policy.
- **SwarmTools**: Builtin agent tool for spawning and coordinating sub-agents.
- **Context_Assembler**: Main-process logic assembling prompt context under a token budget with compaction.
- **Context_Ledger**: Append-only record of context segments contributed per session for audit.
- **Agent_Workspace**: Per-session private plus shared directories under a workspace root with safeSegment naming.
- **Workspace_Service**: Main-process service for workspace switching with coalescing and tool policy enforcement.
- **Tool_Registry**: Registry governing tool visibility and execution authorization per surface.
- **Path_Validator**: Shared path jail validator rejecting escapes from workspace root.
- **Chat_Service**: Main-process chat store keyed by session identifier.
- **Isolation_Harness**: Automated test harness running concurrent agents in distinct sessions and verifying separation.
- **Session**: Single agent conversation identifier with private workspace segment and scoped keys.
- **Workspace**: Root directory bound to one project context with strict scope enforcement.

## Requirements

### Requirement 1: Explorer Tree Mapping
**User Story:** As a developer, I want a complete explorer tree, so that I can navigate project files accurately.
#### Acceptance Criteria
1. THE Explorer SHALL render all folders and files from the latest successful File_Service listing sorted with folders before files and then case-insensitive alphabetical by name within 1000ms for trees up to 5000 nodes, and preserve the expanded-collapsed state of each still-existing path across manual and automatic refreshes.
2. WHEN File_Service returns a node with truncated flag set to true, THE Explorer SHALL display a truncation indicator within the same row as the node label that identifies the node as partially listed while still displaying the returned children of that node.
3. WHEN a user enters 1 to 256 characters in the explorer filter box, THE Explorer SHALL within 200ms for trees up to 5000 nodes display only nodes whose full path contains the filter substring case-insensitively together with all ancestor folders of each matching node up to the root.
4. WHEN a user single-clicks, double-clicks, or presses Enter on a file node, THE Tab_Manager SHALL within 500ms open the file in a new editor tab if no tab exists for that file path or activate the existing tab for that file path and give it focus.
5. IF File_Service returns an access-denied error for a subtree, THEN THE Explorer SHALL display a non-expandable inline error node as a child of the subtree parent indicating access was denied while retaining all successfully listed nodes with their prior expansion state unchanged.
6. WHEN a user clears the explorer filter box to zero characters, THE Explorer SHALL restore the full unfiltered tree with the expansion state that existed before filtering within 200ms for trees up to 5000 nodes.
7. IF an active filter yields zero matching nodes, THEN THE Explorer SHALL display an empty-filter indicator in place of the tree and display no file or folder nodes.
8. IF the initial File_Service listing fails, THEN THE Explorer SHALL display a root-level error node indicating the listing failed while retaining any previously displayed tree with its expansion state unchanged, if a previous tree exists.

### Requirement 2: Tab and Buffer Management
**User Story:** As a developer, I want reliable tabs and buffers, so that I can edit multiple files without loss.
#### Acceptance Criteria
1. THE Tab_Manager SHALL maintain exactly one Editor_Buffer per distinct open file path, where each Editor_Buffer contains text content of 0 to 5,000,000 characters, a boolean dirty flag, and a cursor offset from 0 to text length inclusive.
2. WHEN a user closes a tab whose Editor_Buffer has dirty flag equal to false, THE Tab_Manager SHALL remove the tab from the open tab list and make the buffer unretrievable by file path within 100ms.
3. WHEN a user edits text in the active tab by typing, pasting, cutting, or deleting, THE Monaco_Editor SHALL set the dirty flag to true on the corresponding Editor_Buffer within 50ms.
4. WHEN a user invokes Save Single on a dirty buffer with dirty flag equal to true, THE Tab_Manager SHALL write the buffer text content to the file path through File_Service and set the dirty flag to false within 2000ms after File_Service acknowledges successful write, such that file content equals buffer text.
5. IF a file write fails validation, THEN THE Tab_Manager SHALL retain the dirty flag equal to true, preserve buffer text content unchanged, and display the validator message in the corresponding tab within 500ms.
6. WHEN a user opens a file path that already has an open tab, THE Tab_Manager SHALL focus the existing tab and SHALL NOT create a duplicate Editor_Buffer.
7. IF a user attempts to close a tab whose Editor_Buffer has dirty flag equal to true, THEN THE Tab_Manager SHALL retain the tab and Editor_Buffer with text content unchanged and display a prompt indicating unsaved changes with options to save, discard, or cancel.
8. IF a file write fails due to File_Service error or timeout exceeding 2000ms, THEN THE Tab_Manager SHALL retain the dirty flag equal to true, preserve buffer text content unchanged, and display an error message indicating save failure in the corresponding tab.

### Requirement 3: Monaco Editor Integration
**User Story:** As a developer, I want accurate highlighting and file cues, so that I can recognize file types rapidly.
#### Acceptance Criteria
1. THE Monaco_Editor SHALL apply language highlighting by setting the Monaco model language to the language identifier from the fileKind mapping for at least 30 distinct extensions including ts, tsx, js, jsx, json, md, py, rs, go, java, kt, kts, css, scss, html, xml, yaml, yml, toml, ini, sh, bash, sql, c, h, cpp, cs, php, rb, and swift, using case-insensitive matching of the substring after the last dot with kts as the Kotlin script variant.
2. WHEN a file path contains a dot and the lowercase substring after the last dot matches an entry in the fileKind mapping that defines an icon color, THE Explorer SHALL display the file node icon using that mapped icon color.
3. WHEN Monaco_Editor loads a file whose decoded text size is greater than 204800 bytes, THE Monaco_Editor SHALL within 1 second enable large-file mode by setting the language to plaintext and displaying a visible size notice indicating large-file mode and file size in kilobytes.
4. WHILE a buffer holds one or more unsaved changes, THE Tab_Manager SHALL display a dot marker on the corresponding tab.
5. IF Monaco_Editor fails to load a language grammar for a mapped language, THEN THE Monaco_Editor SHALL within 1 second fall back to plaintext while preserving file content unchanged and record a diagnostic log entry containing the missing grammar name.
6. IF a file extension is absent or not present in the fileKind mapping, THEN THE Monaco_Editor SHALL set the language to plaintext.
7. IF a file path has no mappable extension or the mapped entry defines no icon color, THEN THE Explorer SHALL display the default file icon.
8. WHEN a dirty buffer is saved or reverted to a clean state with zero unsaved changes, THE Tab_Manager SHALL remove the dot marker from the corresponding tab within 500 milliseconds.

### Requirement 4: Diff View and Reconcile
**User Story:** As a developer, I want diff and reconcile behavior, so that I can review and accept external changes safely.
#### Acceptance Criteria
1. WHILE the diff tab for a buffer is open, THE Diff_Viewer SHALL display the last-read disk content in one pane and the current buffer content in an adjacent pane with a marker on each added, removed, and modified line.
2. WHEN a user opens the diff tab for a dirty buffer, THE Diff_Viewer SHALL complete line-difference computation and display change markers within 500ms for files with up to 5000 lines.
3. WHEN a user invokes Reconcile, THE Reconciler SHALL re-read disk content for each open buffer using batched reads with concurrency limit 6 and update clean buffers to match disk content without modifying dirty buffers.
4. WHILE Reconcile runs, THE Reconciler SHALL display a per-file progress status of pending, reading, comparing, complete, or failed for each file under reconciliation and retain the final status until Reconcile completes.
5. IF disk content differs from the last-read disk snapshot for a buffer holding unsaved edits at Reconcile time, THEN THE Reconciler SHALL preserve the buffer edits unchanged and surface a merge choice offering keep-buffer, load-disk, and compare-in-diff options for the file.
6. IF diff computation for a file exceeding 5000 lines cannot complete within 500ms, THEN THE Diff_Viewer SHALL display a progress indication and display change markers upon completion without blocking editor input.
7. IF disk content cannot be read during Reconcile because the file was deleted or is unreadable, THEN THE Reconciler SHALL retain the buffer content unchanged, mark the file status as failed, and surface an error indication identifying the unreadable file.

### Requirement 5: Auxiliary Panes Mapping
**User Story:** As a developer, I want terminal, swarm, browser, file, whiteboard, recents, and composer panes mapped, so that I understand full workspace behavior.
#### Acceptance Criteria
1. THE Terminal_Pane SHALL route shell input and output to the shell process whose working directory equals the active workspace root path and display the active workspace name exactly in the pane header.
2. THE Swarm_Panel SHALL display for the active session identifier each sub-agent identifier with its current task state and completion count as a non-negative integer from 0 to 999999, show only entries whose session identifier equals the active session identifier, and show zero entries when the active session has no sub-agents.
3. THE Browser_Pane SHALL display only browser automation result entries whose session identifier equals the active session identifier, hide entries for all other session identifiers, and show zero entries when the active session has no results.
4. THE File_Pane SHALL display only file operation result entries whose session identifier equals the active session identifier, hide entries for all other session identifiers, and show zero entries when the active session has no results.
5. WHEN a user switches sessions, THE Message_Router SHALL deliver only agent stream events whose session identifier equals the shown session identifier to the shown session view.
6. THE Recents_List SHALL store a maximum of 20 entries where each entry contains a file path of 1 to 1024 characters and a timestamp, order entries by timestamp descending with most-recent first, update the timestamp and move the entry to first position when an existing path is re-added without creating a duplicate, and evict the oldest entry when a 21st distinct path is added.
7. WHEN a user submits text of 1 to 20000 characters excluding whitespace-only text in Composer, THE Composer SHALL forward that exact text with the active session identifier to Chat_Service.
8. IF a user submits empty or whitespace-only text in Composer, THEN THE Composer SHALL suppress dispatch to Chat_Service, preserve the active session identifier unchanged, and display an error indication that submission requires non-whitespace text.
9. THE Whiteboard_Pane SHALL display only whiteboard content whose session identifier equals the active session identifier, hide content for all other session identifiers, and show an empty state when the active session has no whiteboard content.

### Requirement 6: Batch File Reading
**User Story:** As an agent developer, I want batch reading of files, so that I can load multiple files with bounded cost.
#### Acceptance Criteria
1. WHEN Batch_Reader receives 1 to 20 paths in one request, THE Batch_Reader SHALL return a response array with one entry per requested path within 5 seconds for total payloads up to 5MB, where each entry contains the requested path, a per-file status of succeeded, authorization-error, not-found, or unreadable, file content when status is succeeded, empty content otherwise, and a truncated flag set to true only when budget truncation applies.
2. WHILE accumulated content bytes exceed the 5MB total budget, THE Batch_Reader SHALL include file contents in request order up to the 5MB budget, include only leading bytes up to the remaining budget for the first file that would exceed the budget, return empty content for all subsequent entries, and set the truncated flag to true for the partially included entry and all subsequent entries.
3. IF a requested path fails jail validation, THEN THE Batch_Reader SHALL return a per-file error indicating authorization failure for that entry with empty content and continue processing the remaining paths in request order without aborting the batch.
4. THE Batch_Reader SHALL preserve request order in the response array such that the response entry at index N corresponds to the requested path at index N.
5. IF more than 20 paths arrive in one request, THEN THE Batch_Reader SHALL reject the entire request without reading any files and return an error indicating the 20-path maximum.
6. THE Batch_Reader SHALL issue file reads with concurrency limit 6.
7. IF a requested path refers to a missing file or an unreadable file, THEN THE Batch_Reader SHALL return a per-file error indicating not-found for a missing file or unreadable for an unreadable file with empty content and continue processing the remaining paths in request order.
8. IF zero paths arrive in one request, THEN THE Batch_Reader SHALL reject the request without reading any files and return an error indicating that at least 1 path is required.

### Requirement 7: Agent Context Optimization
**User Story:** As an agent operator, I want optimized agent context, so that I can run long sessions without overflow.
#### Acceptance Criteria
1. WHEN assembled token count as measured by the configured token counter exceeds 85 percent of the configured session token budget, THE Context_Assembler SHALL compact older segments in Context_Ledger timestamp-ascending order until assembled token count is below 85 percent of the budget or no compactable segments remain before returning the assembled context.
2. WHILE compaction runs, THE Context_Assembler SHALL preserve the most recent tokens totaling 10 percent of the session token budget counted from the newest-assembled token verbatim as byte-identical content without summarization, truncation, or reordering.
3. WHEN a context segment is assembled for a session, THE Context_Ledger SHALL append exactly one entry for that segment containing session identifier, segment token count as an integer from 0 to the session token budget inclusive, and assembly timestamp, preserving timestamp-ascending order per session.
4. IF compaction is required for a session with one or more Context_Ledger entries, THEN THE Context_Assembler SHALL select segments for compaction in Context_Ledger timestamp-ascending order with oldest timestamp first.
5. IF a compaction pass reduces assembled token count by less than 5 percent of the pre-compaction token count, THEN THE Context_Assembler SHALL emit a budget warning observable to the agent operator containing current usage percentage, current token count, and session identifier while preserving the compacted context unchanged.
6. IF after a compaction pass no compactable segments remain and assembled token count remains at or above 85 percent of the session token budget, THEN THE Context_Assembler SHALL emit a budget warning observable to the agent operator containing current usage percentage, current token count, and session identifier while preserving the assembled context unchanged.
7. IF a Context_Ledger entry append fails or the ledger is unavailable during segment assembly, THEN THE Context_Assembler SHALL retry the append up to 3 attempts and if still unsuccessful emit a ledger error observable to the agent operator containing session identifier and segment token count while retaining the assembled context unchanged.

### Requirement 8: Session and Workspace No-Leak Guarantees
**User Story:** As a workspace owner, I want session and workspace isolation, so that I can prevent context leakage across sessions and workspaces.
#### Acceptance Criteria
1. THE Agent_Workspace SHALL confine every file create, overwrite, rename, and delete for a session identifier to either the private directory derived from safeSegment of the session identifier or the designated shared directory, with no file-system effect outside the session workspace root.
2. WHEN a tool request references a path whose normalized absolute form after resolving parent references and symlinks is neither equal to nor a descendant of the session workspace root, THE Path_Validator SHALL reject the request with no file-system effect and return an authorization error containing the requested path.
3. THE Chat_Service SHALL key stored messages, buffers, and ledger entries by session identifier combined with workspace root so that a retrieval scoped to a given session identifier and workspace root returns only entries created under that same session identifier and workspace root and returns zero entries from any other session identifier or workspace root.
4. WHEN Workspace_Service receives two or more switch requests within a 100ms window measured from the arrival of the first request, THE Workspace_Service SHALL apply only the last requested workspace as the active workspace and complete rebinding of all tool policies to the new root within 100ms after the effective switch so that all subsequent path validations are evaluated against the new root.
5. IF a session identifier of up to 128 characters contains forward slash, backslash, or parent-reference sequence, THEN THE Agent_Workspace SHALL sanitize the identifier through safeSegment to a value containing no forward slash, backslash, or parent-reference sequence while creating no directory outside the workspace root as a result of that identifier.
6. THE Agent_Workspace SHALL confine every file read for a session identifier to either the private directory derived from safeSegment of the session identifier or the designated shared directory, returning an authorization error containing the requested path and no file data for any read outside those directories.
7. IF safeSegment of a session identifier produces an empty value, THEN THE Agent_Workspace SHALL reject the associated file operation with an error indicating invalid session identifier and create no directory or file as a result of that operation.
8. WHEN the Workspace_Service completes a switch to a new active workspace, THE Chat_Service SHALL scope all subsequent message, buffer, and ledger retrievals to the new workspace root so that retrievals return zero entries from the prior workspace unless that workspace is explicitly selected again.

### Requirement 9: Simultaneous Agent Non-Collision Proof
**User Story:** As a platform engineer, I want proof of simultaneous isolation, so that I can trust concurrent agents in separate sessions.
#### Acceptance Criteria
1. WHEN Isolation_Harness starts 2 concurrent agents in distinct sessions with identical relative file paths and byte-identical task prompts for 20 iterations where the second agent starts within 5 seconds of the first, THE Isolation_Harness SHALL record zero cross-session file writes verified by directory listing per session where each session listing contains only files written by its own session identifier.
2. WHEN Isolation_Harness runs 2 concurrent agents with interleaved message streams consisting of at least 20 alternating messages per session, THE Message_Router SHALL deliver zero events to hidden session views verified by event counters per session where each session counter increments only for events addressed to its own session identifier.
3. THE Isolation_Harness SHALL run file-write separation checks and stream-routing checks together in one suite completing within 120 seconds on a runner with at least 2 vCPU and 4 GB memory.
4. IF Isolation_Harness detects a cross-session write or a cross-session event, THEN THE Isolation_Harness SHALL fail the suite with a failure report containing both session identifiers, each violating file path, and per-session event counts for all sessions in the suite.
5. THE Isolation_Harness SHALL use distinct session identifiers defined as unique non-empty values differing by at least one character and fixed for the suite duration with identical task prompts defined as byte-identical prompt strings to prove output separation under identical input defined as zero cross-session writes and zero cross-session events.
6. IF either agent fails to start, either session workspace listing is unavailable, or either session event counter is unavailable, THEN THE Isolation_Harness SHALL fail the suite with a failure report indicating the unavailable prerequisite and the affected session identifier.

### Requirement 10: Tool Authorization and Path Safety
**User Story:** As a security reviewer, I want scoped tool authorization, so that I can audit workspace access per surface.
#### Acceptance Criteria
1. THE Tool_Registry SHALL include each tool in listing and execution availability only on surfaces listed in visibleIn for that tool, and SHALL include a tool with empty or missing visibleIn on zero surfaces.
2. IF a tool execution is requested on a surface not listed in visibleIn for that tool, THEN THE Tool_Registry SHALL deny execution without executing the tool and return an authorization error naming the tool and the requested surface within 100ms.
3. THE Path_Validator SHALL canonicalize each requested path of up to 4096 characters by resolving existing symlinks and normalizing dot and parent segments, and SHALL base the allow-or-deny comparison against the workspace root on the canonicalized path.
4. WHEN SearchTools receives a query of 1 to 500 characters, THE SearchTools SHALL return only matches with canonicalized paths under the active workspace root and return zero matches with canonicalized paths outside the root within 2000ms.
5. IF ShellTools receives a command containing an absolute path or a relative path with parent segments that canonicalizes to a location outside the workspace root, THEN THE ShellTools SHALL deny execution without executing any part of the command and return a policy message naming the offending path within 100ms.
6. IF the active workspace root is unset or inaccessible, THEN THE Tool_Registry SHALL deny SearchTools and ShellTools execution without file access and return an authorization error naming the tool within 100ms.
7. IF SearchTools receives an empty query or a query exceeding 500 characters, THEN THE SearchTools SHALL reject the query without searching and return a limit message stating the 1-to-500-character requirement.

### Requirement 11: Small Code-Workspace Micro-Features
**User Story:** As a developer, I want standard small workspace actions, so that I can work without friction.
#### Acceptance Criteria
1. WHEN a user invokes Save All, THE Tab_Manager SHALL write all dirty buffers with unsaved changes to storage, clear dirty indicators for written files, and display per-file indication identifying each file as saved within 2 seconds for 0 to 20 dirty files, performing zero file writes and displaying an indication that no changes exist in the zero-dirty case.
2. WHEN a user invokes Close Others, THE Tab_Manager SHALL request save-or-discard confirmation for each dirty buffer with unsaved changes in non-active tabs and close all tabs except the active tab while preserving active tab selection and its contents.
3. WHEN a user invokes Close All, THE Tab_Manager SHALL request save-or-discard confirmation for each dirty buffer with unsaved changes and close all tabs.
4. WHEN a user invokes Save Single on a clean buffer with no unsaved changes, THE Tab_Manager SHALL display a notice indicating no changes exist within 100ms and perform zero file writes.
5. WHILE file-tree filter text is non-empty, THE Explorer SHALL display a clear-filter control capable of clearing the filter text and restoring the full unfiltered tree with all nodes visible within 100ms of activation.
6. WHEN a user reopens the workspace, THE Recents_List SHALL load entries from persisted storage and display up to 20 most recent entries ordered most-recent-first within 2 seconds, displaying all available entries when fewer than 20 exist.
7. IF Save All fails for one or more files, THEN THE Tab_Manager SHALL display per-file error indication identifying each failed file, retain dirty indicators for failed files, and preserve saved state for successful files.
8. IF a user cancels or dismisses Close Others or Close All confirmation, THEN THE Tab_Manager SHALL abort the close operation and retain all tabs with contents, dirty indicators, and active tab selection unchanged.
9. IF persisted recents storage is missing, empty, or unreadable, THEN THE Recents_List SHALL display an empty list and allow workspace opening to continue without blocking startup.

### Requirement 12: Gap and Bug Remediation Ledger
**User Story:** As a maintainer, I want mapped gaps and bugs fixed, so that I can close known workspace deficiencies.
#### Acceptance Criteria
1. IF FileNode truncated flag from File_Service is true, THEN THE Explorer SHALL display a badge on that file node and a tooltip indicating truncation.
2. WHEN Reconciler refreshes 2 or more files, THE Reconciler SHALL load contents through the shared Batch_Reader helper in a single batched operation without sequential single-file reads.
3. WHEN FileTools performs a batched read, THE FileTools SHALL delegate to the shared Batch_Reader helper while enforcing a maximum of 20 paths per batch, maximum concurrency of 6, and maximum total budget of 5MB per batch.
4. WHERE Isolation_Harness code is present in the repository, WHEN the default test command is executed, THE Isolation_Harness SHALL complete with a passing result and zero skipped assertions.
5. WHEN a file is opened, IF language mapping lacks an extension for that file, THEN THE Monaco_Editor SHALL append the file extension name to the coverage log for review.
