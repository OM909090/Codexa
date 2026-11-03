/**
 * The bundled "Computer Use" playbook.
 *
 * WHY IT IS BUNDLED IN THE APP (and not left to the driver's own skill pack):
 *  • The official pack (`cua-driver skills install`, published on ClawHub as
 *    `cua/driver`) is written for the driver's LATEST surface: it teaches
 *    `element_token` snapshots, `run_steps`, `run_script` and `get_guide` — tools
 *    that do not exist in every driver build Codexa actually runs, and it
 *    defaults to the `cua-driver` CLI instead of MCP, which Codexa forbids for
 *    desktop control. Its companion files (LINUX.md, WORKFLOW.md, …) live
 *    outside the workspace, where the agent cannot read them.
 *  • The system prompt and `computer_use_start` both tell the model to
 *    `load_skill "Computer Use"`. Until something answered that name, the model
 *    was told to follow a playbook that did not exist.
 *
 * So this file IS that playbook, authored against the INSTALLED driver's real
 * tool surface: every tool name, every required field and every error string
 * below was read out of the driver itself (`cua-driver list-tools`,
 * `cua-driver describe <tool>`, and a live MCP probe), not guessed.
 *
 * THE DRIVER'S SURFACE MOVES between releases (0.28 → 0.37 in the time this
 * was written: batching arrived in 0.35, `list_windows` was reworked in 0.36,
 * `get_guide` and the refusal `hint`/`next_call` fields in 0.37). The playbook
 * therefore names the version-dependent parts explicitly and tells the agent
 * which surface it has (the start result states the version).
 *
 * It is written to the data dir as a normal skill
 * (`<dataDir>/skills/computer-use/SKILL.md`) so the ordinary skill machinery —
 * index, `find_skills`, `load_skill` — picks it up like any other playbook.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createLogger } from '@shared/logger'

const log = createLogger('computer-use')

/** The name the model must pass to `load_skill`. */
export const COMPUTER_USE_SKILL_NAME = 'Computer Use'

/** Directory name under the skills root (the slug, not the display name). */
export const COMPUTER_USE_SKILL_SLUG = 'computer-use'

/**
 * The playbook body.
 *
 * Structure mirrors what the model actually has to decide, in the order it has
 * to decide it: what am I controlling → which exact target → what does it look
 * like right now → one action → did it work → how do I leave.
 */
export const COMPUTER_USE_SKILL_MARKDOWN = `---
name: Computer Use
description: Drive real desktop applications on this machine through the Cua Driver tools (mcp__cua-driver__*) — pick the exact window, act on one element at a time, verify the result, and leave the machine as you found it. Use for any task that needs a native GUI app (a native dialog, a desktop app, an OS UI), not for web pages (BrowserOS) and not for files (file tools).
category: Computer Use
topics:
  - desktop
  - gui
  - automation
workspaces:
  - assistant
  - code
  - telegram
---

# Computer Use

Drive native desktop applications on the owner's machine with the Cua Driver tools
(\`mcp__cua-driver__*\`). Everything below describes the tools AS THEY ARE on
this machine: the exact names, the fields each one requires, and the errors you
will actually hit.

## 0. Which surface you have

The start result (\`computer_use_start\`) states the driver version, and the
driver's tool surface CHANGES between releases:

- **0.35+ — batch.** \`run_steps\` runs several actions in ONE call and merges
  the observation into it. Use it whenever you already know the next actions.
- **0.36+ — richer \`list_windows\`.** It returns structured rows (with
  \`app_name\`, \`z_index\`, bounds) and the text carries \`window_id=\` and
  \`app=\` instead of \`xid=\`.
- **0.37+ — the driver's own guide and refusal hints.** \`get_guide\` returns
  the driver's documentation on demand, and every refused call carries a
  \`hint\` (what to do next) and a \`next_call\` (safe to run as is).

Everything below is written for the NEWER surface, with the older form given
where it differs. If a tool you are told about is not in your tool list, your
driver is older: use the single-call path (§2) and skip the batching section.

## 1. What you are controlling

- The owner's REAL desktop session — the same apps, accounts and files they see.
  A click you make happens on their machine, in their apps, with their login.
- The driver works in the BACKGROUND. It reads the UI through the accessibility
  bus (AT-SPI) and injects input without moving the pointer and without raising
  the window. The owner can keep working while you do. A window that is behind
  other windows is still fully usable — that is the point.
- You drive ONE window at a time and every action must name that window
  (\`pid\` + \`window_id\`). You are not "using the computer"; you are using a
  specific window of a specific process.
- The browser is NOT here. Web pages go to BrowserOS (\`mcp__browseros__*\`).
  Files go to your file tools. This skill is for native GUI apps and OS dialogs.
- If the app you need is a web page inside a browser, drive it through
  BrowserOS instead of clicking at pixels in a browser window.

## 2. The loop — do not improvise a different one

1. **START** — \`computer_use_start\` once per task. It opens the driver,
   registers \`mcp__cua-driver__*\` and tells you the driver version. It reports
   "already running" if it is up.
2. **ORIENT** — find the exact target before you touch anything:
   - \`list_windows\` → every top-level window, as TEXT (and, on 0.36+, as
     structured rows). This build prints a table, NOT json — read \`window_id=\`
     (0.36+) or \`xid=\` (older) as the window id, and the number in
     \`pid=Some(...)\` (older) or \`pid=\` (newer) as the pid. See §5.
   - \`list_apps\` → running AND installed apps, with \`launch_path\` to start
     one (\`launch_app({launch_path})\`). On Linux it prints EVERY process —
     600+ rows, most of them kernel threads — so read it for the app you
     want, not for an overview. For per-window state use \`list_windows\`.
   - \`get_accessibility_tree\` → a cheap discovery read of processes and
     visible windows when the target is not obviously one of them.
3. **OBSERVE** — \`get_window_state\` on that exact target. It returns the
   element tree (with an \`element_token\` per actionable row), the window
   metadata, and a screenshot. Ground on the tree AND the picture; the tree
   lies on some surfaces.
4. **ACT** — one action, one element: \`click\`, \`type_text\`, \`set_value\`,
   \`press_key\`, \`hotkey\`, \`scroll\`, \`invoke_menu\` — or, on 0.35+, ONE
   \`run_steps\` batch for the actions you already know (§2a).
5. **VERIFY** — re-read the state and look for the postcondition. A tool call
   that returned without an error is NOT proof the app did what you wanted.
6. **END** — \`computer_use_stop\`, then say what you did and what you verified.

Checkpoints, not keystroke counting: verify after a meaningful state change
(after a dialog opens, after a save, before you finish). Re-read after every
action only when the next action depends on the new state.

## 2a. Batch what you already know (driver 0.35+)

Every model turn costs seconds, and a read after every action doubles the
turns. \`run_steps\` runs the actions you have ALREADY decided in ONE call and
merges the observation into it (\`observe:{}\`).

\`\`\`
mcp__cua-driver__run_steps {
  "pid": 4060, "window_id": 65011719,
  "steps": [
    { "set_value": { "role": "textfield", "name": "Email", "value": "ada@example.com" } },
    { "click": { "role": "button", "name": "Submit" } },
    { "expect": [ { "name": "Confirm", "gone": true } ] }
  ],
  "observe": {}
}
\`\`\`

- **Name the window ONCE** on the batch (\`pid\` + \`window_id\`, or \`app\` /
  \`window\`) — every step that names no window inherits it. That is the whole
  point: the "Missing required integer field: pid" death spiral disappears.
- **Target by name, not by index**: a step may carry \`role\` (\`button\`,
  \`textfield\`, \`link\`, \`menuitem\`, …), \`name\` (the element's label),
  \`nth\` (0-based when several match), and \`app\` / \`window\`. The batch reads
  the window fresh and waits up to 3 s for the element, so ONE batch can cross
  screens. Several matches fail with the candidates listed — add \`nth\` or a
  fuller name.
- **Check inside the batch**: a step may carry \`wait_for\` (checked BEFORE the
  action) and \`expect\` (one check, or up to four, checked AFTER it). A check is
  \`{role?, name?, text?, gone?, value?, value_contains?, enabled?, selected?}\`.
  \`gone:true\` waits for something to disappear. A check that does not hold
  fails the step and says what was found instead — that is your verification,
  inside the call you already had to make.
- **Order matters**: an action that reshuffles the window invalidates the
  element tokens of later steps. Put element-targeted actions first, or target
  later steps by role/name.
- The batch stops at the first failure and reports per-step status, WHICH step
  failed and in which phase (wait_for / find / action / expect). Steps before
  the failure DID run and are not rolled back — but every step is VALIDATED
  before the first one runs, so a malformed or ambiguous step changes nothing.
- The observation is a DIFF: "changed since sNNNNNNNN: 7 added, 1 changed,
  0 removed", with the new rows, the reindexed ranges and which snapshots are
  now stale. Use the NEW snapshot id in element_tokens — a token from the
  previous read is dead.
- When a click opens a menu or a dialog, the result names the popup window
  and how to address it: "popup (window_id 94372072) is open: call
  get_window_state(pid, window_id) to index its items".
- Limits: at most 64 steps, 60 s for the whole batch, \`delay_ms\` pauses
  between steps (max 2000).
- \`foreground_fallback:true\` retries a step once in the FOREGROUND when the app
  ignores background input (Electron and LibreOffice do). It activates the
  window and the pointer may move — only with the owner's OK (§6).
- \`run_script\` (0.35+) is the same idea with LOGIC: JavaScript inside the
  driver, for a loop over rows, a branch on what the app shows, or a retry. It
  passes the same session, permission and approval checks as a direct call, so
  it grants nothing extra — but it can repeat without a model turn in between,
  so keep it bounded and prefer \`run_steps\` for anything you have already
  decided.

## 3. The fields that break the call

These two are where most failed attempts die. The driver's errors are literal:
\`Missing required integer field: pid\`.

- **\`pid\` is required by nearly every action tool** — \`get_window_state\`,
  \`click\`, \`type_text\`, \`press_key\`, \`hotkey\`, \`scroll\`, \`set_value\`,
  \`verify_state\`, \`invoke_menu\`, \`zoom\`, \`bring_to_front\`. Get it from
  \`list_windows\` (or \`list_apps\`) and pass it EVERY time. Never guess it and
  never leave it out because "the window is obvious".
- **\`window_id\`** is required by \`verify_state\`, \`invoke_menu\` and \`zoom\`;
  \`get_window_state\` requires it on older drivers and accepts it without on
  0.37+ (pid alone then picks the window). It comes from the same
  \`list_windows\` row.
- **Targeting an element: use \`element_token\`, not \`element_index\`.** The
  token is a string in the snapshot that already carries the pid, the window and
  the snapshot id. If you use \`element_index\` instead you must ALSO pass the
  matching \`snapshot_id\` (and \`window_id\`) — a bare index is refused with
  "bare element_index is not accepted; pass element_token, or snapshot_id
  together with element_index".
- **Never invent an index.** Only the numbers in the snapshot you just took are
  real.

Example (the shape of a correct turn — the outputs are verbatim from this build):

\`\`\`
mcp__cua-driver__list_windows
  → Found 4 windows:
        window_id=65011719 pid=4060 "om@om: ~" 1910x1009+5+66 app=qterminal
    (older drivers: [xid=65011719] pid=Some(4060) "om@om: ~" 1910x1009+5+66)

mcp__cua-driver__get_window_state { "pid": 4060, "window_id": 65011719 }
  → "window_id=65011719 pid=4060 elements=11 walk_ms=153 snapshot_id=s00000001"
    "element_token for row [N] = s00000001:N (row [1] is "s00000001:1")"
    then the tree:
        - frame = "om@om: ~"
                  - [1] push button "X" [actions=[Press,SetFocus]]

mcp__cua-driver__click { "pid": 4060, "element_token": "s00000001:1" }

mcp__cua-driver__get_window_state { "pid": 4060, "window_id": 65011719 }
  → the tree no longer shows that button? Then the click landed.
\`\`\`

Reading the tree: only lines with a bracketed \`[N]\` are actionable, and
\`actions=[...]\` says what the element supports (\`Press\`, \`SetFocus\`,
\`SetValue\`, \`ShowMenu\`, \`Increase\`, \`Decrease\`). A line without an index
(\`label = "Find:"\`) is decoration — you cannot click it; click the control
next to it. On 0.36+ the same tree is also available as \`tree_markdown\` in the
structured result, with \`total_element_count\`, \`returned_element_count\` and
\`truncated\`.

## 4. Elements are a per-snapshot cache

The driver caches element indices per \`(pid, window_id)\`, and the NEXT
\`get_window_state\` of that window REPLACES the cache. Every snapshot gets a
fresh \`snapshot_id\` (\`s00000001\`, \`s00000002\`, …) and the token is
\`<snapshot_id>:<element_index>\`, so:

- Re-snapshot before you act on something you read a while ago, or act with a
  token from a stale snapshot and you will get an explicit stale error.
- After a re-snapshot, the old tokens are dead. Re-read them.
- One snapshot is also your verification: compare the new tree with what you
  expected to see.
- On 0.36+ a read can be a DIFF: \`since:"latest"\` returns only the rows that
  changed since your last read of that window, plus a new snapshot id. That is
  the cheap way to check one thing changed without re-reading the whole tree.
- Huge trees (Electron apps, web views) can be thousands of rows. Bound the
  read with \`query\` (substring match) or \`max_elements\` / \`max_depth\`, then
  widen only if the target is missing. A full snapshot of a big app is a
  context-window bomb. The response also reports \`total_element_count\` and
  \`returned_element_count\` — when they differ, your bound hid something.

## 5. Choosing the right target

- \`list_windows\` prints a TEXT table, one line per window:
  \`window_id=65011719 pid=4060 "om@om: ~" 1910x1009+5+66 app=qterminal\` (0.36+),
  or \`[xid=65011719] pid=Some(4060) "om@om: ~" 1910x1009+5+66\` (older). Read
  \`window_id=\` / \`xid=\` as the \`window_id\` and the number inside
  \`pid=Some(...)\` / \`pid=\` as the \`pid\` (the \`Some(...)\` is a Rust Option,
  not part of the value). The title is in quotes; the trailing \`WxH+X+Y\` is the
  geometry. On 0.36+ the same data arrives as structured rows with
  \`app_name\`, \`z_index\` and \`bounds\` — prefer those, and use \`z_index\`
  (higher = closer to the front) to pick the frontmost window. If every
  z_index is null, the stacking order is UNKNOWN: pick by title, and if two
  windows share a title, ask the owner which one they mean.
- \`"Desktop"\` and \`"xfce4-panel"\` are the root window and the panel. They are
  not application targets; the root window's tree is empty (\`elements=0\`).
- One process can own several windows. Always pass the \`window_id\` you meant.
- A window that is not listed may belong to a process that is starting, may be
  on another workspace, or may be a modal that belongs to the app you already
  targeted. Check \`get_accessibility_tree\` before hunting.
- To open something: \`launch_app({launch_path})\` using the \`launch_path\` from
  \`list_apps\` (it is the exact \`Exec=\` command), or
  \`launch_app({name})\` for a command, or \`launch_app({urls:[...]})\` for a URL.
  It launches in the background — then find its window with \`list_windows\`.

## 6. Input rules

- \`delivery_mode\` defaults to \`background\`: the target is never activated or
  raised, and your input does not interrupt the owner. Keep it that way.
- If a tool answers \`background_unavailable\`, that route is closed — it is NOT
  permission to steal focus. Try the element route (click by token, \`set_value\`,
  \`invoke_menu\`), or retry THAT ONE action with \`delivery_mode:"foreground"\`
  only when the user asked for visible control. The driver's own \`hint\` on
  such a refusal says the same thing; read it.
- \`bring_to_front\` is the explicit escalation and it breaks the
  no-foreground contract. Use it for a surface that must stay foreground across
  several calls (a remote-desktop session) or when the owner asked to watch.
- \`set_value\` (AT-SPI SetValue) is the reliable way to fill a text field: it
  sets the value directly, no keystroke race. \`type_text\` sends real
  keystrokes — use it for apps that only react to key events.
- \`type_text\` needs \`text\`; \`press_key\` needs \`key\` ("Return", "Tab",
  "Escape"); \`hotkey\` needs \`keys\` (["ctrl","s"]); \`scroll\` needs
  \`direction\` ("up"/"down"/"left"/"right", plus optional \`by\`:
  "line"|"page" and \`amount\`).
- \`invoke_menu\` takes an exact menu path (\`path: ["File","Save"]\`) and
  resolves one native level at a time. It fails closed on a wrong path — better
  than hunting a menu bar with pixels.
- Pixel coordinates (\`x\`, \`y\`) are the LAST resort: only for canvases and
  custom-drawn surfaces that are not in the tree. Pixels are window-local and go
  stale the moment the window moves or the layout changes. After a \`zoom\`,
  pass \`from_zoom:true\` so the coordinates are translated back.

## 7. Never drive the desktop from the shell

\`xdotool\`, \`ydotool\`, \`wmctrl\`, \`xte\`, \`wtype\`, \`scrot\`, \`maim\`,
\`import\`, \`gnome-screenshot\`, \`xfce4-screenshooter\` are refused by Codexa
and are unreliable anyway. \`import\` in particular is a screenshot command that
also drives the GUI from the shell. The ONLY way to touch the desktop is the
\`mcp__cua-driver__*\` tools. Launching an app is the one shell-shaped action
you may need, and even that has a tool: \`launch_app\`.

## 8. When it fails

| What you see | What it means | Do this |
| --- | --- | --- |
| \`Missing required integer field: pid\` | you did not pass the target's pid | get it from \`list_windows\`/\`list_apps\` and pass it on every call (or name the window once on a \`run_steps\` batch) |
| \`Missing required integer field: window_id\` | you did not name the window | pass the \`window_id\` from the same list_windows row |
| stale element / snapshot error | the element cache was replaced | re-snapshot and use the fresh token |
| "bare element_index is not accepted" | you sent an index without the snapshot | use the \`element_token\`, or add \`snapshot_id\` next to the index |
| "\`nth\` must be a non-negative integer (0 is the first match)" | a driver-side check that rejects 0 even though 0 IS the first match | use the \`element_token\` from the read, or a more exact \`name\` instead of \`nth\` |
| the tree came back with \`elements=0\` | that window exposes no accessibility content (the root window, a panel, or an app with no AT-SPI) | pick a different window from \`list_windows\`; do NOT start clicking pixels blindly |
| \`background_unavailable\` | that input route is closed in this session | use the element route, or escalate ONE action to \`foreground\` if the user asked for visible control |
| \`surface_identity_unproven\` | capture could not prove which surface it grabbed (common on Wayland) | you get the tree without a screenshot: trust the tree, do not invent pixel coordinates |
| \`no top-level windows returned\` / X11 display not reachable | the driver cannot see the desktop | the session bus or display is wrong; say so plainly instead of clicking blind |
| AT-SPI bus not reachable | the accessibility bus is off, so element-level control is impossible | element control is unavailable; do not fall back to blind coordinates — report the limitation |
| the tool is not in the list | it was withheld on purpose (sessions, the driver's own browser, recording, self-configuration, the force-kill, the JavaScript runner) | use the stateless tools — that is the supported path; there is no session to start |
| the connection closed | the driver process died | call \`computer_use_start\` again; the tools come back with it |
| the click did nothing | the element was not actionable, or the app needs a different rung | re-read the state, then try \`invoke_menu\`, a keyboard route, or a different element |

## 8a. A refusal tells you what to do next (driver 0.37+)

A refused call is not a dead end. Read two fields on the result:

- **\`hint\`** — one sentence: what to do next. Read it before you give up or
  reach for pixels.
- **\`next_call\`** — \`{tool, arguments}\`, a call that is safe to run as is. It
  is usually a read (\`get_window_state\`, \`list_windows\`) or a call that keeps
  the owner's window where it is. Make it, then decide.

Codexa surfaces both as text, prefixed so you can tell them from the raw
error: \`[driver hint] …\`, \`[driver next call] mcp__cua-driver__<tool> {…}\`,
plus \`[driver code] <refusal code>\` and \`[driver suggestion] …\` when the
server sent them. **Follow the hint and make the next call** — it is the
vendor's own answer, already validated.

Two rules that matter more than they look:

- A FOREGROUND retry is never a \`next_call\`. When the hint names
  \`delivery_mode:"foreground"\` it comes with a condition: only if the owner
  allows the window to come forward. Without that, the step is blocked — say so
  and why; do not force it.
- \`next_call\` is advice, not an automatic retry: never replay a partial or
  unknown action without a fresh read.

The driver also nudges: after three single action calls in a row, the result
carries a hint to chain the next ones with \`run_steps\`. Every model turn
costs seconds, so chain actions whenever you already know the next few steps.

## 8b. Ask the driver, don't guess (driver 0.37+)

\`get_guide\` returns the driver's OWN documentation, version-matched, on demand:
topics are \`overview\`, \`drag\`, \`browser\`, \`permissions\`, \`batching\`,
\`menus\`. Call it with no topic to list them. Use it when a mechanic in this
skill does not cover your case — it is the same text the driver's authors
wrote for the build you are actually running.

## 9. Proving it worked

- \`verify_state\` takes \`pid\`, \`window_id\` and \`expect\` (one to eight
  predicates: an element with a label/role exists, a value equals, an element is
  enabled/selected). A predicate comes back satisfied, unsatisfied or
  UNKNOWN — unknown is never success.
- On 0.35+ a \`run_steps\` batch can carry \`expect\` / \`wait_for\` checks per
  step: the check runs inside the call you already had to make, and a check
  that does not hold fails the step with what was found instead.
- Otherwise re-read with \`get_window_state\` and look at the thing you changed
  (the title, the value, the new row, the dismissed dialog).
- Do not narrate a success you have not observed. "I clicked Save" is a claim
  about a call; "the title no longer shows the unsaved marker" is a claim about
  the app.

## 10. Leaving the machine as you found it

- Close what you opened unless the task needs it open — through the app's OWN
  UI (its Quit/close control), never by killing the process: killing loses
  unsaved work, and the force-kill tool is not offered for that reason.
- Do not leave a modal dialog, a half-typed form or a running command behind.
- Do not change settings, profiles, permissions or security state as "setup".
- \`computer_use_stop\` at the end of the task — it stops the driver and
  unregisters the tools. The owner's machine should not keep a desktop-control
  server running because of one task.
- Then report: what you did, what you verified, and anything you left for the
  owner (an unsaved document, a permission prompt, a decision only they can
  make).

## 11. This is the owner's real machine

Every keystroke can hit a real app with real data and a real login. The owner may
be watching, or may come back to a half-finished form. So:

- Do not type credentials, log in to anything, or handle their secrets.
- Do not send, post, buy, delete, publish, or close a document with unsaved
  changes unless the task explicitly asked for that exact action.
- When a step is irreversible and the task is ambiguous, do the reversible part
  and ask the owner for the one decision that is theirs.
- If the task is about an app that is not open yet, launching it is fine; typing
  their password into it is not, unless they asked for exactly that.
`

/** Where the skill was written, and whether the file changed. */
export interface ComputerUseSkillInstall {
  /** Absolute path of the SKILL.md that is now on disk. */
  path: string
  /** True when the file was (re)written, false when it was already current. */
  written: boolean
}

/**
 * Write the bundled playbook into the skills root so the ordinary skill
 * machinery indexes it: the system prompt and `computer_use_start` both tell
 * the model to `load_skill "Computer Use"`, so that name must resolve.
 *
 * Idempotent — the file is only rewritten when its content actually changed,
 * so a normal launch does no I/O churn. The app owns this file: it is written
 * on every boot, and a user-authored skill of the same name would be shadowed
 * (give yours a different name).
 */
export function installComputerUseSkill(skillsRoot: string): ComputerUseSkillInstall {
  const dir = join(skillsRoot, COMPUTER_USE_SKILL_SLUG)
  const file = join(dir, 'SKILL.md')
  let written = false
  try {
    mkdirSync(dir, { recursive: true })
    let current: string | null = null
    try {
      current = readFileSync(file, 'utf8')
    } catch (err) {
      // A missing file is the normal first-boot case, not a fault.
      log.debug('computer-use skill file not present yet', { path: file, error: String(err) })
      current = null
    }
    if (current !== COMPUTER_USE_SKILL_MARKDOWN) {
      writeFileSync(file, COMPUTER_USE_SKILL_MARKDOWN, 'utf8')
      written = true
    }
  } catch (err) {
    // A read-only data dir is not a reason to fail startup: the skill is an
    // enhancement, and `computer_use_start` still works without it.
    log.warn('computer-use skill install failed', { path: file, error: String(err) })
  }
  return { path: file, written }
}
