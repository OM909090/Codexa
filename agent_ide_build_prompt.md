# 🧠 AI Agent IDE — Full Rebuild Specification Prompt
> Copy this entire document and paste it to your coding agent.

---

## 📌 CONTEXT & CURRENT PROBLEM

The current implementation (Antigravity AI Agent Workspace) has these issues:
- The browser panel shows a **screenshot-inside-screenshot** (recursive nesting) instead of a clean embedded live view.
- The browser and desktop panels lack proper **spatial layout** — the live view is too small and cramped.
- No **blue glowing edge animation** on the active agent panel.
- The desktop control mode does not show a clean **floating thought/action overlay** like UI-TARS.
- Agent operation status and thought reasoning are not visually prominent enough.

---

## 🎯 GOAL

Rebuild the UI into two distinct, toggleable modes:

| Mode | Description |
|------|-------------|
| **Browser Control Mode** | Split-panel layout with agent chat on the left, fully embedded live browser on the right |
| **Desktop Control Mode** | Full-screen desktop view with a floating minimal agent overlay (bottom-right) |

---

## 🏗️ STEP-BY-STEP BUILD INSTRUCTIONS

---

### STEP 1 — Fix the Browser Embedding (Critical)

**Problem:** You are currently rendering a `<img>` or screenshot stream inside the browser panel. This creates the "screenshot of a screenshot" recursive visual.

**Fix:** Replace the screenshot container with a proper embedded browser approach:

```
Option A (Electron/Tauri apps):
  Use a <webview> tag instead of <img>.
  Set src to the live browser URL being controlled.
  The webview renders the actual browser DOM, not a screenshot.

Option B (Web-based apps):
  Use an <iframe> with sandbox attributes for local URLs.
  For external URLs (cross-origin), use a proxy server that strips X-Frame-Options headers.
  Route agent browser_vision_control actions through this embedded frame.

Option C (Screenshot-based but visually fixed):
  If you must use screenshots (e.g., using Playwright/Puppeteer capture):
  - Stream frames at ≥15 FPS using WebSocket or Server-Sent Events
  - Render into a <canvas> element (not <img>) to avoid flicker
  - Size the canvas to fill 100% of the right panel
  - Remove ALL nested borders, title bars, and chrome from the screenshot
    (crop just the page content, not the browser window frame)
```

**Implementation:**
```html
<!-- WRONG - causes recursive screenshot issue -->
<div class="browser-panel">
  <img src="screenshot_stream" />  <!-- shows browser chrome inside -->
</div>

<!-- CORRECT - Option C with canvas -->
<div class="browser-panel">
  <canvas id="live-view" width="100%" height="100%"></canvas>
</div>

<script>
  const ws = new WebSocket('ws://localhost:PORT/browser-stream');
  const canvas = document.getElementById('live-view');
  const ctx = canvas.getContext('2d');

  ws.onmessage = (event) => {
    const img = new Image();
    img.onload = () => ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    img.src = URL.createObjectURL(new Blob([event.data], { type: 'image/jpeg' }));
  };
</script>
```

---

### STEP 2 — Layout Structure (Browser Control Mode)

Build a **two-column split layout** that fills the entire viewport:

```
┌─────────────────────────────────────────────────────────────────┐
│  HEADER BAR — agent name, status dot, mode toggle, stop button │
├──────────────────────────┬──────────────────────────────────────┤
│                          │                                      │
│   LEFT PANEL (38%)       │   RIGHT PANEL (62%)                  │
│                          │                                      │
│  ┌────────────────────┐  │  ┌──────────────────────────────┐   │
│  │  Agent Chat /      │  │  │                              │   │
│  │  Step Log          │  │  │   EMBEDDED BROWSER / CANVAS  │   │
│  │                    │  │  │   (fills entire right panel) │   │
│  │  Step 1: Navigate  │  │  │                              │   │
│  │  Step 2: Click...  │  │  │   No nested chrome.          │   │
│  │  Step 3: Wait...   │  │  │   No borders inside.         │   │
│  │                    │  │  │   Just the live page.        │   │
│  └────────────────────┘  │  └──────────────────────────────┘   │
│                          │                                      │
├──────────────────────────┴──────────────────────────────────────┤
│  BOTTOM BAR — GUI Agent Operation (Thought / Action / Command)  │
│  [Thought text] .............. [Action] ......... [Status pill] │
└─────────────────────────────────────────────────────────────────┘
```

**CSS layout:**
```css
.app-root {
  display: grid;
  grid-template-rows: 48px 1fr 120px;
  grid-template-columns: 38fr 62fr;
  height: 100vh;
  background: #0a0a0f;
}

.header       { grid-column: 1 / -1; }
.left-panel   { grid-row: 2; overflow-y: auto; }
.right-panel  { grid-row: 2; position: relative; overflow: hidden; }
.bottom-bar   { grid-column: 1 / -1; }
```

---

### STEP 3 — Layout Structure (Desktop Control Mode)

When the agent switches to **desktop control**, the layout changes completely:

```
┌─────────────────────────────────────────────────────────────────┐
│                                                                  │
│                                                                  │
│              FULL DESKTOP CAPTURE / CANVAS                       │
│              (entire viewport — 100vw × 100vh)                   │
│                                                                  │
│                                                                  │
│                                             ┌─────────────────┐ │
│                                             │  X  UI-AGENT    │ │
│                                             │─────────────────│ │
│                                             │ 🔵 Thought      │ │
│                                             │ I clicked the   │ │
│                                             │ gear icon and...│ │
│                                             │─────────────────│ │
│                                             │ ⚡ Action       │ │
│                                             │ click([0.22,    │ │
│                                             │ 0.75, ...])     │ │
│                                             └─────────────────┘ │
└─────────────────────────────────────────────────────────────────┘
```

**CSS for floating overlay:**
```css
.desktop-overlay {
  position: fixed;
  bottom: 24px;
  right: 24px;
  width: 320px;
  max-height: 280px;
  background: rgba(10, 10, 20, 0.92);
  border: 1px solid rgba(59, 130, 246, 0.4);
  border-radius: 12px;
  backdrop-filter: blur(20px);
  z-index: 9999;
  overflow: hidden;
}
```

---

### STEP 4 — Blue Glowing Edge Animation

This is the signature visual effect. Apply it to the **active panel border** and the **agent overlay** when the agent is actively working.

**CSS implementation:**
```css
/* Keyframe for the pulsing blue glow */
@keyframes agentGlow {
  0%   { box-shadow: 0 0 0px 0px rgba(59, 130, 246, 0); 
         border-color: rgba(59, 130, 246, 0.2); }
  50%  { box-shadow: 0 0 20px 4px rgba(59, 130, 246, 0.35),
                     0 0 40px 8px rgba(99, 102, 241, 0.15);
         border-color: rgba(99, 102, 241, 0.8); }
  100% { box-shadow: 0 0 0px 0px rgba(59, 130, 246, 0);
         border-color: rgba(59, 130, 246, 0.2); }
}

/* Animated border using gradient + pseudo-element */
.panel-active::before {
  content: '';
  position: absolute;
  inset: -1px;
  border-radius: inherit;
  padding: 1px;
  background: linear-gradient(
    135deg,
    #3b82f6,
    #6366f1,
    #8b5cf6,
    #3b82f6
  );
  background-size: 300% 300%;
  animation: borderFlow 3s ease infinite, agentGlow 2s ease-in-out infinite;
  -webkit-mask: linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0);
  -webkit-mask-composite: xor;
  mask-composite: exclude;
  z-index: 0;
}

@keyframes borderFlow {
  0%   { background-position: 0% 50%; }
  50%  { background-position: 100% 50%; }
  100% { background-position: 0% 50%; }
}

/* Apply only when agent is active */
.right-panel.agent-active { animation: agentGlow 2s ease-in-out infinite; }
.right-panel:not(.agent-active) { border-color: rgba(255,255,255,0.06); }
```

**JavaScript — toggle the class based on agent state:**
```js
// When agent starts running
agentState.on('start', () => {
  document.querySelector('.right-panel').classList.add('agent-active');
});

// When agent finishes or is stopped
agentState.on('stop', () => {
  document.querySelector('.right-panel').classList.remove('agent-active');
});
```

---

### STEP 5 — Agent Step Log (Left Panel)

Each step in the left panel should follow this visual structure:

```
┌──────────────────────────────────────────────┐
│ 🔵  Navigating to booking.com to start       │
│     hotel search.                            │
│                                              │
│ ├─ [Navigate] https://www.booking.com  ✅    │
│ ├─ [Click]    point<879,621>            ✅    │
│ ├─ [Wait]     —                         ⏳   │
└──────────────────────────────────────────────┘
```

**CSS for steps:**
```css
.step-group {
  padding: 12px 16px;
  border-left: 2px solid rgba(59, 130, 246, 0.3);
  margin: 8px 12px;
  background: rgba(255,255,255,0.02);
  border-radius: 0 8px 8px 0;
}

.step-title {
  font-size: 13px;
  color: rgba(255,255,255,0.7);
  margin-bottom: 8px;
  display: flex;
  align-items: center;
  gap: 8px;
}

.step-action {
  font-family: 'JetBrains Mono', monospace;
  font-size: 11px;
  color: rgba(255,255,255,0.45);
  padding: 3px 8px;
  background: rgba(255,255,255,0.04);
  border-radius: 4px;
  margin: 3px 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.badge-success { color: #22c55e; }
.badge-running { color: #facc15; animation: spin 1s linear infinite; }
.badge-pending { color: rgba(255,255,255,0.2); }
```

---

### STEP 6 — Bottom Agent Operation Bar

```
┌─────────────────────────────────────────────────────────────────┐
│  ⚙️  GUI Agent Operation                         ● Success      │
│  ──────────────────────────────────────────────────────────     │
│  💭 Thought   Need to check room availability for The Ritz-     │
│               Carlton, so I'll click the 'See availability'     │
│               button.                                           │
│  ⚡ Action    Click on the 'See availability' button.           │
│  📋 Command   click(point='<point>846 698</point>')             │
└─────────────────────────────────────────────────────────────────┘
```

**CSS:**
```css
.bottom-bar {
  display: grid;
  grid-template-columns: 1fr;
  border-top: 1px solid rgba(255,255,255,0.06);
  background: rgba(10, 10, 20, 0.9);
  padding: 12px 20px;
  gap: 6px;
}

.bottom-bar-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 12px;
  font-weight: 600;
  color: rgba(255,255,255,0.5);
  text-transform: uppercase;
  letter-spacing: 0.08em;
}

.status-pill {
  padding: 2px 10px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
}

.status-pill.success { background: rgba(34,197,94,0.15); color: #22c55e; }
.status-pill.idle    { background: rgba(255,255,255,0.07); color: rgba(255,255,255,0.4); }
.status-pill.running { background: rgba(59,130,246,0.15); color: #60a5fa; }

.operation-row {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  font-size: 12px;
}

.op-label {
  color: rgba(255,255,255,0.35);
  min-width: 72px;
  font-weight: 500;
}

.op-value {
  color: rgba(255,255,255,0.7);
  line-height: 1.5;
}

.op-command {
  font-family: 'JetBrains Mono', monospace;
  font-size: 11px;
  color: #93c5fd;
  background: rgba(59,130,246,0.08);
  padding: 2px 8px;
  border-radius: 4px;
}
```

---

### STEP 7 — Mode Toggle (Header)

Add a **Browser / Desktop** toggle in the header:

```
[ 🌐 Browser ] [ 🖥 Desktop ]
```

```js
// Toggle handler
function switchMode(mode) {
  const rightPanel = document.querySelector('.right-panel');
  const leftPanel  = document.querySelector('.left-panel');
  const desktopOverlay = document.querySelector('.desktop-overlay');

  if (mode === 'browser') {
    rightPanel.innerHTML = '<canvas id="live-view"></canvas>';
    leftPanel.style.display = 'flex';
    desktopOverlay.style.display = 'none';
    initBrowserStream();  // reconnect WebSocket for browser frames
  }

  if (mode === 'desktop') {
    rightPanel.innerHTML = '<canvas id="desktop-view"></canvas>';
    rightPanel.style.gridColumn = '1 / -1'; // full width
    leftPanel.style.display = 'none';
    desktopOverlay.style.display = 'flex';
    initDesktopStream();  // reconnect WebSocket for desktop frames
  }
}
```

---

### STEP 8 — Animation Continuity & Transitions

**Panel transition when switching modes:**
```css
.right-panel {
  transition: grid-column 0.4s cubic-bezier(0.4, 0, 0.2, 1),
              width 0.4s cubic-bezier(0.4, 0, 0.2, 1);
}

.left-panel {
  transition: opacity 0.3s ease, transform 0.3s ease;
}

.left-panel.hidden {
  opacity: 0;
  transform: translateX(-20px);
  pointer-events: none;
}
```

**Step item entrance animation:**
```css
@keyframes stepIn {
  from { opacity: 0; transform: translateY(8px); }
  to   { opacity: 1; transform: translateY(0); }
}

.step-group {
  animation: stepIn 0.25s ease forwards;
}
```

**Typing cursor on agent thought text:**
```css
@keyframes blink { 50% { opacity: 0; } }

.thought-text::after {
  content: '▋';
  animation: blink 1s step-end infinite;
  color: #3b82f6;
  margin-left: 2px;
}
```

---

### STEP 9 — Color Palette & Typography

```css
:root {
  /* Backgrounds */
  --bg-base:    #07070e;
  --bg-panel:   #0d0d1a;
  --bg-surface: #12121f;
  --bg-hover:   rgba(255,255,255,0.04);

  /* Blue glow system */
  --blue-core:  #3b82f6;
  --blue-mid:   #6366f1;
  --blue-soft:  rgba(59,130,246,0.15);
  --blue-dim:   rgba(59,130,246,0.08);

  /* Text */
  --text-primary:   rgba(255,255,255,0.88);
  --text-secondary: rgba(255,255,255,0.5);
  --text-muted:     rgba(255,255,255,0.25);

  /* Status */
  --success: #22c55e;
  --warning: #facc15;
  --error:   #f87171;

  /* Borders */
  --border-dim:    rgba(255,255,255,0.06);
  --border-active: rgba(59,130,246,0.5);
}

/* Fonts — load from Google Fonts or bundle locally */
/* Display: 'Geist' or 'DM Sans' */
/* Mono:    'JetBrains Mono' */
body {
  font-family: 'DM Sans', sans-serif;
  background: var(--bg-base);
  color: var(--text-primary);
}
```

---

### STEP 10 — Final Checklist Before Shipping

- [ ] Browser canvas fills the full right panel — no nested browser chrome visible
- [ ] Blue animated border appears ONLY when agent is actively running
- [ ] Desktop mode hides left panel and shows floating overlay (bottom-right)
- [ ] Floating overlay shows: Agent name, Thought text, Action label, Action command (monospace)
- [ ] Step log in left panel animates in sequentially
- [ ] Bottom bar updates in real-time: Thought → Action → Command → Status pill
- [ ] Mode toggle (Browser / Desktop) switches layout with smooth CSS transition
- [ ] No screenshot-in-screenshot recursive visuals anywhere
- [ ] Font is loaded correctly (not falling back to system fonts)
- [ ] All animations pause when agent is stopped (class removed)
- [ ] Canvas stream reconnects automatically if WebSocket drops

---

## 🔗 REFERENCE SUMMARY

| Feature | Reference Image | Implementation |
|---------|----------------|----------------|
| Split panel layout | Image 2 (volcengine) | CSS Grid 38/62 split |
| Embedded browser | Image 2 (right panel) | `<canvas>` + WebSocket stream, no chrome |
| Blue glowing border | Image 2 (active panel) | CSS animated gradient border + box-shadow |
| Floating thought overlay | Image 3 (UI-TARS) | `position: fixed; bottom: 24px; right: 24px` |
| Desktop full-screen capture | Image 3 | Canvas 100vw×100vh, overlay on top |
| Step-by-step log | Image 2 (left panel) | Sequential animation, monospace commands |
| Bottom operation bar | Image 2 (bottom) | Thought / Action / Command / Status pill |

---

*End of build specification. Paste this entire document to your agent and instruct it to implement each step in order.*
