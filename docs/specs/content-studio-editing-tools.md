# Content Studio — Editing Toolset Expansion + Editor "Thinking" Skill

## Why
Content agents must be able to edit clips into ANY design they want — including
COPYING/replicating an existing reference design (a reel, an ad, a creator's
style) onto new footage. Today the engine has a strong per-clip op catalog
(`src/shared/studio/ops.ts`) and a broad timeline tool surface
(`src/main/agent/tools/builtin/VideoStudioTools.ts`), but several editor-grade
capabilities are missing or shallow. Add the missing tools, deepen the shallow
ones, and upgrade how the studio agent THINKS about editing.

## Ground rules (keep the existing architecture)
- Every new visual capability should be ONE op catalog entry + ONE builder in
  `src/main/video/ops/compile.ts` where it maps to a pure ffmpeg filter — same
  contract as today (pure, escaped colours/paths, `null` = no-op).
- Timeline-level tools go in `VideoStudioTools.ts` and mutate the `Timeline`
  model in `src/shared/video.ts`. Keep everything NON-DESTRUCTIVE (stack of
  enable-able ops; A/B friendly).
- Prefer FREE ffmpeg filters. Only route to heavy/AI engines where ffmpeg can't
  (background matting) and mark those `cost: 'high'`.
- Verify each addition by compiling with default params against the real ffmpeg
  binary (extend `scripts/validate-studio-ops` + `studio-ops.test.ts`).

## Gap analysis (what to build)
Legend: [OK]=exists, keep; [DEEP]=exists but shallow, enhance; [NEW]=missing.

1. Split — [OK] `video_split`. DEEP: split-at-playhead + multi-split at an array
   of timestamps; ripple option.
2. Volume (time-sequenced) — [NEW] volume ENVELOPE: keyframed volume points
   {t, gain} on any audio/clip audio, so agents can duck/raise volume over a
   time range (ffmpeg `volume=...:enable` per segment or `aeval`/`afade`
   chaining). Add `video_volume_envelope`.
3. Animation — [NEW] KEYFRAME animation on clips & overlays: position (x,y),
   scale, rotation, opacity, crop — as {t, value, easing} tracks. Compile to
   ffmpeg `overlay`/`zoompan`/`geq` with time expressions. Add
   `video_keyframe` (set/clear tracks) and easing (linear, ease-in/out, spring).
4. Effects ✨ — [DEEP] expand `stylize` category ops: glow/bloom, VHS, glitch/
   datamosh look, RGB/chromatic split, light leaks, film burn, dust/scratches,
   camera shake, zoom-pulse-on-beat, dreamy blur. Each an op + builder.
5. Speed control + CURVE — [DEEP] `video_speed` exists (constant). NEW
   `video_speed_curve`: variable speed ramp via keyframes (slow-mo→fast),
   freeze-frame, and optical-flow smoothing (`minterpolate`) for clean slow-mo.
6. Add fx — covered by (4); expose as reusable FX PRESETS the agent can name +
   recall.
7. Background remove — [NEW] `video_remove_bg`: (a) chroma key for green/solid
   backgrounds (ffmpeg `chromakey`/`colorkey` — free), and (b) AI matting for
   arbitrary backgrounds (rembg/segmentation via a bundled model or service),
   producing an alpha the compositor can overlay on any track. Mark AI path
   cost:'high'; degrade gracefully to chroma key when the model is absent.
8. Crop / reframe — [OK] `crop` op + `video_style_clip`. DEEP: animated crop
   (ties into keyframes) for punch-in moves.
9. Overlay track — [OK] layers + `video_add_image_overlay`. DEEP: blend modes
   (screen/multiply/add/overlay) so light-leaks/textures composite correctly;
   picture-in-picture presets; sticker/GIF (animated) overlays.
10. Background song — [DEEP] `video_music` exists. Add auto-DUCKING under
    voice, beat-synced cut hints (reuse `video_detect_beats`), fade in/out,
    loop-to-length, and trim-to-drop.

## Also add (editor-grade, you likely know these)
- Transitions library expansion: zoom, whip-pan, luma wipe, spin, glitch,
  film-burn, light-leak dissolve (extend `TransitionKind`).
- Masking: shape (rect/ellipse), linear/radial gradient, and inverted masks;
  feathering — as an op that gates other ops to a region.
- Motion tracking: attach an overlay/mask to a tracked point (ffmpeg
  `vidstab`/basic tracker or a lightweight tracker) so text/logos follow a
  subject.
- Text animation presets: typewriter, pop/scale-in, slide, bounce, and
  karaoke-style word-by-word captions (build on `video_auto_captions` +
  `video_add_text`).
- Stabilization: `vidstabdetect`+`vidstabtransform`.
- Adjustment layer: one grade/op stack applied across a time range / multiple
  clips at once.
- Freeze frame + hold.
- Blend/opacity per overlay; color-match between two clips.
- Watermark/logo, progress bar, countdown overlays.

## Design-COPY capability (the headline ask)
Content agents must be able to COPY any design they're given and reproduce it.
- Enhance `video_analyze_reference` to extract a full EDIT RECIPE from a
  reference clip: shot count + cut timing/pacing (cuts per sec), dominant
  transitions, speed-ramp pattern, color look (LUT-ish curve + temperature),
  text placement/animation style, caption cadence, music energy/BPM, effect
  fingerprint.
- Persist that recipe via the existing pattern store (`video_list_patterns` /
  `video_recall_pattern`) as a named, reusable DESIGN.
- Add `video_apply_design`: take a saved recipe (or a fresh reference) + new raw
  footage → auto-assemble a timeline that matches the design (cut to the same
  pacing, apply the same look/fx/text/speed treatment, sync to beats), then run
  `video_qc_check` comparing output to the reference and report the delta.

## Skill / "how it should think" update (studio agent prompt)
Update the studio agent's system prompt / skill so it edits like a pro editor:
1. UNDERSTAND FIRST: if a reference/design is provided (or fetched via the
   content gateway from another workspace), analyze it into an edit recipe
   before touching footage. If none, infer the target vibe from the brief.
2. PLAN in five layers, in order: STRUCTURE (selects/cuts/pacing) → MOTION
   (speed curves, keyframe animation, punch-ins) → LOOK (color grade, LUT, fx)
   → SOUND (music, ducking, sfx, beat-sync) → TEXT (captions, titles, animation).
   Write the plan, then execute tool-by-tool.
3. COPY, DON'T GUESS: when told to match a design, drive from the extracted
   recipe (pacing, transitions, look, text cadence) and REMEMBER it as a named
   design pattern for reuse. Pull reference assets/data it needs from the
   content gateway (`content_gateway_get`) rather than re-asking.
4. NON-DESTRUCTIVE + VERIFY: build with the op stack (A/B, enable/disable),
   then verify with `video_qc_check`, `video_thumbnail`/`video_view`, and — for
   a copy job — a similarity check against the reference. Iterate until it
   matches.
5. GATHER + REUSE: use existing footage/assets (`video_assets`,
   `video_import`, `video_download`) and generated images
   (`video_generate_image`) as needed; keep a library of copied designs.

## Deliverables
- New ops + builders (with validation) for: keyframe animation, volume envelope,
  speed curve, background remove (chroma + AI), expanded fx/stylize, blend modes,
  masking, stabilization, freeze frame, transition additions.
- New/enhanced tools in `VideoStudioTools.ts`: `video_volume_envelope`,
  `video_keyframe`, `video_speed_curve`, `video_remove_bg`, `video_apply_design`,
  plus DEEP upgrades to `video_split`, `video_music`, `video_add_image_overlay`,
  `video_style_clip`, `video_analyze_reference`.
- Updated studio agent skill/system prompt implementing the 5-layer editor
  thinking + copy-a-design workflow.
- Tests green (typecheck 0, eslint 0, unit + ffmpeg-parity) and each new op
  validated against the real ffmpeg binary.
