# WhatsApp — Kontext, API-Sonde, Grenzbelege

Stand: 2026-11-05. Dieses Dokument beschreibt, **welche Tokens/Blöcke ein
WhatsApp-Turn tatsächlich an das Modell schickt**, was auf dem externen
(contact-driven) Kanal bewusst **nicht** mitgeht, und wie man die API-Aufrufe
und Tool-Versuche des Agenten protokolliert (Sonde).

## 1. Zonenmodell

| Zone | Zweck | Darf in WhatsApp-Fenster? |
|---|---|---|
| External (Contact/Group) | `whatsapp#<jid>` bzw. `:{group}` | Ja, aber nur scope-gebundene, gesendete Daten |
| Owner-Workbench (assistant/code/telegram) | Allg. Profil, Skills, Rezepte | **Nein** (ab Fix: nie mehr abrufen) |
| Owner-Relay (`ownerRelay: true`) | Von Owner delegierte GA | Ja, als `assistant` (gleicher Gate wie Desktop) |

Klassifikation erfolgt ausschließlich über `isOwnerWorkspace()` aus
`src/shared/types.ts` (assistant/code/telegram) bzw. den lokalen
`workspace === 'whatsapp' && !ownerRelay`-Check. Unbekannte Workspace-IDs
schlagen fehlschlich (fail closed).

## 2. Was im Kontext eines WhatsApp-Turns **mitkommt**

| Ebene | Inhalt | Gate / Quelle |
|---|---|---|
| Stable prompt | WhatsApp-Rolle, Safety Floor, Conduct, Tool-Use (Compact oder Voll), Chat-Batching (keine Fortschritts-Meldungen), Mandantenkontakt-Prompt (HARD SCOPE RULE) | `messagingRole('WhatsApp')`, `WORKSPACE_PROMPTS` |
| Environment/Release/Memory etc. | Nur kontextuelle Agenz-Heuristik, keine Owner-DB | `ENVIRONMENT` / Safety |
| CURRENT CONTEXT (volatile) | "You are operating in whatsapp …" ohne Desktop-Screenshots | `composeSystemPrompt` |
| Identität | Besitzer **Name/Rufname** + `whatsapp`-Kontaktprofil (**nicht** das Owner-About); Notizen nur in seinem Scope | `IdentityService.contextFor` |
| Working Memory | `planBlock` / `notesBlock` (nur Sitzung) | `IWorkingMemoryService` |
| Memory-Book-Index | nur von `bootstrap()` aufgelöste `whatsapp#…`-/Group-Scope, **nie** KG_OWNER-Fallback | `MemoryBookIndexFor` / `parseMemoryBookScope` |
| Knowledge/Episodes | nur scope-passende Knoten + Episoden | `KnowledgeService` / `EpisodeService` (whatsapp-isoliert) |
| Digest | Sitzungs-Compaction (lokal, k=calibriert) | `ContextAssembler` |
| Chat-History | JID-historisch, attributiert (`Zeuge`/Kürzel) und unvertraut | `buildWhatsAppTurnPrompt` |
| Tools (Katalog) | `whatsapp_*`-Builtins + MCP-Read + Assistant-Set minus Withheld-Liste | `ToolRegistry.visibleIn('whatsapp')` |
| MCP-Read | via REST + uvx: `list_messages`, `get_message_context`, `search_contacts`, `download_media` (denysend) | `MCP_WORKSPACES`, `MCP_TOOL_DENY` |
| Local media | `whatsapp_get_media` kopiert in `~/.codexa/workspaces/whatsapp/<jid>/media/` | `WhatsAppBridge.fetchMedia` |

## 3. Was **nie mitkommt** (nach Fix: überhaupt nicht mehr abrufen)

| Block | Why | Service-Gate |
|---|---|---|
| `profileBlock` (Owner „How you work“) | Owner-Privatsphäre (Arbeitsweise, Stil) | `getProfileContext` → nach Fix der Klasse skip |
| `skillBlock` (Owner Playbooks) | Marked Owner-lokal | `getSkillContext` → skip auf external |
| `recipeBlock` (Owner Rezepte) | Gespeicherte Vorgänge/Flows | `getRecipeContext` → skip |
| KG_OWNER-Index aus Memory-Book | Openeres Gate; jetzt scope-exact | `permittedScopes()` in `scopeResolver.ts` |
| Knowledge/Episodes außerhalb Scope | isoliert, keinen Cross-Scope | `sqlScopesFor('KG_WHATSAPP_PERSON/<jid>')` |
| Owner `about` (Self-Write) | Privatsphäre vs. contacts | `externalSurface`-Branch in `IdentityService` |

## 4. API-/Tool-Trace (Sonde)

Die Sonde ist **passiv**: sie liest was `IProviderService` und die `execute`-Schicht
sehen, **keine** versteckten Hooks und **kein** Request-Rewriting. Sie protokolliert:

1. **Budget/Count** per turn: `systemTokens`, `overheadTokens`, `contextBefore`, `contextAfter`,
   `breakdown.systemPrompt/memory/skills`, `omittedBlocks`.
2. **Tool-Call-Verlauf**: jeder Versuch (zugelassen/abgelehnt) → `ToolTraceEntry {
   turnId, tool, surface, verdict, note }`. Withheld-Tools werden mit
   `verdict: 'withheld'`, doch entfernt von der prompt-time Katalog-Liste.
   "Ausführen" wird mitgehebelt durch ApprovalService, nicht durch Tool-Deny:
   beides muss sichtbar werden.
3. **MCP-Read**: `McpService` listTools + Call-Count, Rest-Latenz (last_ms),
   Nutzung von `download_media` vs. builtin `whatsapp_get_media` (bridge Cache).
4. **Speicher/Bridge**: `runtime` status (connect/disconnect), POST-Loop zurück aus
   `waRuntime.ts`, zähle `_wa`-Traffic ohne Inhaltslog.

### Standardisierte Ausgabe

```
[whatsapp-probe] turn=… jid=***@s.whatsapp.net ratio=0.87
  tokens: system=… memory=… skills=… (omitted: [recipe])
  tools:  list_messages=ok, react=ok, send_message=denied, download_media=ok(bridge)
  mcp:    list_messages ok last=412ms, download_media=ok
  scope:  KG_WHATSAPP_PERSON/<jid>  (kein owner fallback)
```

### Implementierungsstand

- Header-aware **Kapazitätsbericht** aus `AssembledContext` (kontextBreakdown) – vollständig vorhanden.
- **Turn-Probe**: pro Turn ein In-Memory-Ring (`MAX_TRACKED_TURNS_PER_JID`, max. 64 JIDs).
  `probeToolCall/probeToolResult` bewerten Tool-Versuche und Latenz/Fehler; **kein** Argument-Inhalt.
- **IPC**: `whatsappProbe(jid)` → `WhatsAppTurnProbe` (role/DP `autonomy`, `noHumanInTheLoop`, `allowlisted`,
  `externalSurface`, Tokens, Tools, terminal). Rate-limit wie andere WhatsApp-Getter.
- **Privacy**: keine Nachrichtenbodies, keine Argumente, keine Out-Logs; Provider-Tokens wie in `usage`.
- **Skip-Reasons**: `autoreply_off|paused|quarantined|owner_takeover|not_allowlisted|rate_capped` werden geloggt.

### 4.4 UI (wired) / next

- **UI:** selected-chat `WaContextPanel` in `WhatsAppView` pulls `getWhatsAppProbe(jid)` +
  `whatsappContextUsage` for that JID — fill %, overhead split, tools, policy, omittedBlocks.
  Message bubbles render `authorKind` / `byAgent` / `senderName`. Probe stays read-only
  (counts only; no bodies / args).
- Optional next: `bus('whatsapp:probe')` for live push (today: pull on select + inbound message).


## 5. Warum diese Grenzen richtig sind (kurz)

Der externe Kanal ist die **einzige** Fläche, in der fremde Menschen die
Tastatur halten. Jede Owner-Privatinformation, die dort ankommt, ist ein
Datenleck. Die bereits vorhandenden Schranken (owner about, KG, recipe/profile
services) decken die meisten Blöcke; das Memory-Book war jedoch scoped, aber
das **Profile/Skill/Recipe** Token-Fenster leckte vorher — jetzt eindeutig.

## 6. Anwenden / Verifizieren

- `npx vitest run src/__tests__/whatsapp-context-boundary.test.ts src/__tests__/whatsapp-turn-probe.test.ts` – Pin-Tests.
- `npx vitest run src/__tests__/cross-workspace-context-isolation-audit.test.ts` – bestehende Isolation.
- `npm run typecheck` – gesamt.
- Do NOT `git clean`: `.kiro/specs/*`, `ff_touch_work/*`, `src/renderer/*` und
  `index.html` haben fremde Änderungen.

## 5. P4.1 Member Cards (2026-11-08 addition)

For **group** turns only, the proxy injects a bounded "who's in the room" block
right after the roster. It is gated by the same `externalSurface` constraint that
covers the contact dossier; it never carries owner-only memory.

| Field | Source | Bound |
|---|---|---|
| name | contact profile / roster | ≤80 chars |
| relation / known | scoped notes for `whatsapp#<member-jid>` | ≤120 chars |
| preferred facts | max 2 scoped notes, commitment/deadline first | ≤140 chars each |
| order | admins first, then most-recently-active, alphabetical |  |
| size | ≤8 cards, ≤900 tokens incl. fence envelope |  |

Members with no derivable profile bits render nothing (members are not
materialised into the prompt just because they share a group with the owner).
The block is fenced `contact-message`; it lives entirely inside the
`chat.start('whatsapp', …)` prompt and never reaches the renderer or bus.
