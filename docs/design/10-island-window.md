# 10 — Island Window: Design Infrastructure

> Codexa's Dynamic Island — a premium floating AI companion pill.

---

## 1. Current State Analysis

### What Works

- Transparent `BrowserWindow` with `frame: false`, `transparent: true`, `alwaysOnTop: true` — solid Electron foundation.
- Glass effect via `backdrop-filter: blur(24px) saturate(140%)` on the pill — reads as premium.
- CSS custom property (`--ac`, `--acsoft`) system for per-workspace accent colour — flexible.
- Mic button with pulse animation and listening state differentiation.
- Text input fallback when mic is unavailable.
- Voice pipeline (STT/TTS) integration with barge-in, token buffering, and PCM playback — functional audio loop.

### What's Broken / Dated

| Problem | Detail |
|---|---|
| **Fixed geometry** | `ISLAND_W=420, ISLAND_H=220` hardcoded — no snap zones, no multi-monitor, no floating repositioning. |
| **No state visuals** | All states (idle, listening, thinking, speaking, acting, error) share nearly identical look — the user can't distinguish them at a glance. |
| **Primitive waveform** | 5 identical bars, fixed `@keyframes bar` cycling 5–16px — no real audio reactivity, no per-state colour shift. |
| **No error state** | `IslandStatus` includes `'error'` but CSS/TSX has zero visual treatment for it. |
| **Response panel** | `response-panel` is a flat box with an `x` close button — no slide animation, no scroll management, no action buttons (copy, open app). |
| **Dot indicator** | Single 10px dot with a basic scale pulse — insufficient visual hierarchy, blends into the pill. |
| **No mini/full mode** | Only one density — no compact idle mode vs expanded active mode. |
| **No drag affordance** | `-webkit-app-region: drag` on the full pill — no visual cue, no snap-back, no constrained dragging. |
| **Accessibility** | No `aria-label`, no `role`, no keyboard focus management, no reduced-motion media query. |
| **Performance** | No `will-change`, no GPU layer hints — animations run on the compositor thread by accident, not by design. |
| **Text overflow** | `max-height: 20px` on `.response-text` with no smooth transition to expanded state. |
| **No shimmer/processing** | Thinking/acting states show static "Thinking…" text — no motion to signal activity. |

---

## 2. New Design Vision

**"Premium Floating AI Companion"**

The island is a living, breathing presence on the desktop. It communicates state through colour, motion, and light — never through text alone. It is:

- **Minimal at rest** — a slim, elegant pill that fades into the desktop wallpaper.
- **Expressive when active** — pulsing glows, animated waveforms, shimmer effects that signal exactly what the AI is doing.
- **Responsive to interaction** — expanding panels slide smoothly, text reveals character-by-character, buttons have satisfying micro-interactions.
- **Accessible and performant** — GPU-accelerated, reduced-motion aware, keyboard-navigable.

Design principles:
1. **State-first design** — every visual change communicates state.
2. **Progressive disclosure** — idle → active → expanded → full.
3. **Colour as signal** — accent colour shifts hue/tone per state.
4. **Motion with meaning** — every animation has a purpose; no decorative spinners.

---

## 3. Window Geometry

### 3.1 Size Constants

```typescript
// islandWindow.ts
const PILL_W = 340          // collapsed pill width
const PILL_H = 52           // collapsed pill height
const PILL_W_MAX = 420      // max width when text content is long
const PANEL_H = 260         // expanded response panel height
const WINDOW_W = 440        // browser window width (pill + padding)
const WINDOW_H = PILL_H + PANEL_H + 16  // full height with panel
const SNAP_MARGIN = 12      // pixels from screen edge for snap zones
```

### 3.2 Docked Position (Default)

```typescript
// Top-center of primary display, 12px from top edge
const { workArea } = screen.getPrimaryDisplay()
const x = Math.round(workArea.x + (workArea.width - WINDOW_W) / 2)
const y = workArea.y + SNAP_MARGIN
```

### 3.3 Floating Position

When the user drags the pill:
- Restrict Y to `[workArea.y + SNAP_MARGIN, workArea.y + workArea.height * 0.4]` — never below 40% of screen.
- Restrict X to `[workArea.x + SNAP_MARGIN, workArea.x + workArea.width - WINDOW_W - SNAP_MARGIN]`.
- On mouse-up, snap to nearest snap zone.

### 3.4 Snap Zones

```
┌─────────────────────────────────────────┐
│  ┌─ TOP-CENTER (default) ─┐            │
│  │         ╔═══╗           │            │
│  └─────────╚═══╝───────────┘            │
│                                         │
│  LEFT-CENTER ──── ╔═══╗ ──── RIGHT-CENTER│
│                   ╚═══╝                 │
│                                         │
│  ┌─── BOTTOM-CENTER ───┐               │
│  │      ╔═══╗          │               │
│  └──────╚═══╝──────────┘               │
└─────────────────────────────────────────┘
```

Snap zones (distance threshold: 40px from edge center):

| Zone | Position | Use Case |
|---|---|---|
| `top-center` | Top edge, centered | Default docked |
| `left-center` | Left edge, vertical center | Secondary monitor setups |
| `right-center` | Right edge, vertical center | Secondary monitor setups |
| `bottom-center` | Bottom edge, centered | Less common, available |

On snap: animate `x, y` to target with 250ms `cubic-bezier(0.34, 1.56, 0.64, 1)` (spring overshoot).

### 3.5 Multi-Monitor Support

```typescript
// On drag, detect which display the pill center intersects
const cursorPoint = screen.getCursorScreenPoint()
const display = screen.getDisplayNearestPoint(cursorPoint)
const { workArea } = display

// Recalculate snap zones relative to that display's workArea
```

The island can be dragged between monitors. On release, snap to the nearest zone on the current monitor.

### 3.6 Drag Behavior

```css
.island-stage {
  -webkit-app-region: drag;
  cursor: grab;
}

.island-stage:active {
  cursor: grabbing;
}
```

- `-webkit-app-region: drag` on the stage (except interactive elements which are `no-drag`).
- During drag: pill gets `opacity: 0.92` and `transform: scale(1.02)` — subtle lift.
- On snap: brief 150ms overshoot animation.

---

## 4. Pill Design

### 4.1 Base Pill

```css
.pill {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 16px;
  min-height: 36px;
  min-width: 200px;
  max-width: var(--pill-max-w, 380px);
  border-radius: 999px;

  /* Glass background — three-layer system */
  background:
    linear-gradient(
      135deg,
      rgba(255, 255, 255, 0.03) 0%,
      rgba(255, 255, 255, 0.01) 100%
    ),
    rgba(10, 16, 18, 0.78);
  backdrop-filter: blur(28px) saturate(150%);
  -webkit-backdrop-filter: blur(28px) saturate(150%);

  /* Border — state-dependent, see §5 */
  border: 1px solid var(--pill-border, rgba(95, 191, 199, 0.12));

  /* Shadow system — three tiers */
  box-shadow:
    var(--pill-shadow-ambient, 0 4px 16px rgba(0, 0, 0, 0.3)),
    var(--pill-shadow-accent, 0 0 0 transparent),
    inset 0 1px 0 rgba(255, 255, 255, 0.04);

  transition:
    max-width 0.35s cubic-bezier(0.22, 1, 0.36, 1),
    border-color 0.3s ease,
    box-shadow 0.3s ease,
    transform 0.15s ease,
    opacity 0.15s ease;

  -webkit-app-region: drag;
  cursor: grab;
  position: relative;
  overflow: hidden;

  /* GPU acceleration */
  will-change: transform, box-shadow;
  contain: layout style;
}
```

### 4.2 Shadow System (Three Tiers)

```css
/* Tier 1: Ambient — always present */
--pill-shadow-ambient: 0 4px 16px rgba(0, 0, 0, 0.3);

/* Tier 2: Accent glow — state-dependent */
--pill-shadow-accent: 0 0 0 transparent;           /* idle */
--pill-shadow-accent: 0 0 20px var(--acsoft);       /* active */
--pill-shadow-accent: 0 0 30px var(--acsoft), 0 0 60px var(--acsoft-dim); /* speaking */

/* Tier 3: Inset highlight — always present */
inset 0 1px 0 rgba(255, 255, 255, 0.04);
```

### 4.3 State-Dependent Border/Glow

```css
.pill[data-state="idle"] {
  --pill-border: rgba(95, 191, 199, 0.10);
  --pill-shadow-accent: 0 0 0 transparent;
}

.pill[data-state="listening"] {
  --pill-border: var(--ac, #5fbfc7);
  --pill-shadow-accent: 0 0 20px var(--acsoft);
  animation: pill-border-breathe 2s ease-in-out infinite;
}

.pill[data-state="thinking"] {
  --pill-border: var(--ac, #5fbfc7);
  --pill-shadow-accent: 0 0 16px var(--acsoft);
}

.pill[data-state="speaking"] {
  --pill-border: var(--ac, #5fbfc7);
  --pill-shadow-accent:
    0 0 20px var(--acsoft),
    0 0 48px var(--acsoft-dim);
}

.pill[data-state="acting"] {
  --pill-border: var(--ac, #5fbfc7);
  --pill-shadow-accent: 0 0 12px var(--acsoft);
}

.pill[data-state="error"] {
  --pill-border: #ef4444;
  --pill-shadow-accent: 0 0 20px rgba(239, 68, 68, 0.4);
}

@keyframes pill-border-breathe {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.7; }
}
```

### 4.4 Custom Properties (Set via Inline Style)

```typescript
// IslandView.tsx — computed from state
const styleVars = {
  '--ac': state.accent,
  '--acsoft': hexToSoft(state.accent),        // 0.45 alpha
  '--acsoft-dim': hexToDim(state.accent),     // 0.15 alpha
  '--pill-max-w': state.status === 'speaking' ? '400px' : '340px',
} as CSSProperties
```

---

## 5. State Visuals

### 5.1 Idle — Calm, Minimal

```css
.pill[data-state="idle"] {
  --pill-border: rgba(95, 191, 199, 0.10);
  --pill-shadow-accent: none;
}

.pill[data-state="idle"] .mic-btn {
  background: rgba(45, 52, 52, 0.5);
  color: var(--muted-text, #6b7c7c);
}

.pill[data-state="idle"] .dot {
  background: var(--ac, #5fbfc7);
  opacity: 0.4;
  box-shadow: none;
  transform: scale(0.8);
}

.pill[data-state="idle"] .wave span {
  height: 3px;
  opacity: 0.3;
}

.pill[data-state="idle"] .caption {
  color: var(--muted-text, #6b7c7c);
}
```

Visual: Slim pill, muted colours, no glow, dot barely visible. The pill should feel like it's resting.

### 5.2 Listening — Mic Pulse, Waveform, Colour Shift

```css
.pill[data-state="listening"] {
  --pill-border: var(--ac, #5fbfc7);
}

.pill[data-state="listening"] .mic-btn {
  background: var(--ac, #5fbfc7);
  color: var(--ink, #040b0f);
  box-shadow: 0 0 12px var(--acsoft);
  animation: mic-pulse 1.8s ease-in-out infinite;
}

.pill[data-state="listening"] .dot {
  background: var(--ac, #5fbfc7);
  opacity: 1;
  box-shadow: 0 0 12px var(--ac);
  animation: dot-breathe 1.4s ease-in-out infinite;
}

.pill[data-state="listening"] .wave span {
  background: var(--ac, #5fbfc7);
  animation: wave-bar-listen 0.8s ease-in-out infinite;
}

@keyframes mic-pulse {
  0%, 100% {
    box-shadow: 0 0 8px var(--acsoft);
    transform: scale(1);
  }
  50% {
    box-shadow: 0 0 20px var(--acsoft), 0 0 40px var(--acsoft-dim);
    transform: scale(1.08);
  }
}

@keyframes dot-breathe {
  0%, 100% { transform: scale(1); opacity: 1; }
  50% { transform: scale(1.2); opacity: 0.7; }
}
```

### 5.3 Thinking — Processing Dots, Shimmer

```css
.pill[data-state="thinking"] .caption {
  overflow: hidden;
  position: relative;
}

/* Shimmer overlay on the caption text */
.pill[data-state="thinking"] .caption::after {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(
    90deg,
    transparent 0%,
    rgba(255, 255, 255, 0.08) 50%,
    transparent 100%
  );
  animation: shimmer 1.6s ease-in-out infinite;
}

@keyframes shimmer {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(100%); }
}

/* Processing dots (three bouncing dots) */
.processing-dots {
  display: flex;
  gap: 4px;
  align-items: center;
}

.processing-dots span {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--ac, #5fbfc7);
  animation: processing-bounce 1.2s ease-in-out infinite;
}

.processing-dots span:nth-child(2) { animation-delay: 0.15s; }
.processing-dots span:nth-child(3) { animation-delay: 0.3s; }

@keyframes processing-bounce {
  0%, 60%, 100% { transform: translateY(0); opacity: 0.4; }
  30% { transform: translateY(-4px); opacity: 1; }
}

/* Dot indicator: slow rotation */
.pill[data-state="thinking"] .dot {
  animation: dot-think 2s linear infinite;
}

@keyframes dot-think {
  0% { transform: rotate(0deg) scale(1); }
  25% { transform: rotate(90deg) scale(1.1); }
  50% { transform: rotate(180deg) scale(1); }
  75% { transform: rotate(270deg) scale(1.1); }
  100% { transform: rotate(360deg) scale(1); }
}
```

### 5.4 Speaking — Response Text Reveal, Waveform

```css
.pill[data-state="speaking"] {
  --pill-max-w: 420px;
}

.pill[data-state="speaking"] .wave span {
  background: var(--ac, #5fbfc7);
  animation: wave-bar-speak 0.6s ease-in-out infinite;
}

/* Waveform bars are wider and more energetic during speaking */
.pill[data-state="speaking"] .wave span {
  width: 3.5px;
}

@keyframes wave-bar-speak {
  0%, 100% { height: 4px; }
  25% { height: 14px; }
  50% { height: 8px; }
  75% { height: 18px; }
}

/* Response text — typewriter reveal */
.response-text {
  font-size: 13px;
  color: #d0dcdc;
  line-height: 1.45;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-height: 18px;
  transition: max-height 0.3s cubic-bezier(0.22, 1, 0.36, 1);
}

.response-text.expanded {
  white-space: normal;
  max-height: 120px;
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-color: rgba(95, 191, 199, 0.2) transparent;
}

/* Speaking dot: active glow */
.pill[data-state="speaking"] .dot {
  animation: dot-speak 1s ease-in-out infinite;
}

@keyframes dot-speak {
  0%, 100% { box-shadow: 0 0 8px var(--ac); transform: scale(1); }
  50% { box-shadow: 0 0 18px var(--ac), 0 0 36px var(--acsoft-dim); transform: scale(1.15); }
}
```

### 5.5 Acting — Tool Use Indicator

```css
.pill[data-state="acting"] .dot {
  animation: dot-act 0.7s linear infinite;
}

@keyframes dot-act {
  0% { transform: rotate(0deg); }
  100% { transform: rotate(360deg); }
}

/* Tool icon (wrench/gear) — replaces dot during acting */
.tool-indicator {
  width: 14px;
  height: 14px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--ac, #5fbfc7);
  font-size: 12px;
  animation: tool-spin 1.5s linear infinite;
}

@keyframes tool-spin {
  0% { transform: rotate(0deg); }
  100% { transform: rotate(360deg); }
}

/* Status text shows tool name */
.pill[data-state="acting"] .status {
  color: var(--ac, #5fbfc7);
  font-weight: 500;
}
```

### 5.6 Error — Shake, Red Flash, Error Message

```css
.pill[data-state="error"] {
  --pill-border: #ef4444;
  --pill-shadow-accent: 0 0 20px rgba(239, 68, 68, 0.4);
  animation: error-shake 0.5s cubic-bezier(0.36, 0.07, 0.19, 0.97);
}

@keyframes error-shake {
  0%, 100% { transform: translateX(0); }
  10%, 50%, 90% { transform: translateX(-4px); }
  30%, 70% { transform: translateX(4px); }
}

/* Red flash overlay */
.pill[data-state="error"]::before {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: 999px;
  background: rgba(239, 68, 68, 0.12);
  animation: error-flash 0.6s ease-out forwards;
  pointer-events: none;
}

@keyframes error-flash {
  0% { opacity: 1; }
  100% { opacity: 0; }
}

.pill[data-state="error"] .dot {
  background: #ef4444;
  box-shadow: 0 0 10px rgba(239, 68, 68, 0.6);
}

.pill[data-state="error"] .caption {
  color: #fca5a5;
}

.pill[data-state="error"] .status {
  color: #f87171;
}
```

---

## 6. Waveform Animation

### 6.1 Structure

```html
<div class="wave" aria-hidden="true">
  <span /><span /><span /><span /><span />
</div>
```

### 6.2 Base Styles

```css
.wave {
  display: flex;
  align-items: center;
  gap: 3px;
  height: 20px;
  flex-shrink: 0;
  padding: 0 2px;
}

.wave span {
  width: 3px;
  min-height: 3px;
  border-radius: 2px;
  background: var(--ac, #5fbfc7);
  opacity: 0.8;
  will-change: height;
  transition: height 0.08s ease-out;
}
```

### 6.3 Per-State Animations

**Idle — flat, dormant:**
```css
.pill[data-state="idle"] .wave span {
  height: 3px;
  opacity: 0.25;
  animation: none;
}
```

**Listening — gentle, rhythmic:**
```css
.pill[data-state="listening"] .wave.animate span {
  animation: wave-listen 1s ease-in-out infinite;
}
.pill[data-state="listening"] .wave.animate span:nth-child(1) { animation-delay: 0s; }
.pill[data-state="listening"] .wave.animate span:nth-child(2) { animation-delay: 0.12s; }
.pill[data-state="listening"] .wave.animate span:nth-child(3) { animation-delay: 0.24s; }
.pill[data-state="listening"] .wave.animate span:nth-child(4) { animation-delay: 0.08s; }
.pill[data-state="listening"] .wave.animate span:nth-child(5) { animation-delay: 0.18s; }

@keyframes wave-listen {
  0%, 100% { height: 4px; opacity: 0.5; }
  50% { height: 16px; opacity: 0.9; }
}
```

**Speaking — energetic, varied:**
```css
.pill[data-state="speaking"] .wave.animate span {
  animation: wave-speak 0.7s ease-in-out infinite;
}
.pill[data-state="speaking"] .wave.animate span:nth-child(1) { animation-delay: 0s; animation-duration: 0.65s; }
.pill[data-state="speaking"] .wave.animate span:nth-child(2) { animation-delay: 0.1s; animation-duration: 0.75s; }
.pill[data-state="speaking"] .wave.animate span:nth-child(3) { animation-delay: 0.05s; animation-duration: 0.6s; }
.pill[data-state="speaking"] .wave.animate span:nth-child(4) { animation-delay: 0.15s; animation-duration: 0.8s; }
.pill[data-state="speaking"] .wave.animate span:nth-child(5) { animation-delay: 0.08s; animation-duration: 0.7s; }

@keyframes wave-speak {
  0% { height: 3px; }
  20% { height: 12px; }
  40% { height: 6px; }
  60% { height: 18px; }
  80% { height: 8px; }
  100% { height: 3px; }
}
```

**Thinking — slow, hypnotic:**
```css
.pill[data-state="thinking"] .wave.animate span {
  animation: wave-think 1.8s ease-in-out infinite;
}

@keyframes wave-think {
  0%, 100% { height: 4px; opacity: 0.4; }
  50% { height: 10px; opacity: 0.7; }
}
```

### 6.4 Audio-Level Responsive (JS-Driven Heights)

For real audio reactivity, the renderer can set inline styles per bar:

```typescript
// On AudioProcessingEvent, compute RMS level
const rms = Math.sqrt(sumOfSquares / inputData.length)
const normalizedLevel = Math.min(1, rms * 4) // scale to 0..1

// Update bar heights via refs
barsRef.current.forEach((bar, i) => {
  const offset = Math.sin(Date.now() / 200 + i * 0.8) * 0.3
  const height = 3 + (normalizedLevel * 15) * (0.5 + offset)
  bar.style.height = `${height}px`
})
```

This overrides the CSS animation when real audio data is available, creating a true reactive waveform.

### 6.5 Colour Transitions Per State

```css
.pill[data-state="idle"] .wave span { background: var(--ac); opacity: 0.25; }
.pill[data-state="listening"] .wave span { background: var(--ac); opacity: 0.85; }
.pill[data-state="thinking"] .wave span { background: var(--ac); opacity: 0.5; }
.pill[data-state="speaking"] .wave span { background: var(--ac); opacity: 0.9; }
.pill[data-state="acting"] .wave span { background: var(--ac); opacity: 0.6; }
.pill[data-state="error"] .wave span { background: #ef4444; opacity: 0.7; }
```

---

## 7. Expanded Panel

### 7.1 Panel Markup

```tsx
{showResponse && expanded && (
  <div className="response-panel" role="region" aria-label="Full response">
    <div className="response-header">
      <span className="response-label">Response</span>
      <div className="response-actions">
        <button
          className="response-action-btn"
          onClick={copyResponse}
          title="Copy to clipboard"
          aria-label="Copy response"
        >
          {/* clipboard icon */}
        </button>
        <button
          className="response-action-btn"
          onClick={() => window.codexa.windowControl('restore')}
          title="Open in app"
          aria-label="Open in main app"
        >
          {/* external link icon */}
        </button>
        <button
          className="response-action-btn response-close"
          onClick={() => setExpanded(false)}
          title="Close"
          aria-label="Close response panel"
        >
          {/* × icon */}
        </button>
      </div>
    </div>
    <div className="response-full" tabIndex={0}>
      {responseText}
    </div>
  </div>
)}
```

### 7.2 Panel CSS

```css
.response-panel {
  position: relative;
  margin-top: 6px;
  width: 100%;
  max-width: var(--pill-max-w, 380px);
  max-height: 0;
  opacity: 0;
  overflow: hidden;

  background:
    linear-gradient(135deg, rgba(255, 255, 255, 0.02) 0%, transparent 100%),
    rgba(10, 16, 18, 0.88);
  backdrop-filter: blur(28px) saturate(150%);
  -webkit-backdrop-filter: blur(28px) saturate(150%);
  border: 1px solid var(--ac, #5fbfc7);
  border-radius: 16px;
  padding: 0 14px;

  box-shadow:
    0 8px 32px rgba(0, 0, 0, 0.5),
    0 0 1px rgba(95, 191, 199, 0.2),
    inset 0 1px 0 rgba(255, 255, 255, 0.04);

  -webkit-app-region: no-drag;
  transform: translateY(-8px);
  transition:
    max-height 0.35s cubic-bezier(0.22, 1, 0.36, 1),
    opacity 0.3s ease,
    transform 0.3s cubic-bezier(0.22, 1, 0.36, 1),
    padding 0.35s cubic-bezier(0.22, 1, 0.36, 1);
}

.response-panel.open {
  max-height: 260px;
  opacity: 1;
  transform: translateY(0);
  padding: 12px 14px;
}

.response-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}

.response-label {
  font-size: 10px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--ac, #5fbfc7);
  opacity: 0.7;
}

.response-actions {
  display: flex;
  gap: 4px;
}

.response-action-btn {
  -webkit-app-region: no-drag;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  border: none;
  background: rgba(45, 52, 52, 0.5);
  color: var(--muted-text, #6b7c7c);
  font-size: 12px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background 0.12s, color 0.12s, transform 0.1s;
  padding: 0;
}

.response-action-btn:hover {
  background: rgba(45, 52, 52, 0.8);
  color: #c8d4d4;
}

.response-action-btn:active {
  transform: scale(0.92);
}

.response-full {
  font-size: 13px;
  color: #c8d4d4;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 180px;
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-color: rgba(95, 191, 199, 0.15) transparent;
  outline: none;
}

.response-full:focus-visible {
  box-shadow: inset 0 0 0 2px rgba(95, 191, 199, 0.25);
  border-radius: 4px;
}

/* Custom scrollbar for webkit */
.response-full::-webkit-scrollbar { width: 4px; }
.response-full::-webkit-scrollbar-track { background: transparent; }
.response-full::-webkit-scrollbar-thumb {
  background: rgba(95, 191, 199, 0.2);
  border-radius: 2px;
}
```

### 7.3 Slide-Down Animation

The panel uses a coordinated transition on `max-height`, `opacity`, and `transform`:

1. **Open**: `max-height: 0 → 260px`, `opacity: 0 → 1`, `translateY(-8px) → translateY(0)`.
2. **Close**: Reverse. Duration 350ms with `cubic-bezier(0.22, 1, 0.36, 1)` (ease-out-expo).

The pill's `max-width` simultaneously expands to accommodate the panel width.

### 7.4 Scroll Behavior

```css
.response-full {
  scroll-behavior: smooth;
}

/* Auto-scroll to bottom when new text arrives (JS-driven) */
// useEffect(() => {
//   el.scrollTop = el.scrollHeight
// }, [responseText])
```

---

## 8. Text Input Fallback

### 8.1 Trigger

When mic is unavailable (permission denied, no device, STT server unreachable), `showTextInput` becomes `true`.

### 8.2 Inline Input Styling

```css
.island-text-input {
  -webkit-app-region: no-drag;
  background: rgba(10, 16, 18, 0.5);
  border: 1px solid rgba(95, 191, 199, 0.15);
  border-radius: 999px;
  color: #c8d4d4;
  font-family: inherit;
  font-size: 13px;
  padding: 5px 14px;
  outline: none;
  width: 100%;
  max-width: 220px;
  height: 30px;
  transition:
    border-color 0.2s ease,
    box-shadow 0.2s ease,
    max-width 0.3s cubic-bezier(0.22, 1, 0.36, 1);
}

.island-text-input::placeholder {
  color: var(--muted-text, #5a6b6b);
  font-style: italic;
}

.island-text-input:focus {
  border-color: var(--ac, #5fbfc7);
  box-shadow: 0 0 0 3px var(--acsoft-dim, rgba(95, 191, 199, 0.12));
  max-width: 280px;
}
```

### 8.3 Submit Animation

```css
/* On Enter press: brief flash + shrink */
.island-text-input.submitting {
  animation: input-submit 0.3s ease-out;
}

@keyframes input-submit {
  0% { transform: scale(1); border-color: var(--ac); }
  40% { transform: scale(0.97); border-color: var(--ac); box-shadow: 0 0 12px var(--acsoft); }
  100% { transform: scale(1); border-color: rgba(95, 191, 199, 0.15); box-shadow: none; }
}
```

### 8.4 Text Input Toggle Button

When mic is available but user prefers text, show a keyboard icon:

```css
.text-toggle-btn {
  -webkit-app-region: no-drag;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  border: none;
  background: rgba(45, 52, 52, 0.5);
  color: var(--muted-text, #6b7c7c);
  font-size: 10px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  transition: background 0.12s, color 0.12s;
}

.text-toggle-btn:hover {
  background: rgba(45, 52, 52, 0.8);
  color: #c8d4d4;
}

.text-toggle-btn.active {
  background: var(--ac, #5fbfc7);
  color: var(--ink, #040b0f);
}
```

---

## 9. Mini vs Full Mode

### 9.1 Mini Mode (Idle / Docked)

Compact, minimal presence. Used when idle for >5 seconds or manually collapsed.

```css
.pill.mini {
  padding: 6px 12px;
  gap: 8px;
  min-width: 160px;
  max-width: 200px;
}

.pill.mini .wave { display: none; }
.pill.mini .status { display: none; }
.pill.mini .caption {
  font-size: 12px;
  max-width: 120px;
}
.pill.mini .dot {
  width: 7px;
  height: 7px;
}
.pill.mini .mic-btn {
  width: 18px;
  height: 18px;
  font-size: 8px;
}
.pill.mini .actions { display: none; }
```

### 9.2 Full Mode (Active States)

Standard layout with all elements visible. Used during listening, thinking, speaking, acting.

```css
.pill.full {
  padding: 8px 16px;
  gap: 10px;
  min-width: 200px;
  max-width: var(--pill-max-w, 380px);
}

.pill.full .wave { display: flex; }
.pill.full .status { display: block; }
.pill.full .actions { display: flex; }
```

### 9.3 Mode Transition

```css
.pill {
  transition:
    padding 0.3s cubic-bezier(0.22, 1, 0.36, 1),
    max-width 0.35s cubic-bezier(0.22, 1, 0.36, 1),
    gap 0.3s ease;
}

/* Mini → Full: expand outward */
/* Full → Mini: collapse inward */
```

The mode is set via `data-mode="mini" | "full"` attribute on the pill element.

### 9.4 Auto-Mode Logic (TSX)

```typescript
const [mode, setMode] = useState<'mini' | 'full'>('full')

useEffect(() => {
  if (state.status === 'idle' && !voiceActive && !expanded) {
    const timer = setTimeout(() => setMode('mini'), 5000)
    return () => clearTimeout(timer)
  } else {
    setMode('full')
  }
}, [state.status, voiceActive, expanded])
```

---

## 10. Performance

### 10.1 GPU-Accelerated Properties

Only promote properties that the GPU compositor can handle:

```css
.pill {
  will-change: transform, box-shadow;
  /* transform and opacity are GPU-composited */
}

.wave span {
  will-change: height;
  /* height changes trigger layout — keep bars short to minimize reflow */
}

.response-panel {
  will-change: max-height, opacity, transform;
  /* max-height triggers layout — use transform: translateY for position */
}
```

### 10.2 Containment

```css
.pill {
  contain: layout style paint;
  /* Isolate layout/paint to this element — browser skips ancestor layout */
}

.response-panel {
  contain: layout style;
}

.wave {
  contain: layout style;
}
```

### 10.3 Animation Performance Rules

| Animation | Property Used | GPU? | Notes |
|---|---|---|---|
| mic-pulse | `box-shadow`, `transform` | Yes | Both composited |
| wave bars | `height` | No | Layout-triggering — keep bars short (max 18px), use `contain: layout` |
| shimmer | `transform: translateX` | Yes | Pure composited |
| error-shake | `transform: translateX` | Yes | Pure composited |
| dot-breathe | `transform: scale`, `opacity` | Yes | Pure composited |
| panel slide | `max-height`, `opacity`, `transform` | Partial | `max-height` triggers layout; offset with `transform` |

### 10.4 Reduced Motion

```css
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
  }

  .wave.animate span {
    animation: none !important;
    height: 8px;
    opacity: 0.6;
  }

  .pill[data-state="error"] {
    animation: none !important;
  }
}
```

### 10.5 Throttling

```typescript
// islandWindow.ts — already set, keep it
webPreferences: {
  backgroundThrottling: false  // Critical for audio pipeline
}
```

---

## 11. Accessibility

### 11.1 ARIA Labels

```tsx
<div
  className="island-stage"
  role="status"
  aria-live="polite"
  aria-label={`Codexa assistant: ${state.status}`}
>
  <div
    className={`pill ${stateClass}`}
    role="region"
    aria-label="Codexa island control"
  >
    <button
      className="mic-btn"
      aria-label={voiceActive ? 'Stop listening' : 'Start voice input'}
      aria-pressed={voiceActive}
    >
      {voiceActive ? '●' : '○'}
    </button>

    <span className="dot" aria-hidden="true" />

    <div className="pill-content">
      {/* Content based on state */}
    </div>

    <div className="wave" aria-hidden="true">
      {/* decorative waveform */}
    </div>

    <div className="actions">
      <button
        onClick={() => window.codexa.windowControl('restore')}
        aria-label="Open main application"
      >
        Open
      </button>
    </div>
  </div>

  {showResponse && expanded && (
    <div
      className="response-panel"
      role="region"
      aria-label="Full AI response"
    >
      {/* panel content */}
    </div>
  )}
</div>
```

### 11.2 Keyboard Navigation

```css
/* Focus-visible ring for all interactive elements */
.mic-btn:focus-visible,
.actions button:focus-visible,
.response-action-btn:focus-visible,
.text-toggle-btn:focus-visible,
.island-text-input:focus-visible {
  outline: 2px solid var(--ac, #5fbfc7);
  outline-offset: 2px;
}

/* Tab order: mic → text input toggle → open button → (panel) close → copy → open-in-app */
```

### 11.3 Screen Reader Announcements

```tsx
// Hidden live region for state changes
<div className="sr-only" aria-live="assertive" aria-atomic="true">
  {state.status === 'listening' && 'Listening for voice input'}
  {state.status === 'thinking' && 'Processing your request'}
  {state.status === 'speaking' && 'AI is responding'}
  {state.status === 'acting' && `Using tool: ${state.caption}`}
  {state.status === 'error' && `Error: ${state.caption}`}
</div>
```

```css
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
```

### 11.4 High Contrast

```css
@media (forced-colors: active) {
  .pill {
    border: 2px solid CanvasText;
  }

  .mic-btn:focus-visible,
  .actions button:focus-visible {
    outline: 2px solid Highlight;
  }
}
```

---

## Appendix A: CSS Custom Properties Reference

| Property | Default | Description |
|---|---|---|
| `--ac` | `#5fbfc7` | Primary accent colour (set per-workspace) |
| `--acsoft` | `rgba(95,191,199,0.45)` | Accent at 45% alpha |
| `--acsoft-dim` | `rgba(95,191,199,0.15)` | Accent at 15% alpha |
| `--ink` | `#040b0f` | Dark text on light backgrounds |
| `--muted-text` | `#6b7c7c` | Secondary text |
| `--pill-max-w` | `380px` | Pill max-width (state-dependent) |
| `--pill-border` | `rgba(95,191,199,0.10)` | Border colour (state-dependent) |
| `--pill-shadow-ambient` | `0 4px 16px rgba(0,0,0,0.3)` | Base ambient shadow |
| `--pill-shadow-accent` | `none` | Accent glow shadow (state-dependent) |

## Appendix B: State → Visual Matrix

| State | Border | Glow | Wave | Dot | Text | Motion |
|---|---|---|---|---|---|---|
| **idle** | Dim | None | Flat, 3px | Dim, small | Muted caption | None |
| **listening** | Accent | Soft pulse | Gentle rhythm, 4–16px | Breathe | Interim text italic | mic-pulse |
| **thinking** | Accent | Soft | Slow wave, 4–10px | Rotate | Caption + shimmer | processing-dots |
| **speaking** | Accent | Strong | Energetic, 3–18px | Glow pulse | Response typewriter | wave-speak |
| **acting** | Accent | Medium | Moderate, 3–12px | Spin | Tool name | tool-spin |
| **error** | Red | Red glow | Red, moderate | Red | Error text red | shake + flash |

## Appendix C: Transition Timing Reference

| Element | Property | Duration | Easing |
|---|---|---|---|
| Pill max-width | `max-width` | 350ms | `cubic-bezier(0.22, 1, 0.36, 1)` |
| Pill border | `border-color` | 300ms | `ease` |
| Pill shadow | `box-shadow` | 300ms | `ease` |
| Pill transform | `transform` | 150ms | `ease` |
| Panel max-height | `max-height` | 350ms | `cubic-bezier(0.22, 1, 0.36, 1)` |
| Panel opacity | `opacity` | 300ms | `ease` |
| Panel slide | `transform` | 300ms | `cubic-bezier(0.22, 1, 0.36, 1)` |
| Wave bar height | `height` | 80ms | `ease-out` |
| Button bg | `background` | 120ms | `ease` |
| Button scale | `transform` | 100ms | `ease` |
| Input focus | `border-color`, `box-shadow` | 200ms | `ease` |
| Mini ↔ Full | `padding`, `max-width` | 300ms | `cubic-bezier(0.22, 1, 0.36, 1)` |
| Snap animation | `x`, `y` | 250ms | `cubic-bezier(0.34, 1.56, 0.64, 1)` |
