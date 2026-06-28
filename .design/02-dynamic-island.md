# Dynamic Island Design System v2

**Codexa AI Assistant — Always-On-Top Floating Pill**
**Version:** 2.0
**Date:** 2026-06-26

---

## 1. Current State Analysis

### 1.1 What Works

| Element | Status | Notes |
|---------|--------|-------|
| Window positioning | ✅ Solid | Top-center snap, always-on-top, `screen-saver` level |
| Transparency pipeline | ✅ Solid | `transparent: true` + `backgroundColor: #00000000` |
| Audio infrastructure | ✅ Solid | STT/TTS WebSocket pipeline, barge-in, PCM streaming |
| State machine (types) | ✅ Solid | `idle → listening → thinking → speaking → acting → error` is clean |
| Drag behavior | ✅ Solid | `-webkit-app-region: drag` on pill |
| Background throttling disabled | ✅ Solid | Prevents Chromium from killing audio capture |
| Voice profile persistence | ✅ Solid | Settings bridge with `onSettingsChanged` listener |

### 1.2 What's Broken or Fragile

| Issue | Location | Severity | Fix Complexity |
|-------|----------|----------|----------------|
| Mic button uses `●`/`○` text, not SVG icons | `IslandView.tsx:614` | Low | Trivial |
| `voiceActive` state doesn't track `shouldListenRef` after `startCapture` fails | `IslandView.tsx:279` | Medium | The ref is reset but `voiceActive` isn't always synced |
| TTS `playPCMRef` is reassigned every render via `playPCMRef.current = playPCM` | `IslandView.tsx:418` | Medium | Works but fragile; a stale closure could cause silent audio |
| Waveform is CSS-only, not driven by audio data | `island.css:217` | Low | Works visually but doesn't reflect actual amplitude |
| Expanded panel has no scroll-to-bottom behavior | `island.css:173` | Medium | Long responses require manual scrolling |
| No keyboard shortcuts for mic toggle | — | Medium | Requires `keydown` listener on document |
| `response-panel` border color doesn't transition on accent change | `island.css:160` | Low | Visual glitch on workspace switch |

### 1.3 What's Dated

| Problem | Detail |
|---------|--------|
| **Static pill dimensions** | `max-width: 380px` is hardcoded; pill doesn't morph between states |
| **5-bar waveform is primitive** | No real audio visualization; just CSS `@keyframes` with staggered delays |
| **No state-dependent color system** | Accent color is uniform across all states (blue for everything) |
| **Flat expansion model** | Click to expand = just `max-height: 100px` on a div; no morphing, no spring physics |
| **No tool-use indicators** | `acting` state shows the same dot + caption as `thinking` |
| **No error visual language** | Error state has zero visual differentiation |
| **No micro-interactions** | No hover states on the pill body, no press feedback, no momentum |
| **Typography is monolithic** | Single font size for all states; no hierarchy |
| **No progress indicators** | Thinking/acting states show static text with no progress feedback |

---

## 2. New Design Vision

### 2.1 Philosophy

The Dynamic Island should feel like a **living, breathing organism** — not a static UI element. It should communicate state through **shape, color, motion, and sound** simultaneously. Every transition should feel **intentional, fluid, and physical**.

**Core Principles:**
- **Morph, don't snap.** Every state change is a continuous transformation.
- **Color is state.** Each state has a distinct, recognizable color identity.
- **Motion carries meaning.** Animation speed, direction, and easing encode information.
- **Minimal chrome, maximum signal.** No unnecessary borders, labels, or decorations.
- **Accessible by default.** Every visual state has a non-visual equivalent.

### 2.2 Design Tokens

```css
:root {
  /* ── Geometry ──────────────────────────────────────────────────────── */
  --island-min-width: 180px;        /* Collapsed pill */
  --island-max-width: 200px;       /* Collapsed pill max */
  --island-expanded-width: 380px;  /* Expanded panel */
  --island-min-height: 44px;       /* Pill height */
  --island-expanded-height: 320px; /* Expanded panel height */
  --island-radius-pill: 22px;      /* Pill corner radius (half of height) */
  --island-radius-panel: 18px;     /* Expanded panel corner radius */
  --island-gap: 8px;              /* Space between pill and expanded panel */

  /* ── State Colors ──────────────────────────────────────────────────── */
  --color-idle: #64748b;           /* Slate — dormant */
  --color-idle-soft: rgba(100, 116, 139, 0.25);
  --color-listening: #22d3ee;     /* Cyan — active ear */
  --color-listening-soft: rgba(34, 211, 238, 0.30);
  --color-thinking: #a78bfa;      /* Violet — processing */
  --color-thinking-soft: rgba(167, 139, 250, 0.30);
  --color-speaking: #34d399;      /* Emerald — output */
  --color-speaking-soft: rgba(52, 211, 153, 0.30);
  --color-acting: #f59e0b;        /* Amber — tool execution */
  --color-acting-soft: rgba(245, 158, 11, 0.30);
  --color-error: #f43f5e;         /* Rose — failure */
  --color-error-soft: rgba(244, 63, 94, 0.30);

  /* ── Typography ────────────────────────────────────────────────────── */
  --font-primary: 'Inter', system-ui, -apple-system, sans-serif;
  --font-mono: 'JetBrains Mono', 'SF Mono', 'Fira Code', monospace;
  --text-xs: 11px;
  --text-sm: 12.5px;
  --text-base: 14px;
  --text-lg: 16px;
  --text-caption: 10px;
  --font-weight-normal: 400;
  --font-weight-medium: 500;
  --font-weight-semibold: 600;

  /* ── Surfaces ──────────────────────────────────────────────────────── */
  --surface-base: rgba(12, 17, 20, 0.85);
  --surface-elevated: rgba(18, 24, 28, 0.92);
  --surface-overlay: rgba(24, 32, 36, 0.96);
  --border-subtle: rgba(255, 255, 255, 0.06);
  --border-active: var(--state-color, var(--color-idle));

  /* ── Motion ────────────────────────────────────────────────────────── */
  --ease-spring: cubic-bezier(0.34, 1.56, 0.64, 1);
  --ease-smooth: cubic-bezier(0.25, 0.1, 0.25, 1);
  --ease-out: cubic-bezier(0, 0, 0.2, 1);
  --ease-in: cubic-bezier(0.4, 0, 1, 1);
  --duration-fast: 150ms;
  --duration-normal: 250ms;
  --duration-morph: 400ms;
  --duration-expand: 500ms;

  /* ── Shadows ───────────────────────────────────────────────────────── */
  --shadow-pill: 0 4px 24px rgba(0, 0, 0, 0.4), 0 0 0 1px var(--border-subtle);
  --shadow-pill-active: 0 4px 32px rgba(0, 0, 0, 0.5), 0 0 20px var(--state-soft);
  --shadow-pill-glow: 0 0 40px var(--state-soft), 0 0 80px var(--state-glow);
  --shadow-panel: 0 16px 64px rgba(0, 0, 0, 0.6), 0 0 0 1px var(--state-color);
}
```

---

## 3. State Machine Visual Design

### 3.1 State Visual Matrix

| State | Color | Icon | Width | Animation | Sound |
|-------|-------|------|-------|-----------|-------|
| **idle** | Slate `#64748b` | None (or subtle pulse) | 180px | Slow breathing | None |
| **listening** | Cyan `#22d3ee` | Waveform (real audio data) | 220px | Active waveform + mic ring | None |
| **thinking** | Violet `#a78bfa` | Orbital dots | 200px | Spinning orbital particles | Soft chime |
| **speaking** | Emerald `#34d399` | Waveform (TTS amplitude) | 240px (grows with text) | Smooth wave + text scroll | None |
| **acting** | Amber `#f59e0b` | Tool icon (pulsing) | 200px | Progress ring | Subtle tick |
| **error** | Rose `#f43f5e` | Warning triangle | 200px | Shake + fade | Error tone |

### 3.2 Idle State

```
┌─────────────────────────────────────────────┐
│                                             │
│         ○  Ready                            │
│                                             │
└─────────────────────────────────────────────┘
```

**Visual:**
- Pill width: 180px
- Background: `var(--surface-base)`
- No accent glow, no border color (just `--border-subtle`)
- Small status dot (6px) on the left, color: `--color-idle`
- Caption text: "Ready" or workspace name
- **Breathing animation:** Very subtle opacity oscillation on the entire pill

```css
.island-idle {
  --state-color: var(--color-idle);
  --state-soft: var(--color-idle-soft);
  width: var(--island-min-width);
  animation: idle-breathe 4s ease-in-out infinite;
}

@keyframes idle-breathe {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.85; }
}
```

### 3.3 Listening State

```
┌─────────────────────────────────────────────────────────┐
│  ◉  ┃│┃│┃│┃│┃│┃  "what time is it"  │┃│┃│┃│┃│┃│┃│┃  │
└─────────────────────────────────────────────────────────┘
```

**Visual:**
- Pill width morphs from 180px → 220px over 400ms (spring easing)
- Mic button: filled circle with animated ring (3 concentric rings radiating outward)
- Waveform: Real-time visualization driven by `AnalyserNode.getByteFrequencyData()`
- Interim text: Appears right-aligned in the waveform area, italic, `--color-listening`
- Border: 1.5px solid `--color-listening`
- Box shadow: `0 0 24px var(--color-listening-soft)`

**Mic Ring Animation (SVG-based):**

```svg
<svg width="28" height="28" viewBox="0 0 28 28">
  <circle cx="14" cy="14" r="6" fill="var(--color-listening)" opacity="0.9"/>
  <circle class="mic-ring-1" cx="14" cy="14" r="10" fill="none"
          stroke="var(--color-listening)" stroke-width="1.5" opacity="0"/>
  <circle class="mic-ring-2" cx="14" cy="14" r="14" fill="none"
          stroke="var(--color-listening)" stroke-width="1" opacity="0"/>
  <circle class="mic-ring-3" cx="14" cy="14" r="18" fill="none"
          stroke="var(--color-listening)" stroke-width="0.5" opacity="0"/>
</svg>

<style>
.mic-ring-1 { animation: mic-ring-expand 2s ease-out infinite; }
.mic-ring-2 { animation: mic-ring-expand 2s ease-out 0.4s infinite; }
.mic-ring-3 { animation: mic-ring-expand 2s ease-out 0.8s infinite; }

@keyframes mic-ring-expand {
  0%   { r: 8; opacity: 0.6; stroke-width: 1.5; }
  100% { r: 18; opacity: 0; stroke-width: 0.3; }
}
</style>
```

### 3.4 Thinking State

```
┌───────────────────────────────────────────┐
│  ✦  ⟳  Processing your request…          │
└───────────────────────────────────────────┘
```

**Visual:**
- Pill width: 200px
- Three orbital dots rotating around a center point (like Apple's spinner but custom)
- Caption: "Processing…" or the agent's current action
- Status line below: shows the status in `--text-caption`
- No waveform — replaced by the orbital animation
- Border: 1px solid `--color-thinking`
- Subtle violet glow: `box-shadow: 0 0 20px var(--color-thinking-soft)`

**Orbital Dots Animation:**

```svg
<svg width="24" height="24" viewBox="0 0 24 24">
  <g transform="translate(12, 12)">
    <circle class="orbital-dot" cx="0" cy="-8" r="2.5"
            fill="var(--color-thinking)"/>
    <circle class="orbital-dot" cx="0" cy="-8" r="2"
            fill="var(--color-thinking)" opacity="0.6"/>
    <circle class="orbital-dot" cx="0" cy="-8" r="1.5"
            fill="var(--color-thinking)" opacity="0.3"/>
  </g>
</svg>

<style>
.orbital-dot:nth-child(1) { animation: orbital-spin 1.2s linear infinite; }
.orbital-dot:nth-child(2) { animation: orbital-spin 1.2s linear 0.4s infinite; opacity: 0.6; }
.orbital-dot:nth-child(3) { animation: orbital-spin 1.2s linear 0.8s infinite; opacity: 0.3; }

@keyframes orbital-spin {
  0%   { transform: rotate(0deg) translateX(8px); }
  100% { transform: rotate(360deg) translateX(8px); }
}
</style>
```

**Alternative: Morphing Dot**

Instead of orbiting dots, use a single dot that morphs between shapes:

```css
.thinking-orb {
  width: 14px;
  height: 14px;
  background: var(--color-thinking);
  border-radius: 50%;
  animation: orb-morph 1.8s ease-in-out infinite;
}

@keyframes orb-morph {
  0%, 100% { border-radius: 50%; transform: scale(1) rotate(0deg); }
  25%      { border-radius: 30% 70% 70% 30% / 30% 30% 70% 70%; transform: scale(1.1) rotate(90deg); }
  50%      { border-radius: 50%; transform: scale(0.9) rotate(180deg); }
  75%      { border-radius: 70% 30% 30% 70% / 70% 70% 30% 30%; transform: scale(1.05) rotate(270deg); }
}
```

### 3.5 Speaking State

```
┌──────────────────────────────────────────────────────────────────┐
│  ▶  ┃│┃│┃│┃│┃│┃│┃│┃  The current time is 3:42 PM.              │
└──────────────────────────────────────────────────────────────────┘
```

**Visual:**
- Pill width: Dynamic — grows with text length (240px → 340px max)
- Waveform: TTS amplitude visualization (driven by `AnalyserNode` on TTS AudioContext)
- Play icon (▶) on left, colored `--color-speaking`
- Response text: Scrollable inline, `--text-sm`, natural line wrapping
- Border: 1px solid `--color-speaking`
- Glow: `box-shadow: 0 0 24px var(--color-speaking-soft)`
- **Text reveal animation:** New text fades in from bottom as TTS speaks it

```css
.island-speaking {
  --state-color: var(--color-speaking);
  --state-soft: var(--color-speaking-soft);
  animation: speaking-glow 2s ease-in-out infinite;
}

@keyframes speaking-glow {
  0%, 100% { box-shadow: 0 4px 24px rgba(0, 0, 0, 0.4), 0 0 16px var(--color-speaking-soft); }
  50%      { box-shadow: 0 4px 32px rgba(0, 0, 0, 0.5), 0 0 32px var(--color-speaking-soft); }
}
```

### 3.6 Acting State

```
┌───────────────────────────────────────────┐
│  ⚙  ●●●●○○○○  Running: file_edit…        │
└───────────────────────────────────────────┘
```

**Visual:**
- Pill width: 200px
- Tool icon (gear ⚙) with slow rotation animation
- Progress bar: Horizontal dots or thin bar showing tool execution progress
- Caption: Tool name (e.g., "file_edit", "bash", "web_search")
- Border: 1px solid `--color-acting`
- Glow: `box-shadow: 0 0 16px var(--color-acting-soft)`

**Progress Bar Animation:**

```css
.act-progress {
  display: flex;
  gap: 3px;
  align-items: center;
}

.act-progress-dot {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--color-acting);
  animation: progress-fill 1.5s ease-in-out infinite;
}

.act-progress-dot:nth-child(1) { animation-delay: 0s; }
.act-progress-dot:nth-child(2) { animation-delay: 0.15s; }
.act-progress-dot:nth-child(3) { animation-delay: 0.3s; }
.act-progress-dot:nth-child(4) { animation-delay: 0.45s; }
.act-progress-dot:nth-child(5) { animation-delay: 0.6s; }

@keyframes progress-fill {
  0%, 100% { opacity: 0.3; transform: scale(0.8); }
  50%      { opacity: 1; transform: scale(1.2); }
}
```

### 3.7 Error State

```
┌───────────────────────────────────────────┐
│  ⚠  Microphone access denied              │
└───────────────────────────────────────────┘
```

**Visual:**
- Pill width: 200px
- Warning triangle icon (⚠) with shake animation
- Caption: Error message (truncated)
- Border: 1px solid `--color-error`
- Glow: `box-shadow: 0 0 20px var(--color-error-soft)`
- **Shake animation on entry**, then settles to static

```css
.island-error {
  --state-color: var(--color-error);
  --state-soft: var(--color-error-soft);
  animation: error-shake 0.5s var(--ease-smooth);
}

@keyframes error-shake {
  0%, 100% { transform: translateX(0); }
  10%, 50%, 90% { transform: translateX(-3px); }
  30%, 70% { transform: translateX(3px); }
}
```

---

## 4. Morphing Animations

### 4.1 Width Morphing

The pill width should animate smoothly between states using CSS transitions with spring easing:

```css
.pill {
  transition:
    width var(--duration-morph) var(--ease-spring),
    box-shadow var(--duration-normal) var(--ease-smooth),
    border-color var(--duration-normal) var(--ease-smooth),
    background var(--duration-normal) var(--ease-smooth);
}

/* State-driven width */
.island-idle    { width: 180px; }
.island-listening { width: 220px; }
.island-thinking  { width: 200px; }
.island-speaking  { width: auto; max-width: 340px; }
.island-acting    { width: 200px; }
.island-error     { width: 200px; }
```

### 4.2 Height Morphing (Expanded)

When the pill expands to show the full response panel, it should morph vertically:

```css
.pill {
  height: var(--island-min-height); /* 44px */
  transition: height var(--duration-expand) var(--ease-spring);
}

.pill.expanded {
  height: var(--island-expanded-height); /* 320px */
  border-radius: var(--island-radius-panel);
  flex-direction: column;
  align-items: stretch;
}
```

### 4.3 Border Radius Transition

The pill's border radius should morph from fully-round (pill) to slightly less round (panel):

```css
.pill {
  border-radius: var(--island-radius-pill); /* 22px */
  transition: border-radius var(--duration-expand) var(--ease-smooth);
}

.pill.expanded {
  border-radius: var(--island-radius-panel); /* 18px */
}
```

### 4.4 State Transition Sequence

When transitioning between states, the animation should follow this sequence:

1. **Color shift** (150ms) — Border and glow change to new state color
2. **Icon morph** (250ms) — Previous icon fades/scales out, new icon fades/scales in
3. **Width morph** (400ms, spring) — Pill expands/contracts to new width
4. **Content transition** (300ms) — Text content crossfades

```css
/* Staggered transition */
.state-icon {
  transition:
    opacity var(--duration-fast) var(--ease-smooth),
    transform var(--duration-normal) var(--ease-spring);
}

.state-icon.exiting {
  opacity: 0;
  transform: scale(0.5);
}

.state-icon.entering {
  animation: icon-enter var(--duration-normal) var(--ease-spring) forwards;
}

@keyframes icon-enter {
  0%   { opacity: 0; transform: scale(0.5) rotate(-15deg); }
  100% { opacity: 1; transform: scale(1) rotate(0deg); }
}
```

---

## 5. Expanded Panel Design

### 5.1 Layout

When the user clicks the pill during `speaking` state, or presses `Space`/`Enter`, the pill morphs into a full response panel:

```
┌─────────────────────────────────────────────────────┐
│  ▶  The current time is 3:42 PM.                    │
│     Based on your system clock, it appears to be    │
│     afternoon. Would you like me to set a timer     │
│     or check your calendar?                         │
│                                                     │
│  ┌───────────────────────────────────────────────┐  │
│  │ Full response text continues here...          │  │
│  │ Wrapped naturally with word-break.            │  │
│  │                                               │  │
│  │ If the response is longer than the panel,     │  │
│  │ it scrolls with momentum.                     │  │
│  └───────────────────────────────────────────────┘  │
│                                                     │
│  [Copy]  [Open in Chat]  [× Close]                 │
└─────────────────────────────────────────────────────┘
```

### 5.2 Expanded Panel CSS

```css
.response-panel {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 14px 16px;
  background: var(--surface-elevated);
  backdrop-filter: blur(32px) saturate(150%);
  -webkit-backdrop-filter: blur(32px) saturate(150%);
  border: 1px solid var(--state-color);
  border-radius: var(--island-radius-panel);
  box-shadow: var(--shadow-panel);
  max-height: var(--island-expanded-height);
  overflow: hidden;
  animation: panel-expand var(--duration-expand) var(--ease-spring);
}

.response-panel-body {
  flex: 1;
  overflow-y: auto;
  overflow-x: hidden;
  font-size: var(--text-base);
  color: #d1d9dd;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;

  /* Momentum scrolling on macOS/Linux */
  -webkit-overflow-scrolling: touch;
  scrollbar-width: thin;
  scrollbar-color: rgba(255, 255, 255, 0.1) transparent;
}

.response-panel-body::-webkit-scrollbar {
  width: 4px;
}
.response-panel-body::-webkit-scrollbar-track {
  background: transparent;
}
.response-panel-body::-webkit-scrollbar-thumb {
  background: rgba(255, 255, 255, 0.15);
  border-radius: 2px;
}
.response-panel-body::-webkit-scrollbar-thumb:hover {
  background: rgba(255, 255, 255, 0.25);
}

.response-panel-actions {
  display: flex;
  gap: 6px;
  padding-top: 8px;
  border-top: 1px solid var(--border-subtle);
}

.response-panel-actions button {
  font: inherit;
  font-size: var(--text-xs);
  color: #889696;
  background: rgba(45, 52, 52, 0.5);
  border: 1px solid var(--border-subtle);
  border-radius: 999px;
  padding: 4px 12px;
  cursor: pointer;
  transition: all var(--duration-fast) var(--ease-smooth);
}

.response-panel-actions button:hover {
  color: #c8d4d4;
  background: rgba(45, 52, 52, 0.8);
  border-color: var(--state-color);
}

@keyframes panel-expand {
  0%   { opacity: 0; transform: scaleY(0.8) translateY(-8px); transform-origin: top; }
  100% { opacity: 1; transform: scaleY(1) translateY(0); transform-origin: top; }
}
```

### 5.3 Auto-scroll Behavior

When new text arrives while the panel is expanded, auto-scroll to the bottom only if the user is already near the bottom (within 40px):

```typescript
const bodyRef = useRef<HTMLDivElement>(null)

useEffect(() => {
  const body = bodyRef.current
  if (!body) return
  const isNearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 40
  if (isNearBottom) {
    body.scrollTo({ top: body.scrollHeight, behavior: 'smooth' })
  }
}, [responseText])
```

### 5.4 Close Animation

When closing the expanded panel, reverse the expand animation:

```css
.response-panel.closing {
  animation: panel-collapse var(--duration-normal) var(--ease-in) forwards;
}

@keyframes panel-collapse {
  0%   { opacity: 1; transform: scaleY(1); transform-origin: top; }
  100% { opacity: 0; transform: scaleY(0.8); transform-origin: top; }
}
```

---

## 6. Voice Waveform

### 6.1 Architecture

The waveform should be driven by **real audio data**, not CSS keyframes. This requires:

1. **Listening state:** Connect mic `MediaStreamSource` → `AnalyserNode` → read `getByteFrequencyData()`
2. **Speaking state:** Connect TTS `AudioBufferSource` → `AnalyserNode` → read `getByteFrequencyData()`
3. **Render:** Use `<canvas>` or SVG `<rect>` elements updated via `requestAnimationFrame`

### 6.2 Canvas-Based Waveform

```typescript
interface WaveformConfig {
  barCount: number       // Number of frequency bins to display
  barWidth: number       // Width of each bar in px
  barGap: number         // Gap between bars in px
  minHeight: number      // Minimum bar height (idle state)
  maxHeight: number      // Maximum bar height
  smoothing: number      // Exponential smoothing factor (0-1)
  color: string          // Bar color
}

const LISTENING_CONFIG: WaveformConfig = {
  barCount: 12,
  barWidth: 3,
  barGap: 2,
  minHeight: 3,
  maxHeight: 18,
  smoothing: 0.7,
  color: 'var(--color-listening)',
}

const SPEAKING_CONFIG: WaveformConfig = {
  barCount: 16,
  barWidth: 2.5,
  barGap: 2,
  minHeight: 2,
  maxHeight: 16,
  smoothing: 0.6,
  color: 'var(--color-speaking)',
}
```

### 6.3 Canvas Rendering

```typescript
function drawWaveform(
  ctx: CanvasRenderingContext2D,
  analyser: AnalyserNode,
  config: WaveformConfig,
  smoothedBars: number[],
) {
  const bufferLength = analyser.frequencyBinCount
  const dataArray = new Uint8Array(bufferLength)
  analyser.getByteFrequencyData(dataArray)

  const canvas = ctx.canvas
  ctx.clearRect(0, 0, canvas.width, canvas.height)

  const totalWidth = config.barCount * (config.barWidth + config.barGap) - config.barGap
  const startX = (canvas.width - totalWidth) / 2

  for (let i = 0; i < config.barCount; i++) {
    // Map bar index to frequency bin (logarithmic scale for better perception)
    const freqIndex = Math.floor(Math.pow(i / config.barCount, 1.5) * bufferLength)
    const rawValue = (dataArray[freqIndex] ?? 0) / 255

    // Exponential smoothing for fluid motion
    smoothedBars[i] = smoothedBars[i] * config.smoothing + rawValue * (1 - config.smoothing)

    const barHeight = config.minHeight + smoothedBars[i] * (config.maxHeight - config.minHeight)
    const x = startX + i * (config.barWidth + config.barGap)
    const y = (canvas.height - barHeight) / 2

    // Draw rounded rect bar
    ctx.beginPath()
    ctx.roundRect(x, y, config.barWidth, barHeight, config.barWidth / 2)
    ctx.fillStyle = config.color
    ctx.globalAlpha = 0.7 + smoothedBars[i] * 0.3
    ctx.fill()
    ctx.globalAlpha = 1
  }
}
```

### 6.4 SVG-Based Waveform (Alternative)

For better CSS integration and animation control, use SVG `<rect>` elements:

```tsx
function WaveformSVG({ analyser, config }: { analyser: AnalyserNode; config: WaveformConfig }) {
  const [bars, setBars] = useState<number[]>(() => new Array(config.barCount).fill(0))

  useEffect(() => {
    const smoothed = [...bars]
    let raf: number

    function tick() {
      const dataArray = new Uint8Array(analyser.frequencyBinCount)
      analyser.getByteFrequencyData(dataArray)

      const newBars = smoothed.map((prev, i) => {
        const freqIndex = Math.floor(Math.pow(i / config.barCount, 1.5) * dataArray.length)
        const raw = (dataArray[freqIndex] ?? 0) / 255
        return prev * config.smoothing + raw * (1 - config.smoothing)
      })

      smoothed.splice(0, smoothed.length, ...newBars)
      setBars([...smoothed])
      raf = requestAnimationFrame(tick)
    }

    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [analyser, config])

  const totalWidth = config.barCount * (config.barWidth + config.barGap) - config.barGap

  return (
    <svg width={totalWidth} height={config.maxHeight} className="waveform-svg" aria-hidden="true">
      {bars.map((value, i) => {
        const height = config.minHeight + value * (config.maxHeight - config.minHeight)
        const x = i * (config.barWidth + config.barGap)
        const y = (config.maxHeight - height) / 2
        return (
          <rect
            key={i}
            x={x}
            y={y}
            width={config.barWidth}
            height={height}
            rx={config.barWidth / 2}
            fill={config.color}
            opacity={0.7 + value * 0.3}
          />
        )
      })}
    </svg>
  )
}
```

### 6.5 Idle Waveform (Ambient)

When idle, show a very subtle "breathing" waveform — no audio data, just ambient animation:

```css
.waveform-idle rect {
  animation: wave-idle 3s ease-in-out infinite;
}

.waveform-idle rect:nth-child(odd) {
  animation-delay: -0.5s;
}

@keyframes wave-idle {
  0%, 100% { height: 3px; y: 7.5px; opacity: 0.3; }
  50%      { height: 5px; y: 6.5px; opacity: 0.5; }
}
```

---

## 7. Typography & Colors

### 7.1 Typography Scale

| Element | Size | Weight | Line Height | Letter Spacing | Font |
|---------|------|--------|-------------|----------------|------|
| **Caption (idle)** | 13px | 500 | 1.3 | -0.01em | `--font-primary` |
| **Status label** | 10px | 400 | 1.2 | 0.02em | `--font-primary` |
| **Interim text** | 12px | 400 (italic) | 1.4 | -0.005em | `--font-primary` |
| **Response (collapsed)** | 12.5px | 400 | 1.5 | -0.005em | `--font-primary` |
| **Response (expanded)** | 14px | 400 | 1.6 | -0.005em | `--font-primary` |
| **Error message** | 12px | 500 | 1.4 | -0.005em | `--font-primary` |
| **Tool name** | 11px | 600 | 1.2 | 0.01em | `--font-mono` |
| **Action buttons** | 11px | 500 | 1 | 0.01em | `--font-primary` |

### 7.2 State-Dependent Text Colors

```css
.island-idle    .caption { color: #94a3b8; }     /* Slate-300 */
.island-listening .caption { color: #67e8f9; }   /* Cyan-300 */
.island-thinking  .caption { color: #c4b5fd; }   /* Violet-300 */
.island-speaking  .caption { color: #6ee7b7; }   /* Emerald-300 */
.island-acting    .caption { color: #fcd34d; }   /* Amber-300 */
.island-error     .caption { color: #fda4af; }   /* Rose-300 */

/* Status labels are always muted */
.caption + .status,
.status {
  color: #64748b;  /* Slate-500 */
}

/* Error status is brighter */
.island-error .status {
  color: #fb7185;  /* Rose-400 */
}
```

### 7.3 Accent Color Derivation

Each state derives its full color palette from a single base hue:

```typescript
function deriveStateColors(baseHex: string) {
  const hsl = hexToHSL(baseHex)
  return {
    primary: baseHex,
    light: hslToHSL(hsl.h, Math.min(hsl.s + 10, 100), Math.min(hsl.l + 15, 95)),
    soft: `hsla(${hsl.h}, ${hsl.s}%, ${hsl.l}%, 0.25)`,
    glow: `hsla(${hsl.h}, ${hsl.s}%, ${hsl.l}%, 0.12)`,
  }
}
```

---

## 8. Click-Through Behavior

### 8.1 Clickable Regions

| Region | Clickable? | Action |
|--------|------------|--------|
| **Mic button** | ✅ Always | Toggle voice on/off |
| **Status dot** | ❌ Never | Decorative |
| **Caption text** | ❌ Never | Part of drag region |
| **Status label** | ❌ Never | Part of drag region |
| **Waveform** | ❌ Never | Decorative |
| **"Open" button** | ✅ Always | Show main window |
| **Expanded panel body** | ❌ Never | Scrollable, but not clickable for actions |
| **"Copy" button** | ✅ When expanded | Copy response to clipboard |
| **"Open in Chat" button** | ✅ When expanded | Open main window with this conversation |
| **"Close" button** | ✅ When expanded | Collapse the expanded panel |
| **Pill background (non-button areas)** | ✅ | Expand/collapse when speaking; drag otherwise |

### 8.2 Pointer Events Strategy

```css
.pill {
  -webkit-app-region: drag;
  cursor: grab;
}

.pill:active {
  cursor: grabbing;
}

/* Interactive elements break out of the drag region */
.mic-btn,
.actions button,
.response-panel-actions button,
.response-close {
  -webkit-app-region: no-drag;
  cursor: pointer;
}

/* Waveform is decorative — should not capture clicks */
.waveform-svg {
  pointer-events: none;
}

/* Expanded panel body is scrollable but not clickable for actions */
.response-panel-body {
  -webkit-app-region: no-drag;
  cursor: default;
  user-select: text;
}
```

### 8.3 Hover States

```css
.pill:hover {
  box-shadow: var(--shadow-pill-active);
  border-color: color-mix(in srgb, var(--state-color) 60%, transparent);
}

.mic-btn:hover {
  background: rgba(45, 52, 52, 0.9);
  transform: scale(1.05);
  transition: all var(--duration-fast) var(--ease-smooth);
}

.mic-btn:active {
  transform: scale(0.95);
  transition: all 80ms var(--ease-in);
}
```

---

## 9. Mini-Mode vs Expanded

### 9.1 Mini-Mode (Default)

The default collapsed state — the "pill" the user sees at all times.

**Dimensions:** 180-240px × 44px
**Content:** Status dot + waveform (4 bars) + caption + mic button

```
┌──────────────────────────────────┐
│  ●  ┃│┃│┃│  Ready  [mic]  [Open]│
└──────────────────────────────────┘
```

**Characteristics:**
- Always visible, always on top
- Draggable via `-webkit-app-region: drag`
- Clicking the mic button toggles voice
- Clicking the pill (when speaking) expands to full panel
- Waveform is minimal (4 bars, low height)
- No scroll, no overflow — everything fits in one line

### 9.2 Expanded Mode

Activated by clicking the pill during `speaking` state, or pressing `Space`/`Enter`.

**Dimensions:** 380px × up to 320px
**Content:** Full response text + action buttons

```
┌─────────────────────────────────────────────────────┐
│  ▶  The current time is 3:42 PM. Based on your      │
│     system clock, it appears to be afternoon.       │
│     Would you like me to set a timer or check       │
│     your calendar?                                  │
│                                                     │
│  ┌───────────────────────────────────────────────┐  │
│  │ (scrollable area for long responses)          │  │
│  └───────────────────────────────────────────────┘  │
│                                                     │
│  [Copy]  [Open in Chat]  [×]                        │
└─────────────────────────────────────────────────────┘
```

**Characteristics:**
- Opens with a spring animation (scale + opacity)
- Border radius morphs from pill (22px) to panel (18px)
- Content area is scrollable with momentum scrolling
- Action buttons appear at the bottom with a subtle separator
- Clicking outside the panel (on the pill area) collapses it
- Pressing `Escape` collapses it
- Keyboard focus is trapped inside the expanded panel

### 9.3 Expansion Animation Sequence

```
Frame 0:  [Pill at 240px × 44px]
Frame 1:  [Pill at 260px × 60px — width grows first]
Frame 2:  [Pill at 320px × 120px — height expands, content crossfades]
Frame 3:  [Pill at 380px × 240px — full expansion, panel slides in]
Frame 4:  [Panel at 380px × 320px — action buttons fade in]
```

Each frame is ~100ms, totaling ~500ms for the full expansion.

```css
@keyframes pill-to-panel {
  0% {
    width: 240px;
    height: 44px;
    border-radius: 22px;
  }
  20% {
    width: 280px;
    height: 60px;
    border-radius: 22px;
  }
  50% {
    width: 340px;
    height: 160px;
    border-radius: 20px;
  }
  80% {
    width: 380px;
    height: 280px;
    border-radius: 18px;
  }
  100% {
    width: 380px;
    height: 320px;
    border-radius: 18px;
  }
}
```

---

## 10. Accessibility

### 10.1 ARIA Roles and Labels

```tsx
<div
  className="pill"
  role="status"
  aria-live="polite"
  aria-label={`Codexa assistant: ${state.status}`}
>
  {/* Mic button */}
  <button
    className="mic-btn"
    role="button"
    aria-label={voiceActive ? 'Stop listening' : 'Start voice input'}
    aria-pressed={voiceActive}
  >
    {/* SVG icon */}
  </button>

  {/* Status dot */}
  <span className="status-dot" aria-hidden="true" />

  {/* Caption */}
  <span className="caption" aria-live="polite">
    {state.caption}
  </span>

  {/* Waveform */}
  <canvas
    className="waveform-canvas"
    aria-hidden="true"
    role="presentation"
  />

  {/* Actions */}
  <div className="actions" role="toolbar" aria-label="Island actions">
    <button
      onClick={() => window.codexa.windowControl('restore')}
      aria-label="Open main window"
    >
      Open
    </button>
  </div>
</div>

{/* Expanded panel */}
{expanded && (
  <div
    className="response-panel"
    role="region"
    aria-label="Full response"
    aria-live="polite"
  >
    <div
      className="response-panel-body"
      ref={bodyRef}
      tabIndex={0}
      role="document"
    >
      {responseText}
    </div>
    <div className="response-panel-actions" role="toolbar" aria-label="Response actions">
      <button onClick={copyResponse} aria-label="Copy response to clipboard">
        Copy
      </button>
      <button onClick={openInChat} aria-label="Open in main chat window">
        Open in Chat
      </button>
      <button onClick={closePanel} aria-label="Close expanded panel">
        Close
      </button>
    </div>
  </div>
)}
```

### 10.2 Keyboard Navigation

| Key | Action | Context |
|-----|--------|---------|
| `Space` | Toggle voice on/off | When pill is focused |
| `Enter` | Expand/collapse panel | When pill is focused |
| `Escape` | Collapse expanded panel | When panel is open |
| `Tab` | Move focus between interactive elements | Global |
| `Shift+Tab` | Reverse focus direction | Global |
| `ArrowUp/Down` | Scroll response in expanded panel | When panel body is focused |
| `Ctrl+C` | Copy response | When panel body is focused |

### 10.3 Focus Management

```css
/* Visible focus ring for keyboard users */
.pill:focus-visible,
.mic-btn:focus-visible,
.actions button:focus-visible,
.response-panel-actions button:focus-visible {
  outline: 2px solid var(--state-color);
  outline-offset: 2px;
}

/* Remove focus ring for mouse users */
.pill:focus:not(:focus-visible),
.mic-btn:focus:not(:focus-visible) {
  outline: none;
}

/* High contrast mode */
@media (forced-colors: active) {
  .pill {
    border: 2px solid ButtonText;
  }
  .mic-btn {
    border: 1px solid ButtonText;
  }
  .state-dot {
    forced-color-adjust: none;
    background: Highlight;
  }
}
```

### 10.4 Screen Reader Announcements

Use `aria-live="polite"` on the caption to announce state changes:

```typescript
// State changes are announced via aria-live on the caption element
// No additional screen reader code needed — React's DOM updates
// trigger the live region automatically

// For critical errors, use a separate aria-live="assertive" region:
<div className="sr-only" role="alert" aria-live="assertive">
  {state.status === 'error' ? state.caption : ''}
</div>
```

### 10.5 Reduced Motion

```css
@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
  }

  .pill {
    transition: none;
  }

  .waveform-svg rect {
    animation: none;
  }
}
```

### 10.6 Color Contrast

All text meets WCAG AA contrast requirements against the pill background:

| Text Color | Background | Contrast Ratio | Passes |
|------------|------------|----------------|--------|
| `#94a3b8` on `rgba(12,17,20,0.85)` | ~`#12181c` | 4.8:1 | AA ✅ |
| `#67e8f9` on `rgba(12,17,20,0.85)` | ~`#12181c` | 9.2:1 | AAA ✅ |
| `#c4b5fd` on `rgba(12,17,20,0.85)` | ~`#12181c` | 7.1:1 | AAA ✅ |
| `#6ee7b7` on `rgba(12,17,20,0.85)` | ~`#12181c` | 8.5:1 | AAA ✅ |
| `#fcd34d` on `rgba(12,17,20,0.85)` | ~`#12181c` | 10.3:1 | AAA ✅ |
| `#fda4af` on `rgba(12,17,20,0.85)` | ~`#12181c` | 6.8:1 | AA ✅ |

---

## 11. Implementation Notes

### 11.1 File Structure (Proposed)

```
src/renderer/island/
├── IslandView.tsx          # Main component (refactored)
├── island.css              # Base styles + design tokens
├── island-states.css       # State-specific animations
├── island-waveform.ts      # Waveform rendering (canvas/SVG)
├── island-types.ts         # Local types for waveform config
└── useAudioAnalyser.ts     # Hook for real-time audio visualization
```

### 11.2 Performance Budget

| Metric | Target | Notes |
|--------|--------|-------|
| First paint (idle) | < 50ms | Pill should appear instantly |
| State transition | < 400ms | Spring animation duration |
| Expanded panel open | < 500ms | Including content load |
| Waveform FPS | 60fps | Use `requestAnimationFrame`, not `setInterval` |
| Memory (idle) | < 10MB | No audio contexts open when idle |
| Memory (active) | < 30MB | AudioContext + AnalyserNode + buffers |

### 11.3 Migration Strategy

1. **Phase 1:** Replace CSS waveform with real audio-driven waveform (canvas)
2. **Phase 2:** Add state-dependent color system (CSS custom properties)
3. **Phase 3:** Implement pill morphing animations (width/height/radius transitions)
4. **Phase 4:** Build expanded panel with scroll, actions, and keyboard nav
5. **Phase 5:** Add accessibility layer (ARIA, keyboard, reduced motion)
6. **Phase 6:** Polish micro-interactions (hover, press, spring physics)

---

*End of design document.*
