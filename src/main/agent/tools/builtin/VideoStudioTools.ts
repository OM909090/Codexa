import type { ClipStyleInput, IVideoService, ToolResult } from '../../../contracts'
import { ASPECT_PLATFORMS, timelineDuration, type AspectRatio, type ColorGrade, type OverlayAnchor, type OverlayAnimation, type RenderFormat, type Timeline, type TransitionKind } from '@shared/video'
import { OP_CATALOG, OP_CATEGORY_LABELS, opsByCategory } from '@shared/studio/ops'
import type { Tool } from '../../types'

/**
 * The Content Studio's agent-facing tool surface: how the studio agent BUILDS a
 * video without ever opening an editor. Every tool operates on a TIMELINE (the
 * single source of truth) owned by {@link IVideoService}; the last two turn a
 * finished timeline into a real file via ffmpeg.
 *
 * Scoped to the `studio` workspace only — other workspaces reach the studio via
 * `message_agent(to:'studio', …)`, keeping their tool catalogs lean. Timeline
 * edits are non-destructive (they mutate the studio's own project JSON); a
 * `video_export` to a caller-chosen path is destructive and approval-gated;
 * renders are long-running (ffmpeg).
 */
const STUDIO: ['studio'] = ['studio']

export function createVideoStudioTools(video: IVideoService): Tool[] {
  const createTimeline: Tool = {
    name: 'video_create_timeline',
    description:
      'Start a new video project (timeline). Pick the aspect for the platform (9:16 Reels/Shorts/TikTok, 16:9 ' +
      'YouTube, 1:1 or 4:5 feed). Returns the timeline id — pass it to every other video_* tool.',
    workspaces: STUDIO,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'A name for the project.' },
        aspect: { type: 'string', enum: ['9:16', '16:9', '1:1', '4:5'], description: 'Output aspect ratio (default 9:16).' },
        fps: { type: 'number', description: 'Frames per second (default 30).' }
      }
    },
    async run(input): Promise<ToolResult> {
      const t = video.create({
        ...(typeof input.title === 'string' ? { title: input.title } : {}),
        ...(isAspect(input.aspect) ? { aspect: input.aspect } : {}),
        ...(typeof input.fps === 'number' ? { fps: input.fps } : {})
      })
      return { text: `Created timeline "${t.title}" (${t.aspect}, ${t.fps}fps) — id: ${t.id}. Add clips with video_add_clip.` }
    }
  }

  const listTimelines: Tool = {
    name: 'video_list',
    description: 'List your video projects (timelines) with duration and clip counts. RETURNS: id, title, aspect, duration.',
    workspaces: STUDIO,
    destructive: false,
    parallelSafe: true,
    inputSchema: { type: 'object', properties: {} },
    async run(): Promise<ToolResult> {
      const items = video.list()
      if (items.length === 0) return { text: 'No timelines yet. Create one with video_create_timeline.' }
      const lines = items.map(
        (s) => `- ${s.id} — "${s.title}" [${s.aspect}] ${s.durationSec}s, ${s.clipCount} clip(s)${s.lastRenderPath ? ' (rendered)' : ''}`
      )
      return { text: `${items.length} timeline(s):\n${lines.join('\n')}` }
    }
  }

  const showTimeline: Tool = {
    name: 'video_timeline',
    description:
      'Read a timeline in full — clips (ids, sources, durations), audio, captions, overlays, effect ids, last ' +
      'render. Use it to see current state or find a clip/cue/overlay/effect id before editing.',
    workspaces: STUDIO,
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: { timelineId: { type: 'string', description: 'The timeline id.' } },
      required: ['timelineId']
    },
    async run(input): Promise<ToolResult> {
      const t = video.get(str(input.timelineId))
      if (!t) return { text: `No timeline "${str(input.timelineId)}". Use video_list.`, isError: true }
      return { text: describeTimeline(t) }
    }
  }

  const addClip: Tool = {
    name: 'video_add_clip',
    description:
      'Append a visual clip (video segment or held image) to the timeline (or a layer). `source` = local path or ' +
      'http(s) URL. Video duration auto-detects; an image defaults to 4s. Optional in/out trim, layer, label, and ' +
      'a transition INTO this clip.',
    workspaces: STUDIO,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        source: { type: 'string', description: 'Media file path or http(s) URL.' },
        kind: { type: 'string', enum: ['video', 'image'], description: 'Default "video".' },
        durationSec: { type: 'number', description: 'Seconds on the timeline (video auto-detects; image defaults 4).' },
        layer: { type: 'number', description: 'Compositing layer (0 = base, default).' },
        inPoint: { type: 'number', description: 'Trim start within the source (seconds, video only).' },
        outPoint: { type: 'number', description: 'Trim end within the source (seconds, video only).' },
        label: { type: 'string', description: 'Optional on-screen label burned over the clip.' },
        transitionKind: { type: 'string', enum: ['cut', 'fade', 'dissolve', 'slide', 'zoom'], description: 'Transition INTO this clip.' },
        transitionDurationSec: { type: 'number', description: 'Transition length in seconds.' }
      },
      required: ['timelineId', 'source']
    },
    async run(input): Promise<ToolResult> {
      try {
        const transitionKind = isTransition(input.transitionKind) ? input.transitionKind : undefined
        const t = await video.addClip(str(input.timelineId), {
          source: str(input.source),
          ...(input.kind === 'image' ? { kind: 'image' as const } : {}),
          ...(typeof input.durationSec === 'number' ? { durationSec: input.durationSec } : {}),
          ...(typeof input.layer === 'number' ? { layer: input.layer } : {}),
          ...(typeof input.inPoint === 'number' ? { inPoint: input.inPoint } : {}),
          ...(typeof input.outPoint === 'number' ? { outPoint: input.outPoint } : {}),
          ...(typeof input.label === 'string' ? { label: input.label } : {}),
          ...(transitionKind && typeof input.transitionDurationSec === 'number'
            ? { transition: { kind: transitionKind, durationSec: input.transitionDurationSec } }
            : {})
        })
        const c = t.video[t.video.length - 1]
        return { text: `Added ${c?.kind ?? 'clip'} (${c?.duration ?? 0}s) — clip id ${c?.id}. Timeline is now ${timelineDuration(t)}s.` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const trimClip: Tool = {
    name: 'video_trim',
    description:
      'Trim a clip: set its source in/out points, or its timeline duration.',
    workspaces: STUDIO,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        clipId: { type: 'string' },
        inPoint: { type: 'number', description: 'Source in-point (seconds).' },
        outPoint: { type: 'number', description: 'Source out-point (seconds).' },
        durationSec: { type: 'number', description: 'Explicit timeline duration (seconds).' }
      },
      required: ['timelineId', 'clipId']
    },
    async run(input): Promise<ToolResult> {
      try {
        const t = video.trimClip(str(input.timelineId), str(input.clipId), {
          ...(typeof input.inPoint === 'number' ? { inPoint: input.inPoint } : {}),
          ...(typeof input.outPoint === 'number' ? { outPoint: input.outPoint } : {}),
          ...(typeof input.durationSec === 'number' ? { durationSec: input.durationSec } : {})
        })
        return { text: `Trimmed clip ${str(input.clipId)}. Timeline is now ${timelineDuration(t)}s.` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const splitClip: Tool = {
    name: 'video_split',
    description: 'Split a clip into two at a point (seconds from the clip start). WHEN: inserting something mid-clip or cutting a beat.',
    workspaces: STUDIO,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        clipId: { type: 'string' },
        atSec: { type: 'number', description: 'Seconds from the clip start to cut at.' }
      },
      required: ['timelineId', 'clipId', 'atSec']
    },
    async run(input): Promise<ToolResult> {
      try {
        video.splitClip(str(input.timelineId), str(input.clipId), num(input.atSec))
        return { text: `Split clip ${str(input.clipId)} at ${num(input.atSec)}s.` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const transition: Tool = {
    name: 'video_transition',
    description: 'Set the transition INTO a clip (from the previous one): cut, fade, dissolve, slide, or zoom. Use "cut" (or duration 0) to remove it.',
    workspaces: STUDIO,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        clipId: { type: 'string' },
        kind: { type: 'string', enum: ['cut', 'fade', 'dissolve', 'slide', 'zoom'] },
        durationSec: { type: 'number', description: 'Transition length in seconds (e.g. 0.4).' }
      },
      required: ['timelineId', 'clipId', 'kind']
    },
    async run(input): Promise<ToolResult> {
      try {
        const kind = isTransition(input.kind) ? input.kind : 'cut'
        video.setTransition(str(input.timelineId), str(input.clipId), kind, num(input.durationSec) || 0.4)
        return { text: `Set ${kind} transition on clip ${str(input.clipId)}.` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const subtitle: Tool = {
    name: 'video_subtitle',
    description:
      'ADD a burned caption cue between two times (one per narration line). Captions STACK — each call adds ' +
      'ANOTHER cue; to CHANGE text use video_update_caption (edit in place) or video_remove_caption first, never ' +
      're-add to "replace". Emoji are stripped from burned text. Returns the new cue id.',
    workspaces: STUDIO,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        text: { type: 'string' },
        startSec: { type: 'number' },
        endSec: { type: 'number' },
        style: { type: 'string', enum: ['caption', 'title', 'lower-third'] }
      },
      required: ['timelineId', 'text', 'startSec', 'endSec']
    },
    async run(input): Promise<ToolResult> {
      try {
        const t = video.addSubtitle(str(input.timelineId), {
          text: str(input.text),
          startSec: num(input.startSec),
          endSec: num(input.endSec),
          ...(isSubStyle(input.style) ? { style: input.style } : {})
        })
        const cue = [...t.subtitles].reverse().find((s) => Math.abs(s.start - num(input.startSec)) < 0.05)
        const idNote = cue ? ` (id ${cue.id})` : ''
        return {
          text:
            `Added caption "${str(input.text).slice(0, 40)}"${idNote} (${num(input.startSec)}–${num(input.endSec)}s). ` +
            `${t.subtitles.length} caption(s) total. To change it later, use video_update_caption${cue ? ` ${cue.id}` : ''} — do NOT add another cue.`
        }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const removeCaption: Tool = {
    name: 'video_remove_caption',
    description:
      'DELETE a caption cue by id, or ALL captions when cueId is omitted (get ids from video_timeline). Use to fix ' +
      'a wrong/duplicated/stacked caption or re-caption from scratch. Re-render to update.',
    workspaces: STUDIO,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        cueId: { type: 'string', description: 'Caption cue id to remove. Omit to clear ALL captions.' }
      },
      required: ['timelineId']
    },
    async run(input): Promise<ToolResult> {
      try {
        const cueId = str(input.cueId)
        if (cueId) {
          const t = video.removeSubtitle(str(input.timelineId), cueId)
          return { text: `Removed caption ${cueId}. ${t.subtitles.length} caption(s) left. Re-render to update.` }
        }
        const t = video.clearSubtitles(str(input.timelineId))
        return { text: `Cleared all captions (${t.subtitles.length} left). Re-render to update.` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const updateCaption: Tool = {
    name: 'video_update_caption',
    description:
      'EDIT a caption cue IN PLACE (text/timing/style) — the way to FIX a caption without stacking a second one. ' +
      'Get the id from video_timeline; pass only fields to change. Re-render to see it.',
    workspaces: STUDIO,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        cueId: { type: 'string', description: 'Caption cue id (from video_timeline).' },
        text: { type: 'string', description: 'New caption text.' },
        startSec: { type: 'number' },
        endSec: { type: 'number' },
        style: { type: 'string', enum: ['caption', 'title', 'lower-third'] }
      },
      required: ['timelineId', 'cueId']
    },
    async run(input): Promise<ToolResult> {
      try {
        video.updateSubtitle(str(input.timelineId), str(input.cueId), {
          ...(typeof input.text === 'string' ? { text: str(input.text) } : {}),
          ...(typeof input.startSec === 'number' ? { startSec: input.startSec } : {}),
          ...(typeof input.endSec === 'number' ? { endSec: input.endSec } : {}),
          ...(isSubStyle(input.style) ? { style: input.style } : {})
        })
        return { text: `Updated caption ${str(input.cueId)}. Re-render to see it.` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const addTextOverlay: Tool = {
    name: 'video_add_text',
    description:
      'Place a TEXT overlay (hook/title/CTA/callout) ANYWHERE for a time window — core reel design. Position by ' +
      'normalized x,y (0..1, 0,0 = top-left) with an `anchor`; optional font size/colour, background box, opacity, ' +
      'and an entrance/exit `animation` (fade/slide-*). Overlays do NOT stack — move/edit/remove each by id ' +
      '(video_update_overlay / video_remove_overlay). Returns the overlay id.',
    workspaces: STUDIO,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        text: { type: 'string' },
        startSec: { type: 'number' },
        endSec: { type: 'number' },
        x: { type: 'number', description: 'Normalized 0..1 from left (default 0.5 = centre).' },
        y: { type: 'number', description: 'Normalized 0..1 from top (default 0.5 = middle).' },
        anchor: { type: 'string', enum: [...ANCHORS], description: 'Which point of the text sits at (x,y). Default center.' },
        fontSize: { type: 'number', description: 'px at the 1080-class frame (default 64).' },
        color: { type: 'string', description: 'Hex #rrggbb or a colour name (default white).' },
        bg: { type: 'string', description: 'Background box colour — draws a box behind the text when set.' },
        bgOpacity: { type: 'number', description: 'Box opacity 0..1 (default 0.5).' },
        opacity: { type: 'number', description: 'Text opacity 0..1 (default 1).' },
        animation: { type: 'string', enum: [...ANIMS], description: 'Entrance/exit motion (default none).' },
        animationDurationSec: { type: 'number', description: 'Animation length in seconds (default 0.4).' }
      },
      required: ['timelineId', 'text', 'startSec', 'endSec']
    },
    async run(input): Promise<ToolResult> {
      try {
        const t = video.addTextOverlay(str(input.timelineId), {
          text: str(input.text),
          startSec: num(input.startSec),
          endSec: num(input.endSec),
          ...(typeof input.x === 'number' ? { x: input.x } : {}),
          ...(typeof input.y === 'number' ? { y: input.y } : {}),
          ...(isAnchor(input.anchor) ? { anchor: input.anchor } : {}),
          ...(typeof input.fontSize === 'number' ? { fontSize: input.fontSize } : {}),
          ...(typeof input.color === 'string' ? { color: input.color } : {}),
          ...(typeof input.bg === 'string' ? { bg: input.bg } : {}),
          ...(typeof input.bgOpacity === 'number' ? { bgOpacity: input.bgOpacity } : {}),
          ...(typeof input.opacity === 'number' ? { opacity: input.opacity } : {}),
          ...(isAnim(input.animation) ? { animation: input.animation } : {}),
          ...(typeof input.animationDurationSec === 'number' ? { animationDurationSec: input.animationDurationSec } : {})
        })
        const o = [...(t.overlays ?? [])].reverse().find((v) => v.kind === 'text' && Math.abs(v.start - num(input.startSec)) < 0.05)
        return { text: `Added text overlay${o ? ` (id ${o.id})` : ''}: "${str(input.text).slice(0, 40)}". Move/edit with video_update_overlay, delete with video_remove_overlay. Re-render to see it.` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const addImageOverlay: Tool = {
    name: 'video_add_image_overlay',
    description:
      'Place an IMAGE overlay (logo/sticker/badge/arrow/emoji/meme/picture-in-picture still) ANYWHERE for a time ' +
      'window. Position by x,y + `anchor`; `scale` = width as a fraction of the frame (0..1). Optional opacity, ' +
      '`rotate`, and a fade/slide `animation` — animate it so it does not sit static. `source` = image path/URL ' +
      '(video_generate_svg, video_generate_image, video_thumbnail, or an asset). Returns the overlay id.',
    workspaces: STUDIO,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        source: { type: 'string', description: 'Image file path or http(s) URL.' },
        startSec: { type: 'number' },
        endSec: { type: 'number' },
        x: { type: 'number', description: 'Normalized 0..1 from left (default 0.5).' },
        y: { type: 'number', description: 'Normalized 0..1 from top (default 0.5).' },
        anchor: { type: 'string', enum: [...ANCHORS], description: 'Which point of the image sits at (x,y). Default center.' },
        scale: { type: 'number', description: 'Width as a fraction of the frame width 0..1 (default 0.3).' },
        opacity: { type: 'number', description: '0..1 (default 1).' },
        rotate: { type: 'number', description: 'Clockwise rotation in degrees.' },
        animation: { type: 'string', enum: [...ANIMS], description: 'Entrance/exit motion (default none).' },
        animationDurationSec: { type: 'number', description: 'Animation length in seconds (default 0.4).' }
      },
      required: ['timelineId', 'source', 'startSec', 'endSec']
    },
    async run(input): Promise<ToolResult> {
      try {
        const t = video.addImageOverlay(str(input.timelineId), {
          source: str(input.source),
          startSec: num(input.startSec),
          endSec: num(input.endSec),
          ...(typeof input.x === 'number' ? { x: input.x } : {}),
          ...(typeof input.y === 'number' ? { y: input.y } : {}),
          ...(isAnchor(input.anchor) ? { anchor: input.anchor } : {}),
          ...(typeof input.scale === 'number' ? { scale: input.scale } : {}),
          ...(typeof input.opacity === 'number' ? { opacity: input.opacity } : {}),
          ...(typeof input.rotate === 'number' ? { rotate: input.rotate } : {}),
          ...(isAnim(input.animation) ? { animation: input.animation } : {}),
          ...(typeof input.animationDurationSec === 'number' ? { animationDurationSec: input.animationDurationSec } : {})
        })
        const o = [...(t.overlays ?? [])].reverse().find((v) => v.kind === 'image' && Math.abs(v.start - num(input.startSec)) < 0.05)
        return { text: `Added image overlay${o ? ` (id ${o.id})` : ''}. Move/edit with video_update_overlay, delete with video_remove_overlay. Re-render to see it.` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const updateOverlay: Tool = {
    name: 'video_update_overlay',
    description:
      'Move/resize/restyle an overlay IN PLACE by id — position (x,y,anchor), size (scale/fontSize), colour/bg, ' +
      'opacity, rotation, timing, animation, text/source. Get the id from video_timeline; pass only fields to ' +
      'change. Re-render to see it.',
    workspaces: STUDIO,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        overlayId: { type: 'string' },
        text: { type: 'string' },
        source: { type: 'string' },
        startSec: { type: 'number' },
        endSec: { type: 'number' },
        x: { type: 'number' },
        y: { type: 'number' },
        anchor: { type: 'string', enum: [...ANCHORS] },
        fontSize: { type: 'number' },
        color: { type: 'string' },
        bg: { type: 'string' },
        bgOpacity: { type: 'number' },
        opacity: { type: 'number' },
        scale: { type: 'number' },
        rotate: { type: 'number' },
        animation: { type: 'string', enum: [...ANIMS] },
        animationDurationSec: { type: 'number' }
      },
      required: ['timelineId', 'overlayId']
    },
    async run(input): Promise<ToolResult> {
      try {
        video.updateOverlay(str(input.timelineId), str(input.overlayId), {
          ...(typeof input.text === 'string' ? { text: str(input.text) } : {}),
          ...(typeof input.source === 'string' && input.source.trim() ? { source: input.source.trim() } : {}),
          ...(typeof input.startSec === 'number' ? { startSec: input.startSec } : {}),
          ...(typeof input.endSec === 'number' ? { endSec: input.endSec } : {}),
          ...(typeof input.x === 'number' ? { x: input.x } : {}),
          ...(typeof input.y === 'number' ? { y: input.y } : {}),
          ...(isAnchor(input.anchor) ? { anchor: input.anchor } : {}),
          ...(typeof input.fontSize === 'number' ? { fontSize: input.fontSize } : {}),
          ...(typeof input.color === 'string' ? { color: input.color } : {}),
          ...(typeof input.bg === 'string' ? { bg: input.bg } : {}),
          ...(typeof input.bgOpacity === 'number' ? { bgOpacity: input.bgOpacity } : {}),
          ...(typeof input.opacity === 'number' ? { opacity: input.opacity } : {}),
          ...(typeof input.scale === 'number' ? { scale: input.scale } : {}),
          ...(typeof input.rotate === 'number' ? { rotate: input.rotate } : {}),
          ...(isAnim(input.animation) ? { animation: input.animation } : {}),
          ...(typeof input.animationDurationSec === 'number' ? { animationDurationSec: input.animationDurationSec } : {})
        })
        return { text: `Updated overlay ${str(input.overlayId)}. Re-render to see it.` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const removeOverlay: Tool = {
    name: 'video_remove_overlay',
    description: 'Delete an overlay by id, or ALL overlays when overlayId is omitted. Get ids from video_timeline. Re-render to update.',
    workspaces: STUDIO,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        overlayId: { type: 'string', description: 'Overlay id to remove. Omit to clear ALL overlays.' }
      },
      required: ['timelineId']
    },
    async run(input): Promise<ToolResult> {
      try {
        const overlayId = str(input.overlayId)
        if (overlayId) {
          const t = video.removeOverlay(str(input.timelineId), overlayId)
          return { text: `Removed overlay ${overlayId}. ${(t.overlays ?? []).length} overlay(s) left. Re-render to update.` }
        }
        const t = video.clearOverlays(str(input.timelineId))
        return { text: `Cleared all overlays (${(t.overlays ?? []).length} left). Re-render to update.` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const voiceover: Tool = {
    name: 'video_voiceover',
    description:
      'Add narration. Pass `text` to GENERATE speech with the local FREE Kokoro TTS (saved + added automatically), ' +
      'or `source` to attach a pre-made audio file/URL. Language follows the script: Devanagari => Hindi, Latin => ' +
      'English. DEFAULT HINDI (write Devanagari) UNLESS the owner asked for English. Voice defaults to the ' +
      'configured profile (e.g. hm_omega); only pass `voice` to override. The voiceover is the spine you cut ' +
      'visuals to — feed its path to video_auto_captions for aligned captions. Returns the voiceover path.',
    workspaces: STUDIO,
    destructive: false,
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        text: { type: 'string', description: 'Narration script (Hindi/Devanagari by default).' },
        source: { type: 'string', description: 'OR a pre-made audio file path/URL to attach.' },
        voice: { type: 'string', description: 'Override the Kokoro voice id; omit to use the configured profile.' },
        speed: { type: 'number', description: 'TTS speaking-rate multiplier (1 = normal).' },
        startSec: { type: 'number', description: 'When it starts on the timeline (default 0).' },
        gainDb: { type: 'number', description: 'Gain in dB (default 0).' }
      },
      required: ['timelineId']
    },
    async run(input): Promise<ToolResult> {
      try {
        const text = typeof input.text === 'string' ? input.text.trim() : ''
        const source = typeof input.source === 'string' ? input.source.trim() : ''
        if (text) {
          const res = await video.synthesizeVoiceover(str(input.timelineId), {
            text,
            ...(typeof input.voice === 'string' && input.voice.trim() ? { voice: input.voice.trim() } : {}),
            ...(typeof input.speed === 'number' ? { speed: input.speed } : {}),
            ...(typeof input.startSec === 'number' ? { startSec: input.startSec } : {}),
            ...(typeof input.gainDb === 'number' ? { gainDb: input.gainDb } : {})
          })
          return { text: `${res.message}\nTip: run video_auto_captions on that path for word-aligned captions.` }
        }
        if (!source) return { text: 'Pass `text` to generate a voiceover, or `source` to attach an existing audio file.', isError: true }
        video.addVoiceover(str(input.timelineId), {
          source,
          ...(typeof input.startSec === 'number' ? { startSec: input.startSec } : {}),
          ...(typeof input.gainDb === 'number' ? { gainDb: input.gainDb } : {})
        })
        return { text: 'Added voiceover.' }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const music: Tool = {
    name: 'video_music',
    description:
      'Add a background music bed (audio path/URL). Defaults to -12dB with short fades so it sits under narration.',
    workspaces: STUDIO,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        source: { type: 'string', description: 'Audio file path or http(s) URL.' },
        startSec: { type: 'number', description: 'When it starts (default 0).' },
        gainDb: { type: 'number', description: 'Gain in dB (default -12).' },
        fadeIn: { type: 'number', description: 'Fade-in seconds (default 0.5).' },
        fadeOut: { type: 'number', description: 'Fade-out seconds (default 1).' }
      },
      required: ['timelineId', 'source']
    },
    async run(input): Promise<ToolResult> {
      try {
        video.addMusic(str(input.timelineId), {
          source: str(input.source),
          ...(typeof input.startSec === 'number' ? { startSec: input.startSec } : {}),
          ...(typeof input.gainDb === 'number' ? { gainDb: input.gainDb } : {}),
          ...(typeof input.fadeIn === 'number' ? { fadeIn: input.fadeIn } : {}),
          ...(typeof input.fadeOut === 'number' ? { fadeOut: input.fadeOut } : {})
        })
        return { text: 'Added music bed.' }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const moveClip: Tool = {
    name: 'video_move_clip',
    description: 'Move a clip (video or audio) to a new start time on the timeline.',
    workspaces: STUDIO,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: { timelineId: { type: 'string' }, clipId: { type: 'string' }, startSec: { type: 'number' } },
      required: ['timelineId', 'clipId', 'startSec']
    },
    async run(input): Promise<ToolResult> {
      try {
        video.moveClip(str(input.timelineId), str(input.clipId), num(input.startSec))
        return { text: `Moved clip ${str(input.clipId)} to ${num(input.startSec)}s.` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const removeClip: Tool = {
    name: 'video_remove_clip',
    description: 'Remove a clip (video or audio) from the timeline by id. Gaps on the video layer close automatically.',
    workspaces: STUDIO,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: { timelineId: { type: 'string' }, clipId: { type: 'string' } },
      required: ['timelineId', 'clipId']
    },
    async run(input): Promise<ToolResult> {
      try {
        video.removeClip(str(input.timelineId), str(input.clipId))
        return { text: `Removed clip ${str(input.clipId)}.` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const styleClip: Tool = {
    name: 'video_style_clip',
    description:
      'Apply FREE local (ffmpeg) adjustments to a clip: crop/reframe, rotate, flip, colour grade ' +
      '(brightness/contrast/saturation/gamma or a .cube LUT), blur, vignette, film grain, or a Ken Burns ' +
      'pan/zoom on a still. Use `kenBurnsZoom` to give an otherwise-static image/SVG real motion.',
    workspaces: STUDIO,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        clipId: { type: 'string' },
        crop: {
          type: 'object',
          description: 'Normalized 0..1 region to KEEP (x,y = top-left, w,h = size).',
          properties: { x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' } }
        },
        rotate: { type: 'number', enum: [0, 90, 180, 270] },
        flipH: { type: 'boolean' },
        flipV: { type: 'boolean' },
        brightness: { type: 'number', description: '-1..1 (0 = none).' },
        contrast: { type: 'number', description: '0..3 (1 = none).' },
        saturation: { type: 'number', description: '0..3 (1 = none).' },
        gamma: { type: 'number', description: '0.1..10 (1 = none).' },
        lut: { type: 'string', description: 'Path to a .cube LUT file for a creative/film grade.' },
        blur: { type: 'number', description: 'Gaussian blur sigma (0 = none).' },
        vignette: { type: 'boolean' },
        grain: { type: 'number', description: 'Film grain strength (~10–40).' },
        kenBurnsZoom: { type: 'number', description: 'Ken Burns target zoom for a still, e.g. 1.2.' }
      },
      required: ['timelineId', 'clipId']
    },
    async run(input): Promise<ToolResult> {
      try {
        const style: ClipStyleInput = {}
        const crop = input.crop as Record<string, unknown> | undefined
        if (crop && ['x', 'y', 'w', 'h'].every((k) => typeof crop[k] === 'number')) {
          style.crop = { x: crop.x as number, y: crop.y as number, w: crop.w as number, h: crop.h as number }
        }
        if (input.rotate === 0 || input.rotate === 90 || input.rotate === 180 || input.rotate === 270) style.rotate = input.rotate
        if (typeof input.flipH === 'boolean') style.flipH = input.flipH
        if (typeof input.flipV === 'boolean') style.flipV = input.flipV
        const color: ColorGrade = {}
        if (typeof input.brightness === 'number') color.brightness = input.brightness
        if (typeof input.contrast === 'number') color.contrast = input.contrast
        if (typeof input.saturation === 'number') color.saturation = input.saturation
        if (typeof input.gamma === 'number') color.gamma = input.gamma
        if (typeof input.lut === 'string' && input.lut.trim()) color.lut = input.lut.trim()
        if (Object.keys(color).length > 0) style.color = color
        if (typeof input.blur === 'number') style.blur = input.blur
        if (typeof input.vignette === 'boolean') style.vignette = input.vignette
        if (typeof input.grain === 'number') style.grain = input.grain
        if (typeof input.kenBurnsZoom === 'number' && input.kenBurnsZoom > 1) style.kenBurns = { zoom: input.kenBurnsZoom }
        video.styleClip(str(input.timelineId), str(input.clipId), style)
        return { text: `Styled clip ${str(input.clipId)}.` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const audioCleanup: Tool = {
    name: 'video_audio_cleanup',
    description:
      'FREE local (ffmpeg) audio cleanup: loudness-normalize (EBU R128) and/or denoise one audio clip (by id) or ' +
      'ALL (omit clipId), and optionally duck the music under the voiceover.',
    workspaces: STUDIO,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        clipId: { type: 'string', description: 'Optional: one audio clip; omit to apply to all.' },
        normalize: { type: 'boolean', description: 'EBU R128 loudness normalize.' },
        denoise: { type: 'boolean', description: 'Reduce background noise.' },
        duckMusic: { type: 'boolean', description: 'Duck the music under the voiceover (sidechain).' }
      },
      required: ['timelineId']
    },
    async run(input): Promise<ToolResult> {
      try {
        video.cleanupAudio(str(input.timelineId), {
          ...(typeof input.clipId === 'string' && input.clipId.trim() ? { clipId: input.clipId.trim() } : {}),
          ...(typeof input.normalize === 'boolean' ? { normalize: input.normalize } : {}),
          ...(typeof input.denoise === 'boolean' ? { denoise: input.denoise } : {}),
          ...(typeof input.duckMusic === 'boolean' ? { duckMusic: input.duckMusic } : {})
        })
        return { text: 'Audio cleanup applied — re-render to hear it.' }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const findSilence: Tool = {
    name: 'video_find_silence',
    description:
      'Find silent/dead ranges in a media file (FREE ffmpeg silencedetect) so you can trim gaps and tighten ' +
      'pacing. Returns the silent [start,end] ranges in seconds.',
    workspaces: STUDIO,
    destructive: false,
    parallelSafe: true,
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Media file path or http(s) URL to analyse.' },
        thresholdDb: { type: 'number', description: 'Silence threshold in dB (default -30; lower = stricter).' },
        minSilenceSec: { type: 'number', description: 'Minimum silence length to report (default 0.5s).' }
      },
      required: ['source']
    },
    async run(input): Promise<ToolResult> {
      try {
        const res = await video.findSilence({
          source: str(input.source),
          ...(typeof input.thresholdDb === 'number' ? { thresholdDb: input.thresholdDb } : {}),
          ...(typeof input.minSilenceSec === 'number' ? { minSilenceSec: input.minSilenceSec } : {})
        })
        const lines = res.ranges.slice(0, 40).map((r) => `  ${r.start.toFixed(2)}s – ${r.end.toFixed(2)}s`).join('\n')
        return { text: `${res.message}${lines ? `\n${lines}` : ''}` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const autoCaptions: Tool = {
    name: 'video_auto_captions',
    description:
      'Auto-caption by TRANSCRIBING a media source with the local FREE Whisper engine (segment timings, ' +
      'multilingual). `source` = a clip you added or a voiceover you generated; pass `offsetSec` = the clip\'s ' +
      'timeline start so cues line up. Returns how many cues were added (re-render to burn). If STT is missing it ' +
      'says so — fall back to video_subtitle.',
    workspaces: STUDIO,
    destructive: false,
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        source: { type: 'string', description: 'Local media file to transcribe (a clip or voiceover path).' },
        offsetSec: { type: 'number', description: "Seconds to shift every cue by (the clip's timeline start). Default 0." },
        maxCues: { type: 'number', description: 'Cap the number of cues added (default 1000).' },
        style: { type: 'string', enum: ['caption', 'title', 'lower-third'], description: 'Caption layout (default caption).' }
      },
      required: ['timelineId', 'source']
    },
    async run(input): Promise<ToolResult> {
      try {
        const res = await video.autoCaption(str(input.timelineId), {
          source: str(input.source),
          ...(typeof input.offsetSec === 'number' ? { offsetSec: input.offsetSec } : {}),
          ...(typeof input.maxCues === 'number' ? { maxCues: input.maxCues } : {}),
          ...(isSubStyle(input.style) ? { style: input.style } : {})
        })
        return { text: res.message }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const speed: Tool = {
    name: 'video_speed',
    description:
      'Set a clip\'s playback SPEED (free, at render): 2 = 2x/timelapse, 0.5 = slow-mo, 1 = normal. The clip keeps ' +
      'its timeline slot. Use for punch-ins, speed ramps, hyperlapse, slow-mo beats.',
    workspaces: STUDIO,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        clipId: { type: 'string' },
        speed: { type: 'number', description: '0.1–10. 1 = normal, 2 = 2x, 0.5 = half-speed.' }
      },
      required: ['timelineId', 'clipId', 'speed']
    },
    async run(input): Promise<ToolResult> {
      try {
        video.setSpeed(str(input.timelineId), str(input.clipId), num(input.speed))
        return { text: `Set clip ${str(input.clipId)} speed to ${num(input.speed)}x.` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const reverse: Tool = {
    name: 'video_reverse',
    description:
      'Play a video clip BACKWARDS (free ffmpeg) for a reverse/boomerang effect. Best on short clips. Pass ' +
      'reverse:false to undo.',
    workspaces: STUDIO,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        clipId: { type: 'string' },
        reverse: { type: 'boolean', description: 'true = play backwards, false = normal.' }
      },
      required: ['timelineId', 'clipId']
    },
    async run(input): Promise<ToolResult> {
      try {
        const on = input.reverse !== false
        video.setReverse(str(input.timelineId), str(input.clipId), on)
        return { text: `Clip ${str(input.clipId)} now plays ${on ? 'backwards' : 'forwards'}.` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const sceneDetect: Tool = {
    name: 'video_scene_detect',
    description:
      'Detect SCENE-CUT timestamps in a media file (FREE ffmpeg) to split on them or gauge a reference\'s pacing. ' +
      'Higher threshold = fewer, stronger cuts (0.3–0.5 typical). Returns cut times in seconds.',
    workspaces: STUDIO,
    destructive: false,
    parallelSafe: true,
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Media file path or http(s) URL to analyse.' },
        threshold: { type: 'number', description: 'Scene-change sensitivity 0.05–0.95 (default 0.4).' }
      },
      required: ['source']
    },
    async run(input): Promise<ToolResult> {
      try {
        const res = await video.detectScenes({
          source: str(input.source),
          ...(typeof input.threshold === 'number' ? { threshold: input.threshold } : {})
        })
        const list = res.cuts.slice(0, 60).map((c) => `${c.toFixed(2)}s`).join(', ')
        return { text: `${res.message}${list ? `\nCuts: ${list}` : ''}` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const thumbnail: Tool = {
    name: 'video_thumbnail',
    description:
      'Grab a still FRAME from a source as a JPG saved into the project (FREE ffmpeg) — a poster/cover or a ' +
      'reference still. Returns the image path; reuse it via video_add_clip (kind:image).',
    workspaces: STUDIO,
    destructive: false,
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        source: { type: 'string', description: 'Media file to grab a frame from.' },
        atSec: { type: 'number', description: 'Timestamp to capture, in seconds (default 0).' },
        width: { type: 'number', description: 'Optional output width in px (height auto-scales).' }
      },
      required: ['timelineId', 'source']
    },
    async run(input): Promise<ToolResult> {
      try {
        const res = await video.extractThumbnail(str(input.timelineId), {
          source: str(input.source),
          ...(typeof input.atSec === 'number' ? { atSec: input.atSec } : {}),
          ...(typeof input.width === 'number' ? { width: input.width } : {})
        })
        return { text: res.message, ...(res.dataUrl ? { images: [res.dataUrl] } : {}) }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const view: Tool = {
    name: 'video_view',
    description:
      'LOOK at a video/image — extracts frames and RETURNS THEM AS IMAGES you can see. Use it to know what is on ' +
      'screen before captioning, picking music, judging the hook, or editing — never ask the user what a clip ' +
      'contains, view it yourself. `count` frames spread across it (default 4, max 8).',
    workspaces: STUDIO,
    destructive: false,
    parallelSafe: true,
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Media file to look at (a video render/clip, or an image).' },
        count: { type: 'number', description: 'How many frames to sample across the clip (1–8, default 4).' },
        width: { type: 'number', description: 'Frame width in px (default 480).' }
      },
      required: ['source']
    },
    async run(input): Promise<ToolResult> {
      try {
        const res = await video.sampleFrames({
          source: str(input.source),
          ...(typeof input.count === 'number' ? { count: input.count } : {}),
          ...(typeof input.width === 'number' ? { width: input.width } : {})
        })
        if (res.frames.length === 0) return { text: res.message, isError: true }
        const stamps = res.frames.map((f) => `${f.atSec}s`).join(', ')
        return { text: `${res.message} Frames at: ${stamps}.`, images: res.frames.map((f) => f.dataUrl) }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const probe: Tool = {
    name: 'video_probe',
    description:
      'Inspect a media file (FREE ffprobe): duration, dimensions, fps, codecs, has-audio, size. Use before ' +
      'editing an unknown source to size crops, pick trims, or check for audio.',
    workspaces: STUDIO,
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: { source: { type: 'string', description: 'Media file path or http(s) URL.' } },
      required: ['source']
    },
    async run(input): Promise<ToolResult> {
      try {
        const res = await video.probe({ source: str(input.source) })
        return { text: `${str(input.source)} — ${res.message}`, ...(res.info ? {} : { isError: true }) }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const analyzeReference: Tool = {
    name: 'video_analyze_reference',
    description:
      'Decompose a reference/trending clip into its editing FINGERPRINT (FREE local): aspect/fps/codec, cut rhythm ' +
      '(cuts, avg shot, cuts/min), loudness (LUFS/peak), and with transcribe:true speech pacing + hook line. ' +
      'PERSISTS it for reuse ("edit like reference X"). `source` = a local file (import first) or a direct media ' +
      'URL. Study structure/pacing — never republish the footage.',
    workspaces: STUDIO,
    destructive: false,
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Reference media file path or direct media URL to analyse.' },
        sceneThreshold: { type: 'number', description: 'Scene-change sensitivity 0.05–0.95 (default 0.4).' },
        transcribe: { type: 'boolean', description: 'Also transcribe speech for pacing stats (slower). Default false.' }
      },
      required: ['source']
    },
    async run(input): Promise<ToolResult> {
      try {
        const res = await video.analyzeReference({
          source: str(input.source),
          ...(typeof input.sceneThreshold === 'number' ? { sceneThreshold: input.sceneThreshold } : {}),
          ...(input.transcribe === true ? { transcribe: true } : {})
        })
        return { text: `Fingerprint — ${res.message}${res.savedTo ? `\nSaved: ${res.savedTo}` : ''}\n${JSON.stringify(res.fingerprint)}` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const qcCheck: Tool = {
    name: 'video_qc_check',
    description:
      'QC the last render against short-form/Instagram specs (FREE): aspect matches the timeline, duration ≤ ~90s, ' +
      'has burned captions, has audio, H.264, loudness ≈ -14 LUFS, true peak ≤ -1 dBFS. Pass `referenceSource` to ' +
      'also diff cut rhythm/loudness/duration. Run before delivering; fix failed checks, then re-render.',
    workspaces: STUDIO,
    destructive: false,
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        referenceSource: { type: 'string', description: 'Optional reference media to match the render against.' },
        targetLufs: { type: 'number', description: 'Loudness target in LUFS (default -14).' }
      },
      required: ['timelineId']
    },
    async run(input): Promise<ToolResult> {
      try {
        const res = await video.qcCheck(str(input.timelineId), {
          ...(input.referenceSource ? { referenceSource: str(input.referenceSource) } : {}),
          ...(typeof input.targetLufs === 'number' ? { targetLufs: input.targetLufs } : {})
        })
        const lines = res.checks.map((c) => `${c.pass ? '✓' : '✗'} ${c.name}: ${c.detail}`).join('\n')
        return { text: `${res.ok ? 'QC PASSED' : 'QC FAILED'} — ${res.summary}\n${lines}` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const detectBeats: Tool = {
    name: 'video_detect_beats',
    description:
      'Detect TEMPO (BPM) and the beat grid of an audio/music track (FREE, librosa) so you can CUT ON THE BEAT. ' +
      'Returns BPM + beat timestamps. If librosa is missing it says how to get it.',
    workspaces: STUDIO,
    destructive: false,
    parallelSafe: true,
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: { source: { type: 'string', description: 'Audio or video file to analyse for beats.' } },
      required: ['source']
    },
    async run(input): Promise<ToolResult> {
      try {
        const res = await video.detectBeats({ source: str(input.source) })
        const list = res.beats.slice(0, 80).map((b) => b.toFixed(2)).join(', ')
        return { text: `${res.message}${list ? `\nBeats: ${list}` : ''}` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const download: Tool = {
    name: 'video_download',
    description:
      'Download media from a direct URL into the project (FREE): still IMAGES via direct fetch, video/audio via ' +
      'yt-dlp (real browser UA + retries through 429/503, so most pages are not blocked; login-gated sites via ' +
      'CODEXA_DOWNLOAD_COOKIES env). Use only sources you are authorised to use (uploads, licensed/public-domain, ' +
      'or references for private analysis). ALWAYS pass `timelineId` so the file is stored, recorded in the ' +
      'ledger, and shows in the File dock. Returns the saved path. If yt-dlp is missing it says how to get it.',
    workspaces: STUDIO,
    destructive: false,
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Direct http(s) media URL to download.' },
        timelineId: { type: 'string', description: 'Project to store + record it under (always pass this).' }
      },
      required: ['url']
    },
    async run(input): Promise<ToolResult> {
      try {
        const res = await video.downloadMedia({
          url: str(input.url),
          ...(str(input.timelineId) ? { timelineId: str(input.timelineId) } : {})
        })
        return { text: res.message, ...(res.path ? {} : { isError: true }) }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const listAssets: Tool = {
    name: 'video_assets',
    description:
      'List every file this project gathered or produced — downloads, generated images, voiceovers, frames, ' +
      'uploads, renders — with each one\'s origin. Check it BEFORE fetching/generating, to reuse what you ' +
      'already have.',
    workspaces: STUDIO,
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: { timelineId: { type: 'string' } },
      required: ['timelineId']
    },
    async run(input): Promise<ToolResult> {
      try {
        const items = await video.listAssets(str(input.timelineId))
        if (items.length === 0) return { text: 'No assets recorded for this project yet.' }
        const lines = items.map((a) => {
          const size = typeof a.bytes === 'number' ? ` ${Math.max(1, Math.round(a.bytes / 1024))}KB` : ''
          const dur = typeof a.durationSec === 'number' ? ` ${a.durationSec}s` : ''
          const src = a.sourceUrl ? `\n    from: ${a.sourceUrl}` : ''
          const note = a.note ? `\n    note: ${a.note.slice(0, 100)}` : ''
          return `- [${a.kind}/${a.origin}] ${a.name}${size}${dur}\n    ${a.path}${src}${note}`
        })
        return { text: `${items.length} asset(s) in this project (newest first):\n${lines.join('\n')}` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const importMedia: Tool = {
    name: 'video_import',
    description:
      'Bring LOCAL files into the project: copy into assets, record in the ledger (shows in the File dock), and ' +
      'add to the timeline (video/image as a clip, audio as a music bed). Use for files you saved yourself (e.g. ' +
      'an AI image downloaded in the browser). For an http(s) URL use video_download. Pass ABSOLUTE paths.',
    workspaces: STUDIO,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        sources: { type: 'array', items: { type: 'string' }, description: 'Absolute local file paths to import.' }
      },
      required: ['timelineId', 'sources']
    },
    async run(input): Promise<ToolResult> {
      try {
        const tid = str(input.timelineId)
        const sources = Array.isArray(input.sources) ? input.sources.map((s) => str(s)).filter(Boolean) : []
        if (sources.length === 0) return { text: 'video_import needs at least one absolute file path in `sources`.', isError: true }
        const before = (await video.listAssets(tid)).length
        const timeline = await video.importAsset(tid, sources)
        const added = Math.max(0, (await video.listAssets(tid)).length - before)
        const skipped = sources.length - added
        const tail = skipped > 0 ? ` ${skipped} skipped (unsupported type or unreadable).` : ''
        const total = timeline.video.length + timeline.audio.length
        return { text: `Imported ${added}/${sources.length} file(s) → copied to the project, recorded in the ledger and added to the timeline (${total} clip(s) total).${tail} Use video_assets to see them.` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const listOps: Tool = {
    name: 'video_list_ops',
    description:
      'Browse the EFFECT CATALOG — every op you can stack on a clip: transform/framing, colour grade ' +
      '(lift-gamma-gain, curves, LUTs, white balance), blur/sharpen, stylize (grain, vignette, pixelate, sketch, ' +
      'glitch), keying, time (frame interpolation, fades), and a full audio chain (EQ, compressor, limiter, echo, ' +
      'chorus, flanger, phaser, pitch, tempo, loudness, denoise, declick, declip, silence-trim). Filter by ' +
      '`category`/`query`/`target`; apply with video_apply_op. All free + local.',
    workspaces: STUDIO,
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string', enum: Object.keys(OP_CATEGORY_LABELS), description: 'Narrow to one category.' },
        target: { type: 'string', enum: ['video', 'audio'], description: 'Only video-stream or audio-stream ops.' },
        query: { type: 'string', description: 'Free-text filter over ids, labels and summaries.' },
        detail: { type: 'boolean', description: 'Include each op\u2019s full parameter list (default true when filtered).' }
      }
    },
    async run(input): Promise<ToolResult> {
      const target = input.target === 'video' || input.target === 'audio' ? input.target : undefined
      const category = typeof input.category === 'string' ? input.category : ''
      const q = str(input.query).toLowerCase()
      let groups = opsByCategory(target)
      if (category) groups = groups.filter((g) => g.category === category)
      if (q) {
        groups = groups
          .map((g) => ({ ...g, ops: g.ops.filter((o) => `${o.id} ${o.label} ${o.summary}`.toLowerCase().includes(q)) }))
          .filter((g) => g.ops.length > 0)
      }
      const total = groups.reduce((n, g) => n + g.ops.length, 0)
      if (total === 0) return { text: `No operations match that filter. Call video_list_ops with no arguments to see all ${OP_CATALOG.length}.` }
      // Full parameter detail when the caller narrowed the list; otherwise a
      // compact census so the whole catalog stays cheap to survey.
      const detail = typeof input.detail === 'boolean' ? input.detail : Boolean(category || q || target)
      const lines: string[] = []
      for (const g of groups) {
        lines.push(`\n## ${g.label} (${g.ops.length})`)
        for (const o of g.ops) {
          lines.push(`- ${o.id} [${o.target}${o.cost === 'high' ? ', slow' : ''}] — ${o.summary}`)
          if (detail) {
            for (const p of o.params) {
              const range = p.type === 'number' ? ` (${p.min}..${p.max})` : p.type === 'enum' ? ` (${(p.options ?? []).join('|')})` : ''
              lines.push(`    · ${p.key}: ${p.type}${range} default ${String(p.default)}${p.hint ? ` — ${p.hint}` : ''}`)
            }
          }
        }
      }
      return {
        text:
          `${total} operation(s)${detail ? ' with parameters' : ''}. Apply with ` +
          `video_apply_op(timelineId, clipId, op, params). Stack as many as you like — order matters.${lines.join('\n')}`
      }
    }
  }

  const applyOp: Tool = {
    name: 'video_apply_op',
    description:
      'Apply one catalogued op to a clip, building its EFFECT STACK (e.g. grade+grain+vignette on video, ' +
      'de-hum+compressor+limiter on audio). Ops apply in order added; omitted params use defaults. Discover them ' +
      'with video_list_ops. Returns the effect id (retune with video_update_op, drop with video_remove_op).',
    workspaces: STUDIO,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        clipId: { type: 'string', description: 'A video OR audio clip id (from video_timeline).' },
        op: { type: 'string', description: 'Operation id from video_list_ops, e.g. "levels", "film_grain", "compressor".' },
        params: { type: 'object', description: 'Parameter values; anything omitted uses the op\u2019s default.' }
      },
      required: ['timelineId', 'clipId', 'op']
    },
    async run(input): Promise<ToolResult> {
      try {
        const params = typeof input.params === 'object' && input.params !== null ? (input.params as Record<string, unknown>) : undefined
        const res = video.applyOp(str(input.timelineId), str(input.clipId), str(input.op), params)
        return { text: `Applied ${res.label} (${str(input.op)}) to clip ${str(input.clipId)} — effect id ${res.opId}. Re-render to see it.` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const updateOp: Tool = {
    name: 'video_update_op',
    description:
      'Retune or BYPASS an applied effect in place — change params, or enabled:false to A/B without deleting. ' +
      'Effect ids come from video_timeline.',
    workspaces: STUDIO,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        clipId: { type: 'string' },
        opId: { type: 'string', description: 'The effect id returned by video_apply_op.' },
        params: { type: 'object', description: 'Parameters to change (merged over the current values).' },
        enabled: { type: 'boolean', description: 'false = bypass without removing.' }
      },
      required: ['timelineId', 'clipId', 'opId']
    },
    async run(input): Promise<ToolResult> {
      try {
        video.updateOp(str(input.timelineId), str(input.clipId), str(input.opId), {
          ...(typeof input.params === 'object' && input.params !== null ? { params: input.params as Record<string, unknown> } : {}),
          ...(typeof input.enabled === 'boolean' ? { enabled: input.enabled } : {})
        })
        return { text: `Updated effect ${str(input.opId)} on clip ${str(input.clipId)}. Re-render to apply.` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const removeOp: Tool = {
    name: 'video_remove_op',
    description: 'Remove one effect from a clip by id, or clear the clip\u2019s whole effect stack when opId is omitted.',
    workspaces: STUDIO,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        clipId: { type: 'string' },
        opId: { type: 'string', description: 'Effect id to remove. Omit to clear the whole stack.' }
      },
      required: ['timelineId', 'clipId']
    },
    async run(input): Promise<ToolResult> {
      try {
        const opId = str(input.opId)
        const res = video.removeOp(str(input.timelineId), str(input.clipId), opId || undefined)
        return { text: `${opId ? `Removed effect ${opId}` : 'Cleared the effect stack'} on clip ${str(input.clipId)}. ${res.remaining} effect(s) left.` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const listPatterns: Tool = {
    name: 'video_list_patterns',
    description:
      'List saved editing PATTERNS (fingerprints from video_analyze_reference) with their pacing (cuts/min, avg ' +
      'shot), loudness, and hook. Use it before producing to pick a proven style to emulate.',
    workspaces: STUDIO,
    destructive: false,
    parallelSafe: true,
    inputSchema: { type: 'object', properties: {} },
    async run(): Promise<ToolResult> {
      try {
        const items = await video.listPatterns()
        if (items.length === 0) return { text: 'No saved patterns yet. Analyse a reference with video_analyze_reference to build your library.' }
        const lines = items.map((p) => {
          const bits = [
            p.aspect ?? '',
            typeof p.cutsPerMin === 'number' ? `${p.cutsPerMin} cuts/min` : '',
            typeof p.avgShotSec === 'number' ? `${p.avgShotSec}s/shot` : '',
            typeof p.loudnessLufs === 'number' ? `${p.loudnessLufs} LUFS` : '',
            typeof p.wpm === 'number' ? `${p.wpm} wpm` : ''
          ].filter(Boolean).join(' · ')
          return `- ${p.id}${p.source ? ` (${short(p.source)})` : ''}${bits ? ` — ${bits}` : ''}${p.hook ? `\n    hook: "${p.hook.slice(0, 80)}"` : ''}`
        })
        return { text: `${items.length} saved pattern(s):\n${lines.join('\n')}` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const recallPattern: Tool = {
    name: 'video_recall_pattern',
    description:
      'Recall a saved editing pattern in full by id (from video_list_patterns) or by reference source path/URL. ' +
      'Use for "edit like reference X": load the target pacing/loudness/hook, match it, then verify with ' +
      'video_qc_check(referenceSource).',
    workspaces: STUDIO,
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: { pattern: { type: 'string', description: 'Pattern id or the reference source path/URL.' } },
      required: ['pattern']
    },
    async run(input): Promise<ToolResult> {
      try {
        const res = await video.recallPattern(str(input.pattern))
        if (!res) return { text: `No saved pattern "${str(input.pattern)}". Use video_list_patterns to see ids.`, isError: true }
        return { text: `Pattern ${res.id}:\n${JSON.stringify(res.fingerprint)}` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const syncCutsToBeats: Tool = {
    name: 'video_sync_cuts_to_beats',
    description:
      "Re-time the timeline's video cuts to land ON THE BEAT of the music — detects beats from `source` (or the " +
      'music bed) and distributes clips across the grid. Run after laying clips + a music bed. (Needs librosa; ' +
      'see video_detect_beats.)',
    workspaces: STUDIO,
    destructive: false,
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        source: { type: 'string', description: 'Audio/video to detect beats from (default: the timeline music bed).' }
      },
      required: ['timelineId']
    },
    async run(input): Promise<ToolResult> {
      try {
        const res = await video.syncCutsToBeats(str(input.timelineId), {
          ...(typeof input.source === 'string' && input.source.trim() ? { source: input.source.trim() } : {})
        })
        return { text: res.message }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const autoProduce: Tool = {
    name: 'video_auto_produce',
    description:
      'ONE-CALL assembly line → a finished, QC\u2019d reel (all free/local): creates a timeline, lays clips ' +
      '(images held `perClipSec`), optional FREE-TTS voiceover from `voiceoverText`, burns `captions`, adds a ' +
      '`musicSource` bed (optionally beat-synced), polishes audio (normalize + duck), then renders + QCs. Use for ' +
      'a fast first cut, then refine with the granular tools. Returns the new timeline id + render/QC.',
    workspaces: STUDIO,
    destructive: false,
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        aspect: { type: 'string', enum: ['9:16', '16:9', '1:1', '4:5'] },
        sources: { type: 'array', items: { type: 'string' }, description: 'Ordered visual assets (image/video paths or URLs).' },
        perClipSec: { type: 'number', description: 'Seconds to hold each image (default 3).' },
        voiceoverText: { type: 'string', description: 'Narration script → free local TTS.' },
        captions: {
          type: 'array',
          description: 'Burned caption cues.',
          items: {
            type: 'object',
            properties: { text: { type: 'string' }, startSec: { type: 'number' }, endSec: { type: 'number' } },
            required: ['text']
          }
        },
        musicSource: { type: 'string', description: 'Music bed audio path/URL.' },
        syncToBeats: { type: 'boolean', description: 'Cut the visuals to the music beat.' },
        normalizeAudio: { type: 'boolean', description: 'Loudness-normalize the mix (default true).' },
        render: { type: 'boolean', description: 'Render at the end (default true).' }
      },
      required: ['sources']
    },
    async run(input): Promise<ToolResult> {
      try {
        const sources = Array.isArray(input.sources) ? input.sources.filter((s): s is string => typeof s === 'string') : []
        const rawCaps = Array.isArray(input.captions) ? input.captions : []
        const captions = rawCaps.flatMap((c) => {
          if (!c || typeof c !== 'object') return []
          const o = c as Record<string, unknown>
          const text = str(o.text)
          if (!text) return []
          return [{
            text,
            ...(typeof o.startSec === 'number' ? { startSec: o.startSec } : {}),
            ...(typeof o.endSec === 'number' ? { endSec: o.endSec } : {})
          }]
        })
        const res = await video.autoProduce({
          sources,
          ...(typeof input.title === 'string' ? { title: input.title } : {}),
          ...(isAspect(input.aspect) ? { aspect: input.aspect } : {}),
          ...(typeof input.perClipSec === 'number' ? { perClipSec: input.perClipSec } : {}),
          ...(typeof input.voiceoverText === 'string' ? { voiceoverText: input.voiceoverText } : {}),
          ...(captions.length ? { captions } : {}),
          ...(typeof input.musicSource === 'string' ? { musicSource: input.musicSource } : {}),
          ...(typeof input.syncToBeats === 'boolean' ? { syncToBeats: input.syncToBeats } : {}),
          ...(typeof input.normalizeAudio === 'boolean' ? { normalizeAudio: input.normalizeAudio } : {}),
          ...(typeof input.render === 'boolean' ? { render: input.render } : {})
        })
        return { text: `${res.message}\nTimeline id: ${res.timelineId}` }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const generateImage: Tool = {
    name: 'video_generate_image',
    description:
      'LAST-RESORT image maker: a local FREE sd-turbo model on CPU — LOW QUALITY (soft, warped faces/hands/text) ' +
      'and must NEVER depict a real event/person/place (that FABRICATES a scene). Try first: (1) video_download a ' +
      'REAL authorised photo/clip; (2) make a better image in the browser with ChatGPT/Gemini/Imagen then ' +
      'video_download or video_import it. Fall back here ONLY for an ABSTRACT background/texture/shape. video_view ' +
      'the result and redo if broken. If diffusers is missing it says how to enable it.',
    workspaces: STUDIO,
    destructive: false,
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        prompt: { type: 'string' },
        negativePrompt: { type: 'string', description: 'What to avoid in the image.' },
        width: { type: 'number', description: 'px, multiple of 8 (default 512).' },
        height: { type: 'number', description: 'px, multiple of 8 (default 512).' },
        steps: { type: 'number', description: 'Denoising steps (sd-turbo: 1–4).' },
        seed: { type: 'number', description: 'Seed for a repeatable image.' },
        model: { type: 'string', description: 'diffusers model id (default stabilityai/sd-turbo).' }
      },
      required: ['timelineId', 'prompt']
    },
    async run(input): Promise<ToolResult> {
      try {
        const res = await video.generateImage(str(input.timelineId), {
          prompt: str(input.prompt),
          ...(typeof input.negativePrompt === 'string' ? { negativePrompt: input.negativePrompt } : {}),
          ...(typeof input.width === 'number' ? { width: input.width } : {}),
          ...(typeof input.height === 'number' ? { height: input.height } : {}),
          ...(typeof input.steps === 'number' ? { steps: input.steps } : {}),
          ...(typeof input.seed === 'number' ? { seed: input.seed } : {}),
          ...(typeof input.model === 'string' ? { model: input.model } : {})
        })
        return { text: res.message, ...(res.dataUrl ? { images: [res.dataUrl] } : {}), ...(res.path ? {} : { isError: true }) }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const generateSvg: Tool = {
    name: 'video_generate_svg',
    description:
      'Design a scene by writing SVG MARKUP, rasterized to a crisp PNG (FREE local, HIGH quality) — diagrams, ' +
      'titled layouts, icon compositions, cards, lower-thirds, badges; far better than the local image model. YOU ' +
      'author the SVG (shapes, paths, gradients, glow/blur filters, text in a bundled font like "DejaVu Sans"). ' +
      'Defaults 1080x1920 (9:16); pass width/height for other aspects. IMPORTANT: the PNG is a STILL — it has NO ' +
      'motion on its own. Give every SVG scene motion on the timeline: video_style_clip Ken Burns pan/zoom, a ' +
      'video_transition in/out, and animated video_add_text / video_add_image_overlay elements over it. Use via ' +
      'video_add_clip (kind:image) for a full scene or video_add_image_overlay for a badge/PiP. Emoji: render as ' +
      'its own small SVG/PNG overlay. Iterate with video_view; design ORIGINAL layouts and vary them per reel.',
    workspaces: STUDIO,
    destructive: false,
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        svg: { type: 'string', description: 'SVG markup (use viewBox "0 0 <w> <h>"; a sized <svg> root is ensured).' },
        width: { type: 'number', description: 'Output width in px (default 1080).' },
        height: { type: 'number', description: 'Output height in px (default 1920, i.e. 9:16).' }
      },
      required: ['timelineId', 'svg']
    },
    async run(input): Promise<ToolResult> {
      try {
        const res = await video.generateSvg(str(input.timelineId), {
          svg: str(input.svg),
          ...(typeof input.width === 'number' ? { width: input.width } : {}),
          ...(typeof input.height === 'number' ? { height: input.height } : {})
        })
        return { text: res.message, ...(res.dataUrl ? { images: [res.dataUrl] } : {}), ...(res.path ? {} : { isError: true }) }
      } catch (err) {
        return fail(err)
      }
    }
  }

  const render: Tool = {
    name: 'video_render',
    description:
      'Render the timeline to a video FILE with ffmpeg (mp4 default). Returns the output path or a clear error ' +
      '(e.g. ffmpeg missing). Can take a while for long videos.',
    workspaces: STUDIO,
    destructive: false,
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        format: { type: 'string', enum: ['mp4', 'mov', 'webm'], description: 'Container/codec (default mp4).' }
      },
      required: ['timelineId']
    },
    async run(input): Promise<ToolResult> {
      const res = await video.render(str(input.timelineId), isFormat(input.format) ? { format: input.format } : undefined)
      return { text: res.message, ...(res.ok ? {} : { isError: true }) }
    }
  }

  const exportVideo: Tool = {
    name: 'video_export',
    description:
      'Render and save the finished video to a destination path (or return the rendered path if none). Use to ' +
      'finalize for hand-off/publish. Approval-gated when writing to a path you specify.',
    workspaces: STUDIO,
    destructive: true,
    longRunning: true,
    approvalReason: (input) => {
      const dest = typeof input.destPath === 'string' ? input.destPath.trim() : ''
      return dest ? `Render and save the finished video to "${dest}".` : 'Render the finished video with ffmpeg.'
    },
    inputSchema: {
      type: 'object',
      properties: {
        timelineId: { type: 'string' },
        format: { type: 'string', enum: ['mp4', 'mov', 'webm'] },
        destPath: { type: 'string', description: 'Absolute destination path for the finished file.' }
      },
      required: ['timelineId']
    },
    async run(input): Promise<ToolResult> {
      const res = await video.export(str(input.timelineId), {
        ...(isFormat(input.format) ? { format: input.format } : {}),
        ...(typeof input.destPath === 'string' && input.destPath.trim() ? { destPath: input.destPath.trim() } : {})
      })
      return { text: res.message, ...(res.ok ? {} : { isError: true }) }
    }
  }

  return [
    createTimeline,
    listTimelines,
    showTimeline,
    addClip,
    trimClip,
    splitClip,
    transition,
    subtitle,
    removeCaption,
    updateCaption,
    addTextOverlay,
    addImageOverlay,
    updateOverlay,
    removeOverlay,
    voiceover,
    music,
    moveClip,
    removeClip,
    speed,
    reverse,
    styleClip,
    audioCleanup,
    findSilence,
    sceneDetect,
    thumbnail,
    view,
    probe,
    analyzeReference,
    qcCheck,
    detectBeats,
    download,
    listAssets,
    importMedia,
    autoCaptions,
    listOps,
    applyOp,
    updateOp,
    removeOp,
    listPatterns,
    recallPattern,
    syncCutsToBeats,
    autoProduce,
    generateImage,
    generateSvg,
    render,
    exportVideo
  ]
}

// ── helpers ───────────────────────────────────────────────────────────────
function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}
function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0
}
function fail(err: unknown): ToolResult {
  return { text: err instanceof Error ? err.message : String(err), isError: true }
}
function isAspect(v: unknown): v is AspectRatio {
  return v === '9:16' || v === '16:9' || v === '1:1' || v === '4:5'
}
function isTransition(v: unknown): v is TransitionKind {
  return v === 'cut' || v === 'fade' || v === 'dissolve' || v === 'slide' || v === 'zoom'
}
function isSubStyle(v: unknown): v is 'caption' | 'title' | 'lower-third' {
  return v === 'caption' || v === 'title' || v === 'lower-third'
}
function isFormat(v: unknown): v is RenderFormat {
  return v === 'mp4' || v === 'mov' || v === 'webm'
}
const ANCHORS = ['top-left', 'top', 'top-right', 'left', 'center', 'right', 'bottom-left', 'bottom', 'bottom-right'] as const
const ANIMS = ['none', 'fade', 'slide-left', 'slide-right', 'slide-up', 'slide-down'] as const
function isAnchor(v: unknown): v is OverlayAnchor {
  return typeof v === 'string' && (ANCHORS as readonly string[]).includes(v)
}
function isAnim(v: unknown): v is OverlayAnimation {
  return typeof v === 'string' && (ANIMS as readonly string[]).includes(v)
}

/** A readable, agent-facing description of a timeline's current state. */
function describeTimeline(t: Timeline): string {
  const lines: string[] = [
    `Timeline ${t.id} — "${t.title}" [${t.aspect} · ${ASPECT_PLATFORMS[t.aspect]} · ${t.fps}fps] · ${timelineDuration(t)}s`
  ]
  if (t.video.length) {
    lines.push('Video:')
    for (const c of [...t.video].sort((a, b) => a.start - b.start)) {
      const tr = c.transition ? ` ${c.transition.kind}(${c.transition.duration}s)→` : ''
      lines.push(`  ${c.id} [L${c.layer}] ${tr}${c.kind} ${c.start}s..${round1(c.start + c.duration)}s  ${short(c.source)}${c.label ? `  “${c.label}”` : ''}`)
      const fx = fxLine(c.effects)
      if (fx) lines.push(fx)
    }
  }
  if (t.audio.length) {
    lines.push('Audio:')
    for (const a of t.audio) {
      lines.push(`  ${a.id} ${a.role} @${a.start}s ${typeof a.gainDb === 'number' ? `${a.gainDb}dB ` : ''}${short(a.source)}`)
      const fx = fxLine(a.effects)
      if (fx) lines.push(fx)
    }
  }
  if (t.subtitles.length) {
    lines.push('Captions:')
    for (const s of t.subtitles) lines.push(`  ${s.id} [${s.style ?? 'caption'}] ${s.start}s–${s.end}s: ${s.text.slice(0, 60)}`)
  }
  if (t.overlays && t.overlays.length) {
    lines.push('Overlays:')
    for (const o of t.overlays) {
      const anim = o.animation && o.animation !== 'none' ? ` ${o.animation}` : ''
      const body = o.kind === 'text' ? `"${(o.text ?? '').slice(0, 40)}"` : short(o.source ?? '')
      lines.push(`  ${o.id} [${o.kind}] ${o.start}s–${o.end}s @(${o.x},${o.y}${o.anchor ? ` ${o.anchor}` : ''})${anim}: ${body}`)
    }
  }
  if (t.lastRender) lines.push(`Last render: ${t.lastRender.path} (${t.lastRender.format})`)
  if (!t.video.length && !t.audio.length) lines.push('(empty — add clips with video_add_clip)')
  return lines.join('\n')
}
/** Render a clip's effect stack for `video_timeline`, so the agent can target ids. */
function fxLine(effects: import('@shared/studio/ops').OpInstance[] | undefined): string | null {
  if (!effects || effects.length === 0) return null
  const parts = effects.map((f) => `${f.op}${f.enabled === false ? '(bypassed)' : ''}:${f.id}`)
  return `      fx: ${parts.join(', ')}`
}
function short(p: string): string {
  return p.length > 48 ? `…${p.slice(-46)}` : p
}
function round1(n: number): number {
  return Math.round(n * 10) / 10
}
