# Requirements Document

## Introduction

This feature builds out a proper backend-to-UI runtime architecture for Codexa (the existing Electron + React desktop AI app, internal name "antigravity") with real observability and reliability. It is an **extension and hardening of an existing codebase**, not a greenfield build. Requirements deliberately reference and extend concrete existing pieces where they already exist:

- Token/usage recording already flows `Provider_Service` → `agent:event` `usage` → `Session_Manager.record()` → `usage` + `usage_events` tables (`UsageRepository`), surfaced via `useUsageStats` / `useWorkspaceUsage` and the `Dashboard`.
- Context fitting already exists in `Provider_Service.fitToContext` (output-headroom reservation, tail trimming, tool-pair repair) and `Memory_Service` (sliding window + deterministic rolling digest + `compactToTokenBudget`).
- The `Agent_Orchestrator` already has loop detection, a token budget, an extended `done`-reason taxonomy (`context_exhausted` / `rate_limited` / `tool_failure` / `model_error` / `crashed`), provider retry/backoff, and image-strip fallback.

The known gaps this feature closes: per-model / cached / reasoning / latency metrics and model distribution; a live `useUsage()` surface that updates after every response; consistent stat-container rendering across every workspace view; LLM-based compression and semantic (RAG) retrieval; dedicated Token/Context/Memory/Model-Router/Session services with a clean end-to-end pipeline; per-session state isolation; and automatic recovery when the agent stops abnormally or when deep context would break a turn.

### Requirement Groups (backend-first sequencing)

- **Group A — Observability & Token Tracking:** Requirements 1–5
- **Group B — UI Rendering (stat containers):** Requirement 6
- **Group C — Context Management:** Requirements 7–10
- **Group D — Agent Reliability:** Requirements 11–13
- **Group E — Backend Service Architecture & Pipeline:** Requirements 14–18

The intended build order is backend-first: Group A and E (persistence + services) enable Group C (context) and Group D (reliability), with Group B (UI) and the live surfaces layered on top.

### Conditional / provider-specific criteria

Acceptance criteria that depend on provider-specific reporting (for example cached prompt tokens and reasoning tokens, which only some providers return) are written with `WHERE` clauses and are conditional on the active provider supporting that feature. They must degrade gracefully — never block or corrupt the base metrics — when the provider does not report them.

## Glossary

- **Codexa**: The existing Electron + React desktop AI application (this system).
- **Codexa_UI**: The renderer (React) layer of Codexa across all workspace views.
- **Provider_Service**: The main-process service that streams completions from an LLM provider and reports token usage, cost, and model (existing `ProviderService`).
- **Token_Service**: The component responsible for estimating prompt token size before a request and recording the actual usage a provider returns after a request (extends recording currently split across `ProviderService` and `SessionService`).
- **Usage_Store**: The SQLite persistence layer for usage records (extends the existing `usage` / `usage_events` tables and `UsageRepository`).
- **Session_Manager**: The service that owns sessions, transcripts, per-session metadata, and per-session state (existing `SessionService`).
- **Context_Manager**: The component that assembles each request's prompt from recent history, workspace state, current file/open tabs, and retrieved memories (currently inline in `Orchestrator`).
- **Context_Window_Manager**: The component that reserves output headroom and decides what to keep or drop so a request stays within the model's usable window (existing `ProviderService.fitToContext`).
- **Memory_Service**: The in-process working memory plus durable rolling digest of evicted turns (existing `MemoryService`).
- **Retrieval_Service**: The component that performs semantic retrieval of relevant long-term memories (new capability; RAG).
- **Model_Router**: The component that selects a model/provider for a turn based on the task and the available context window (new; partially covered today by `resolveModel` / subagent model select).
- **Agent_Orchestrator**: The ReAct loop that coordinates model turns, tool calls, browser/desktop actions, retries, and streaming (existing `Orchestrator`).
- **Dashboard**: The assistant workspace's main UI surface that renders usage and context metrics (existing `Dashboard.tsx`).
- **Usage_Hook**: The renderer hook that exposes live usage metrics to React components (existing `useUsageStats` / `useWorkspaceUsage`, to be consolidated/extended as `useUsage`).
- **Workspace_View**: Any renderer view that renders workspace UI (assistant/Dashboard, code, browser, telegram, whatsapp, knowledge, settings).
- **Stat_Container**: A card/box UI element that displays statistics or status.
- **Usage_Record**: One persisted usage entry for a single API call (session id, provider, model, input/output tokens, cost, latency, and — when available — cached and reasoning tokens).
- **Context_Window**: The maximum token capacity of the active model.
- **Usable_Window**: The Context_Window minus reserved output headroom.
- **Cached_Tokens**: Prompt tokens served from a provider-side prompt cache (provider-specific).
- **Reasoning_Tokens**: Tokens a model spent on reasoning/thinking, when the provider reports them (provider-specific).
- **Abnormal_Stop**: A task termination whose reason is neither normal completion (`end_turn`) nor user cancellation (`cancelled`) — for example `context_exhausted`, `rate_limited`, `tool_failure`, `model_error`, or `crashed`.

## Requirements

### Requirement 1: Per-Call Usage Capture and Persistence (Group A)

**User Story:** As the owner, I want every API call's token usage recorded per provider and model, so that I see accurate, detailed usage instead of only a monthly total.

#### Acceptance Criteria

1. WHEN Provider_Service completes a response for a request, THE Token_Service SHALL create one Usage_Record containing the session id, provider, model, input token count, output token count, cost, and latency.
2. WHERE the active provider reports cached prompt tokens, THE Token_Service SHALL include the Cached_Tokens count in the Usage_Record.
3. WHERE the active provider reports reasoning tokens, THE Token_Service SHALL include the Reasoning_Tokens count in the Usage_Record.
4. THE Usage_Store SHALL persist each Usage_Record so that recorded usage survives an application restart.
5. WHEN a Usage_Record is persisted, THE Usage_Store SHALL retain all previously persisted usage records.
6. IF provider pricing for the model is unknown when a Usage_Record is created, THEN THE Token_Service SHALL persist the Usage_Record with a cost of zero and with the token counts intact.

### Requirement 2: Provider Usage Reporting (Group A)

**User Story:** As a developer, I want the provider layer to surface every token dimension a provider reports, so that downstream metrics reflect real usage.

#### Acceptance Criteria

1. WHEN Provider_Service receives a usage report from a provider stream, THE Provider_Service SHALL emit the input token count and the output token count for that response.
2. WHEN Provider_Service emits a usage report, THE Provider_Service SHALL include the model id used for the response.
3. WHEN Provider_Service completes a response, THE Provider_Service SHALL emit the elapsed request latency in milliseconds.
4. WHERE a provider stream reports cached input tokens, THE Provider_Service SHALL emit the Cached_Tokens count.
5. WHERE a provider stream reports reasoning tokens, THE Provider_Service SHALL emit the Reasoning_Tokens count.
6. IF a provider stream reports no usage data, THEN THE Provider_Service SHALL emit a usage report with zero token counts.

### Requirement 3: Live Usage Propagation to the UI (Group A)

**User Story:** As the owner, I want the usage display to update live after each response, so that I always see current token usage and context.

#### Acceptance Criteria

1. WHEN a response finishes, THE Session_Manager SHALL update the usage state consumed by the renderer within 1000 milliseconds.
2. THE Usage_Hook SHALL expose the current usage metrics to React components.
3. WHEN new usage is recorded, THE Usage_Hook SHALL provide the updated metrics to subscribed components without a manual refresh.
4. WHILE a response is streaming, THE Dashboard SHALL display the running token count for the active session.
5. WHEN usage metrics change, THE Dashboard SHALL display the updated values in the usage Stat_Container.

### Requirement 4: Detailed Usage Metrics and Model Distribution (Group A)

**User Story:** As the owner, I want a detailed usage dashboard, so that I can understand token consumption, cost, latency, and model mix.

#### Acceptance Criteria

1. THE Dashboard SHALL display the input token count, output token count, total cost, and request count for the selected period.
2. THE Dashboard SHALL display the average request latency across the Usage_Records in the selected period.
3. THE Dashboard SHALL display the average response token count across the Usage_Records in the selected period.
4. THE Dashboard SHALL display the distribution of usage across models as a percentage per model for the selected period.
5. WHERE Cached_Tokens data is present in the Usage_Records, THE Dashboard SHALL display the cached token count.
6. WHERE Reasoning_Tokens data is present in the Usage_Records, THE Dashboard SHALL display the reasoning token count.

### Requirement 5: Real-Time Context Token Usage (Group A)

**User Story:** As the owner, I want to see how full the model's context window is in real time, so that I know when context is filling up.

#### Acceptance Criteria

1. THE Dashboard SHALL display the active model's Context_Window size.
2. WHEN a response reports input tokens for the active session, THE Dashboard SHALL update the context-fill indicator for that session.
3. WHILE the active session's fitted context exceeds a configurable context-pressure threshold of the Usable_Window, THE Dashboard SHALL display a context-pressure indication.
4. WHEN a new session starts, THE Dashboard SHALL reset the context-fill indicator for that session.

### Requirement 6: Consistent Stat-Container Rendering Across Views (Group B)

**User Story:** As the owner, I want the stat containers to render clearly and consistently across every workspace, so that the metrics are readable.

#### Acceptance Criteria

1. WHERE a Workspace_View displays statistics, THE Workspace_View SHALL render them inside a Stat_Container whose header and body are both visible.
2. THE Codexa_UI SHALL render Stat_Containers in the assistant, code, browser, telegram, whatsapp, knowledge, and settings views.
3. WHEN a Workspace_View is displayed at a supported window size, THE Workspace_View SHALL render its Stat_Containers without clipping their content.
4. WHEN a Workspace_View is displayed at a supported window size, THE Workspace_View SHALL render its Stat_Containers without overlapping adjacent Stat_Containers.
5. WHERE a Stat_Container has no data to display, THE Stat_Container SHALL display an empty-state message inside the container bounds.

### Requirement 7: Context Window Management and Headroom Reservation (Group C)

**User Story:** As the owner, I want the system to reserve room for the answer and never overflow the model window, so that requests do not fail when context is large.

#### Acceptance Criteria

1. THE Context_Window_Manager SHALL reserve output headroom such that the fitted prompt plus the reserved headroom does not exceed the active model's Context_Window.
2. THE Context_Window_Manager SHALL derive the Context_Window from the active model registry.
3. WHEN the assembled request plus reserved headroom would exceed the Context_Window, THE Context_Window_Manager SHALL reduce the included history until the request fits within the Usable_Window.
4. WHEN the Context_Window_Manager reduces the included history, THE Context_Window_Manager SHALL preserve valid tool-call and tool-result pairing in the resulting request.
5. IF a single required turn alone exceeds the Usable_Window, THEN THE Context_Window_Manager SHALL truncate that turn's content so the request fits within the Usable_Window.

### Requirement 8: Smart Compression and Archival (Group C)

**User Story:** As the owner, I want old history summarized rather than deleted, so that long conversations keep their earlier context.

#### Acceptance Criteria

1. WHEN turns are evicted from the live memory window, THE Memory_Service SHALL fold their content into a durable summary.
2. WHERE summarization is enabled, THE Memory_Service SHALL produce a summary of evicted history that does not exceed a configurable summary token budget.
3. THE Memory_Service SHALL persist the summary so that it survives an application restart.
4. WHEN a summary is included in a request, THE Context_Manager SHALL place the summary ahead of the recent conversation turns.
5. WHEN a message is evicted from the live window, THE Session_Manager SHALL archive that message so that it remains retrievable.
6. WHEN an archived message is retrieved, THE Session_Manager SHALL return content equivalent to the archived content.

### Requirement 9: Prompt Token Estimation Before Sending (Group C)

**User Story:** As the owner, I want the system to estimate prompt size before sending, so that it can decide whether to compress before a request fails.

#### Acceptance Criteria

1. WHEN Agent_Orchestrator prepares a request, THE Token_Service SHALL estimate the prompt's token size before the request is sent.
2. THE Token_Service SHALL include text content and tool-schema content in the estimated token size.
3. WHEN the estimated prompt size exceeds the Usable_Window, THE Token_Service SHALL signal that compression is required before the request is sent.
4. WHERE a model-specific tokenizer is available, THE Token_Service SHALL use it to estimate the token size.

### Requirement 10: Memory Layers and Semantic Retrieval (Group C)

**User Story:** As the owner, I want only relevant past memories loaded, so that context is not wasted on full history.

#### Acceptance Criteria

1. THE Memory_Service SHALL organize context into ordered layers: current prompt, recent conversation, active workspace state, retrieved memories, long-term memory, and archived sessions.
2. WHEN Context_Manager assembles a request, THE Context_Manager SHALL include the current prompt layer and the recent conversation layer.
3. THE Retrieval_Service SHALL store long-term memories so that they persist across sessions.
4. WHERE semantic retrieval is enabled, THE Retrieval_Service SHALL return the memories most relevant to the current prompt, limited to a configurable maximum count.
5. WHERE semantic retrieval is enabled AND retrieved memories are available, THE Context_Manager SHALL include the retrieved memories in place of the full conversation history.
6. WHEN a memory is stored and later retrieved by the Retrieval_Service, THE Retrieval_Service SHALL return content equivalent to the stored memory.

### Requirement 11: Deep-Context Stability (Group D)

**User Story:** As the owner, I want the agent to keep working when the conversation gets deep, so that it does not break mid-task.

#### Acceptance Criteria

1. WHILE a conversation's context is large, THE Agent_Orchestrator SHALL continue processing turns without terminating because of context size.
2. IF assembling a request would exceed the Context_Window, THEN THE Agent_Orchestrator SHALL reduce or compress the context and proceed with the request.
3. IF a provider request fails with a context-length error, THEN THE Agent_Orchestrator SHALL reduce the context and retry the request.
4. WHEN the Agent_Orchestrator reduces context to proceed, THE Agent_Orchestrator SHALL emit a notice stating that earlier context was compacted.

### Requirement 12: Automatic Recovery from Abnormal Stops (Group D)

**User Story:** As the owner, I want the agent to automatically retry when it stops unexpectedly, so that a transient issue does not abandon my task.

#### Acceptance Criteria

1. IF a task ends with an Abnormal_Stop, THEN THE Agent_Orchestrator SHALL attempt to resume the task automatically.
2. THE Agent_Orchestrator SHALL limit automatic resume attempts to a configurable maximum count.
3. WHILE the Agent_Orchestrator is automatically resuming a task, THE Agent_Orchestrator SHALL preserve the task's prior progress and context.
4. WHEN automatic resume attempts reach the configured maximum, THE Agent_Orchestrator SHALL stop the task and report the failure to the user.
5. IF a provider request fails with a transient error, THEN THE Agent_Orchestrator SHALL retry the request within a configurable retry budget.

### Requirement 13: Stop-Reason and Retry Visibility (Group D)

**User Story:** As the owner, I want to see why the agent stopped and whether it is retrying, so that a stop is never silent.

#### Acceptance Criteria

1. WHEN a task stops, THE Agent_Orchestrator SHALL emit a terminal reason for that task.
2. WHEN a task ends with an Abnormal_Stop, THE Dashboard SHALL display the stop reason for that task.
3. WHILE the Agent_Orchestrator is automatically resuming a task, THE Dashboard SHALL indicate that a retry is in progress for that task.

### Requirement 14: Session Manager and Per-Session State (Group E)

**User Story:** As the owner, I want each session to own its full state, so that switching sessions does not leak state between them.

#### Acceptance Criteria

1. THE Session_Manager SHALL store per-session metadata including title, workspace, created time, updated time, selected model, and temperature.
2. THE Session_Manager SHALL store each message with its role, content, timestamp, token count, tool calls, and tool results.
3. WHEN a message with tool calls or tool results is stored and later retrieved, THE Session_Manager SHALL return tool calls and tool results equivalent to those stored.
4. THE Session_Manager SHALL scope working memory, selected model, and conversation state to a single session.
5. WHEN a session is restored, THE Session_Manager SHALL restore that session's transcript and metadata.
6. WHEN a new session is created, THE Session_Manager SHALL retain all previously stored sessions.

### Requirement 15: Context Manager Assembly Pipeline (Group E)

**User Story:** As the owner, I want the prompt built from the right pieces each turn, so that the agent has the context it needs.

#### Acceptance Criteria

1. WHEN Agent_Orchestrator starts a turn, THE Context_Manager SHALL assemble the request from recent conversation history, workspace state, and relevant retrieved memories.
2. THE Context_Manager SHALL include the active working directory in the assembled context.
3. WHERE the current file or open tabs are known for the session, THE Context_Manager SHALL include a reference to them in the assembled context.
4. WHEN the assembled content exceeds the Usable_Window, THE Context_Manager SHALL select which content to keep and which to drop.

### Requirement 16: Model Router (Group E)

**User Story:** As the owner, I want an appropriate model chosen per task, so that tasks use a fitting model that can hold the required context.

#### Acceptance Criteria

1. WHEN a turn requires a model, THE Model_Router SHALL select a model based on the task and the available context window.
2. THE Model_Router SHALL select only from models known to the provider registry.
3. WHERE the user has explicitly selected a model, THE Model_Router SHALL use the user-selected model.
4. IF the selected model's Context_Window cannot hold the required context AND a model with a larger Context_Window is available, THEN THE Model_Router SHALL select the model with the larger Context_Window.

### Requirement 17: Agent Orchestrator Coordination (Group E)

**User Story:** As the owner, I want the orchestrator to coordinate tools, browser, code execution, retries, and streaming, so that complex tasks complete reliably.

#### Acceptance Criteria

1. WHEN the model requests a tool call, THE Agent_Orchestrator SHALL execute the tool and return its result to the model.
2. WHILE a response is being produced, THE Agent_Orchestrator SHALL stream the response text to the Codexa_UI.
3. WHEN a tool call fails, THE Agent_Orchestrator SHALL surface the failure and continue the task.
4. WHEN the model requests a browser or desktop action, THE Agent_Orchestrator SHALL execute the requested action and return its result to the model.

### Requirement 18: End-to-End Production Pipeline (Group E)

**User Story:** As the owner, I want the message flow wired end-to-end, so that every message follows the same reliable path from input to UI refresh.

#### Acceptance Criteria

1. WHEN the user sends a message, THE Codexa system SHALL process the message through Session_Manager, Context_Manager, Retrieval_Service, and Token_Service before a request is sent to the provider.
2. WHEN the Token_Service reports that the request fits within the Usable_Window, THE Agent_Orchestrator SHALL send the request to the model.
3. IF the request does not fit within the Usable_Window, THEN THE Context_Window_Manager SHALL compress or summarize context before the request is sent.
4. WHEN the model produces a response, THE Session_Manager SHALL store the resulting messages.
5. WHEN the model produces a response, THE Usage_Store SHALL record the usage for that response.
6. WHEN the resulting messages and usage are stored, THE Codexa_UI SHALL refresh to reflect the new messages and usage.
