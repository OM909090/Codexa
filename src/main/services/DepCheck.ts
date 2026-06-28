import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface DepResult {
  name: string
  present: boolean
  required: boolean
  purpose: string
}

/** Binary dependency manifest */
const DEPS: Array<{ name: string; required: boolean; purpose: string }> = [
  // Desktop automation
  { name: 'scrot',      required: false, purpose: 'Screenshot capture (X11)' },
  { name: 'xdotool',   required: false, purpose: 'Desktop click/type automation (X11)' },
  { name: 'wmctrl',    required: false, purpose: 'Window management (X11)' },
  { name: 'xclip',     required: false, purpose: 'Clipboard read/write (X11)' },
  // Wayland alternatives
  { name: 'grim',      required: false, purpose: 'Screenshot capture (Wayland)' },
  { name: 'ydotool',   required: false, purpose: 'Desktop automation (Wayland)' },
  { name: 'wl-copy',   required: false, purpose: 'Clipboard write (Wayland)' },
  { name: 'wl-paste',  required: false, purpose: 'Clipboard read (Wayland)' },
  // Notifications & audio
  { name: 'notify-send', required: false, purpose: 'Desktop notifications' },
  { name: 'pactl',     required: false, purpose: 'Volume control (PulseAudio)' },
  { name: 'wpctl',     required: false, purpose: 'Volume control (PipeWire)' },
  // Media tools
  { name: 'ffmpeg',    required: false, purpose: 'Video/audio processing' },
  { name: 'ffprobe',   required: false, purpose: 'Media file inspection' },
  // Voice (Python servers — checked at runtime, not binary deps)
  // tts_server.py uses Kokoro; stt_server.py uses faster-whisper
  // Git
  { name: 'git',       required: true,  purpose: 'Git version control' },
]

async function checkBin(name: string): Promise<boolean> {
  try {
    await execFileAsync('which', [name], { timeout: 3_000 })
    return true
  } catch {
    return false
  }
}

export async function runDepCheck(): Promise<DepResult[]> {
  const results = await Promise.all(
    DEPS.map(async (dep) => ({
      name: dep.name,
      present: await checkBin(dep.name),
      required: dep.required,
      purpose: dep.purpose
    }))
  )
  return results
}

export function formatDepReport(results: DepResult[]): string {
  const missing   = results.filter((r) => !r.present)
  const present   = results.filter((r) => r.present)
  const required  = missing.filter((r) => r.required)

  const lines: string[] = ['=== Dependency Check ===']
  if (required.length > 0) {
    lines.push('\n⛔ Required (missing):')
    required.forEach((r) => lines.push(`  - ${r.name}: ${r.purpose}`))
  }
  if (missing.length > 0) {
    lines.push('\n⚠️  Optional (missing — some tools will be unavailable):')
    missing.filter((r) => !r.required).forEach((r) => lines.push(`  - ${r.name}: ${r.purpose}`))
  }
  if (present.length > 0) {
    lines.push('\n✅ Present:')
    present.forEach((r) => lines.push(`  + ${r.name}`))
  }
  return lines.join('\n')
}
