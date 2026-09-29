# Codexa — Remotion reels MCP (bundled)

A self-contained [Remotion](https://www.remotion.dev/) project **plus** a stdio MCP
server (`server.mjs`) that Codexa's agent drives to render modern motion-graphics
reels (animated scenes, Ken Burns, dissolves, kinetic word-by-word captions, music).

This is the **source of truth**, vendored under `resources/remotion-mcp`. It is
**not** run from here. On first use `RemotionRuntime` (main process) copies it to
`~/.config/codexa/remotion-mcp`, runs `npm install`, and ensures the Remotion
render browser — then `RemotionEngine` launches `node server.mjs` and registers it
through Codexa's `McpService`, so its tools appear as `mcp__remotion-studio__*`.

Trial status: **experimental, opt-in.** It runs ALONGSIDE the existing Content
Studio and does nothing until `settings.remotion.enabled = true` and the agent
calls `remotion_start`. The current studio is untouched.

## Tools (over MCP)
- `list_templates` — palettes, aspects, and an example `spec` (call first).
- `render_reel { spec }` — starts a background render, returns a `jobId`.
- `render_status { jobId }` — poll until `state: "done"` → absolute mp4 path.
- `get_output_dir` — where renders land (`<home>/out`).

## Spec shape (summary)
```jsonc
{
  "aspect": "9:16",            // 9:16 | 16:9 | 1:1 | 4:5
  "fps": 30,
  "accent": "#8b5cf6",
  "music": "https://…/bed.mp3", // optional http(s)
  "scenes": [
    { "text": "Hook", "subtitle": "…", "bg": "violet",
      "durationInSeconds": 3, "kenBurns": 1.1, "transition": "fade",
      "image": "https://…/photo.jpg" }  // image is optional, http(s) only
  ],
  "captions": [ { "text": "Hook", "start": 0.0, "end": 0.4 } ] // whole-reel word timings (s)
}
```

## Prerequisites (host)
- Node 20+ and `npm` on PATH (used once, at provisioning).
- Remotion downloads its own headless Chrome shell (`remotion browser ensure`) and
  ships its own ffmpeg — no system ffmpeg required.
- Linux headless-Chromium libs (e.g. `libnss3`, `libatk-bridge2.0-0`, `libgbm1`).

## Dev / manual preview
```bash
npm install
npm run studio      # opens Remotion Studio on the Reel composition
```

## License note
Remotion has its own licensing terms (free for individuals and small teams; a paid
company licence applies beyond a threshold). Fine for evaluation — review before
making it the default content engine.
