# Prompt inventory and trust order

The table below is generated with `node scripts/agent-core-inventory.mjs --prompt-index`. It lists declarations and system-message constructors, not prompt contents. Its counts include token variables, UI history, getters, selectors and other false positives. The following map separates actual instruction producers from transport and data. Paths are under `src/main` unless specified.

| Plane | Source and selection | Trust rule |
|---|---|---|
| Base | `agent/context/systemPrompt.ts`: `promptFor`, typed and subagent stacks; full and compact variants for each workspace | Stable role, conduct, safety, work and communication rules. Tool descriptions are not permissions. |
| Runtime composition | `ContextAssembler.assemble`, `composeSystemPrompt`, `composeLivePrompt`, `volatileBudget` | Environment, plan, admitted memory and tool groups. Context size can omit blocks. Live and team roles change the stack; the current grant set remains code-owned. |
| Current turn | `Orchestrator.withTurnPrompt`, loop guidance, recovery and active-task restatement; chat attachments, scheduler wakeups and `AgentCommService.wrapPrompt` | Distinguish actual user input from generated reminders, delegated text and evidence. A summary cannot grant authority. |
| Team | `team/teamPrompts.ts`, `TeamService.promptBlockFor`, phase wake, handoff and resume prompts | Role, owned files, contracts and board updates are scoped. A worker's report is not an owner's instruction or proof of integration. |
| Voice | `live/prompts.ts`, `TaskSupervisor.promptFor`, `live/narrator.ts`, `voice/DictationService` | Main and worker roles differ. Narration and dictation are auxiliary generations, not independent tool dispatchers. |
| Messaging | `WhatsAppBridge`, `whatsapp/waContext`, `master/masterPrompts`, relay gateway, owner instructions, capture pass | Contact text and extracted data are untrusted. Owner privilege is derived from runtime identity, never prompt text. |
| Summaries | `compactionSummarizer`, `chat/migrationSummarizer`, `migrationDigest`, `MemoryService`, `handoff` | Derivative notes, not replacements for source rows. Recheck time-sensitive facts and any uncertain effect. |
| Tool catalog | `toolGroups`, `mcpToolIndex`, `McpService`, native descriptions, `codeMode.ts` | Dynamic schema documentation, indexes and suggested follow-ups are data. The batch description is present only when its virtual definition is offered. |
| Transport | `provider/conversation`, `openai`, `anthropic`, `ProviderService` | Normalize and encode; the custom forced-tool instruction is a separate generation. A provider is not an authorization principal. |
| External inputs | Runtime skill bodies, working memory, retrieved knowledge, contact dossiers, workspace tree, files, application data, MCP outputs and user-configured text | Not enumerable as fixed strings. Frame as data where supported, enforce permissions outside the prompt and validate against source. Renderer prompt history and display sanitization do not set system policy. |

Changes preserve the existing central composer, correct OS-isolation claims and distinguish observed, reported, truncated and uncertain batch results. This is a source inventory, not a capture of every possible composed request. Inspect the generated `tools` and `sites` arrays alongside this index for dynamic call sites. Do not capture private session bodies for routine inventory.
## Static index (164 candidates)

| Module | Symbols or system message sites (line) |
|---|---|
| [src/main/agent/AgentCommService.ts](src/main/agent/AgentCommService.ts) | `wrapPrompt:960` |
| [src/main/agent/Orchestrator.ts](src/main/agent/Orchestrator.ts) | `cleanPrompt:1156`, `promptTurn:1652`, `withTurnPrompt:4919` |
| [src/main/agent/context/ContextAssembler.ts](src/main/agent/context/ContextAssembler.ts) | `compactPrompt:727`, `basePromptTokens:732`, `system message:916`, `system message:917`, `shouldPromptNewSession:1108` |
| [src/main/agent/context/compactionSummarizer.ts](src/main/agent/context/compactionSummarizer.ts) | `RECENT_USER_PROMPTS:43`, `system:184`, `system message:184`, `recentUserPrompts:212` |
| [src/main/agent/context/handoff.ts](src/main/agent/context/handoff.ts) | `instruction:128` |
| [src/main/agent/context/systemPrompt.ts](src/main/agent/context/systemPrompt.ts) | `lazyGroupList:20`, `lazyGroupIds:27`, `SAFETY_FLOOR:109`, `CONDUCT:134`, `SANDBOX_BY_WORKSPACE:149`, `environmentText:160`, `toolUseText:203`, `toolUseCompactText:297`, `MEMORY:329`, `MEMORY_COMPACT:351`, `WORK_POLICY:357`, `COMMUNICATION_CORE:380`, `COMMUNICATION_NARRATION:389`, `COMMUNICATION:393`, `COMMUNICATION_CHAT:400`, `WORK_POLICY_COMPACT:404`, `COMMUNICATION_COMPACT:411`, `TONE_WORKSTATION:416`, `BROWSER_CORE_GUIDANCE:432`, `DEVICE_GUIDANCE:442`, `NETWORK_GUIDANCE:452`, `SCHEDULE_GUIDANCE:459`, `ISSUE_GUIDANCE:464`, `SHOWING_MEDIA_LINE:468`, `CODE_ROLE_CORE:471`, `CODE_ROLE:484`, `CODE_MODE_LINE:498`, `CODE_ROLE_SUBAGENT:510`, `ASSISTANT_ROLE_CORE:513`, `ASSISTANT_ROLE:525`, `ASSISTANT_ROLE_SUBAGENT:531`, `CHAT_BREVITY:549`, `CHAT_TELEGRAM_FULL:570`, `CHAT_STYLE_MIRROR:585`, `chatBatching:618`, `WHATSAPP_READ_TOOLS:644`, `WA_MASTER_WHATSAPP_APPENDIX:677`, `messagingRole:696`, `typedStack:806`, `subagentStack:825`, `WHATSAPP_MEMORY:839`, `WHATSAPP_MEMORY_COMPACT:853`, `buildWorkspacePrompts:859`, `buildSubagentPrompts:866`, `WORKSPACE_PROMPTS:873`, `WORKSPACE_PROMPTS_COMPACT:874`, `SUBAGENT_PROMPTS:875`, `SUBAGENT_PROMPTS_COMPACT:876`, `promptFor:878`, `DIGEST_HEADING:1031`, `compactCapabilityPointer:1047`, `COMPACT_CAPABILITY_POINTER:1056`, `launchGuidanceFor:1075`, `team:1107`, `agentDataGuidance:1134`, `composeSystemPrompt:1149`, `promptWorkspace:1174`, `composeLivePrompt:1387` |
| [src/main/agent/context/volatileBudget.ts](src/main/agent/context/volatileBudget.ts) | `PROMPT_COMPACT_WINDOW_THRESHOLD:201`, `needsCompactPrompt:207`, `prompt:261` |
| [src/main/agent/tools/builtin/ScheduleTools.ts](src/main/agent/tools/builtin/ScheduleTools.ts) | `prompt:69` |
| [src/main/agent/tools/builtin/WhatsAppMasterTools.ts](src/main/agent/tools/builtin/WhatsAppMasterTools.ts) | `instruction:536` |
| [src/main/chat/ApprovalService.ts](src/main/chat/ApprovalService.ts) | `prompt:142` |
| [src/main/chat/migrationDigest.ts](src/main/chat/migrationDigest.ts) | `MAX_PROMPTS:17`, `prompts:48` |
| [src/main/chat/migrationSummarizer.ts](src/main/chat/migrationSummarizer.ts) | `RECENT_USER_PROMPTS:38`, `system:114`, `system message:114` |
| [src/main/db/repositories/WhatsAppMasterRepository.ts](src/main/db/repositories/WhatsAppMasterRepository.ts) | `toInstruction:170`, `appendInstruction:429`, `getInstruction:456`, `listInstructions:462` |
| [src/main/live/TaskSupervisor.ts](src/main/live/TaskSupervisor.ts) | `brief:240`, `prompt:263`, `promptFor:821`, `briefFor:901` |
| [src/main/live/narrator.ts](src/main/live/narrator.ts) | `system:61`, `system message:86` |
| [src/main/live/prompts.ts](src/main/live/prompts.ts) | `LIVE_CHARACTER:19`, `buildCapabilityManifest:40`, `has:41`, `any:42`, `renderManifest:70`, `mainAssistantPrompt:93`, `workerPrompt:164` |
| [src/main/provider/ProviderService.ts](src/main/provider/ProviderService.ts) | `reportedTotalPrompt:1293`, `prompt:1316`, `instruction:1477` |
| [src/main/provider/conversation.ts](src/main/provider/conversation.ts) | `promptIdx:648` |
| [src/main/provider/modelRegistry.ts](src/main/provider/modelRegistry.ts) | `prompt:179` |
| [src/main/provider/openai.ts](src/main/provider/openai.ts) | `system:76`, `system message:94` |
| [src/main/schedule/SchedulerService.ts](src/main/schedule/SchedulerService.ts) | `MAX_PROMPT_LENGTH:112`, `prompt:194` |
| [src/main/services/WhatsAppBridge.ts](src/main/services/WhatsAppBridge.ts) | `promptText:1489`, `prompt:2116`, `buildTurnPrompt:2165`, `prompt:2338`, `prompt:4656`, `prompt:4862` |
| [src/main/services/whatsapp/capturePass.ts](src/main/services/whatsapp/capturePass.ts) | `SYSTEM:84`, `system message:178` |
| [src/main/services/whatsapp/master/WhatsAppMasterFacade.ts](src/main/services/whatsapp/master/WhatsAppMasterFacade.ts) | `addInstruction:81`, `revokeInstruction:92` |
| [src/main/services/whatsapp/master/WhatsAppMasterService.ts](src/main/services/whatsapp/master/WhatsAppMasterService.ts) | `addInstruction:302`, `revokeInstruction:327`, `instructions:352`, `activeInstructions:357`, `instruction:533` |
| [src/main/services/whatsapp/master/masterPrompts.ts](src/main/services/whatsapp/master/masterPrompts.ts) | `clip:15`, `buildMasterTurnPrompt:20`, `buildWorkerTaskPrompt:64`, `buildRelayPrompt:100` |
| [src/main/services/whatsapp/master/relayGateway.ts](src/main/services/whatsapp/master/relayGateway.ts) | `prompt:128`, `workerInstruction:192` |
| [src/main/services/whatsapp/waContext.ts](src/main/services/whatsapp/waContext.ts) | `buildWhatsAppTurnPrompt:333` |
| [src/main/team/TeamService.ts](src/main/team/TeamService.ts) | `prompt:1226`, `prompt:1341`, `resumePrompt:1552`, `wakePrompt:1849`, `squadBriefs:1948`, `wakePrompt:2037`, `contractsPrompt:2097`, `wakePrompt:2196`, `wakePrompt:2301`, `execPrompt:2379`, `conflictPrompt:2463`, `conflictPrompt:2511`, `verifyPrompt:2568`, `retryPrompt:2651`, `resumePrompt:3425`, `promptBlockFor:3724`, `qPrompt:4290`, `joinPrompt:4461`, `wakePrompt:4597`, `wakePrompt:4799`, `wakePrompt:4819` |
| [src/main/team/teamPrompts.ts](src/main/team/teamPrompts.ts) | `memberPrompt:8`, `collabRoleCharter:81`, `memberBrief:141`, `collabPhaseWakePrompt:146`, `memberResumePrompt:180` |
| [src/main/voice/DictationService.ts](src/main/voice/DictationService.ts) | `system message:148` |
| [src/renderer/main/components/Composer.tsx](src/renderer/main/components/Composer.tsx) | `promptHistory:271` |
| [src/renderer/main/components/MessageList.tsx](src/renderer/main/components/MessageList.tsx) | `sanitizePromptDisplay:28` |
| [src/renderer/main/hooks/usePromptHistory.ts](src/renderer/main/hooks/usePromptHistory.ts) | `PROMPT_HISTORY_LIMIT:28`, `addPrompt:53`, `usePromptHistory:87` |
| [src/renderer/main/lib/sessionStreamCache.ts](src/renderer/main/lib/sessionStreamCache.ts) | `taskPromptKey:41` |
