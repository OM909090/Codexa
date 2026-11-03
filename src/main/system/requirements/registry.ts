import { systemPythonCandidates } from '../../core/paths'
import type { Requirement } from './types'

/**
 * The declarative requirement registry.
 *
 * {@link buildRegistry} returns only the entries that apply to the given
 * platform, with platform-appropriate install hints. It is PURE (no I/O), so it
 * is trivially unit-testable and safe to call anywhere. The service pairs each
 * entry with a detector to produce the live report.
 */

const POSIX: NodeJS.Platform[] = ['linux', 'darwin']
const ALL: NodeJS.Platform[] = ['linux', 'darwin', 'win32']

/** Build the requirement set relevant to `platform`. */
export function buildRegistry(platform: NodeJS.Platform): Requirement[] {
  const isWin = platform === 'win32'

  const reqs: Requirement[] = [
    {
      id: 'python',
      label: 'Python 3',
      features: ['voice', 'recall'],
      kind: 'binary',
      probes: systemPythonCandidates(),
      optional: false, // voice + local recall cannot run without it
      platforms: ALL,
      installHint: isWin
        ? 'Install Python 3 from python.org (or `winget install Python.Python.3.12`), then re-run setup.'
        : 'Install Python 3 (Linux: `sudo apt install python3`, macOS: `brew install python`).'
    },
    {
      id: 'voice-venv',
      label: 'Voice runtime (local Python environment)',
      features: ['voice'],
      kind: 'venvPython',
      probes: [],
      optional: false, // no local TTS/STT without the provisioned venv
      platforms: ALL,
      installHint: 'Run the in-app Voice setup to create the local Python environment and models.'
    },
    {
      // Decodes voice notes (ogg/opus/m4a from Telegram/WhatsApp, uploaded
      // audio) into the 16 kHz WAV Whisper reads. Optional: the app's own mic
      // capture is already 16 kHz PCM and never spawns it. (It used to gate the
      // retired Content Studio's video rendering, which is why it was required.)
      id: 'ffmpeg',
      label: 'ffmpeg (voice-note decoding)',
      features: ['voice'],
      kind: 'binary',
      probes: ['ffmpeg'],
      optional: true,
      platforms: ALL,
      installHint: isWin
        ? 'Bundled with Codexa; if reported missing, install ffmpeg and add it to PATH to transcribe voice notes.'
        : 'Install ffmpeg to transcribe voice notes (Linux: `sudo apt install ffmpeg`, macOS: `brew install ffmpeg`).'
    },
    {
      id: 'container-runtime',
      label: 'Docker or Podman (local web-search + extraction engines)',
      features: ['search'],
      kind: 'containerRuntime',
      probes: ['docker', 'podman'],
      optional: true, // web search falls back to the configured hosted endpoint
      platforms: ALL,
      installHint: isWin
        ? 'Install Docker Desktop for private local search (SearXNG) + extraction (Crawl4AI); otherwise web search uses the configured hosted endpoint and extracts fall back to direct fetch.'
        : 'Install Podman or Docker for private local search (SearXNG) + extraction (Crawl4AI); otherwise web search uses the configured hosted endpoint and extracts fall back to direct fetch.'
    },
    {
      id: 'git',
      label: 'Git',
      features: ['marketplace'],
      kind: 'binary',
      probes: ['git'],
      optional: true, // only affects installing skills FROM git repositories
      platforms: ALL,
      installHint: isWin
        ? 'Install Git for Windows (git-scm.com) to install skills from repositories.'
        : 'Install git to install skills from repositories.'
    },
    {
      id: 'node',
      label: 'Node.js (npm-based MCP servers)',
      features: ['marketplace'],
      kind: 'binary',
      probes: ['node'],
      optional: true, // only affects running npm/npx MCP servers
      platforms: ALL,
      installHint: 'Install Node.js (nodejs.org) to run npm-based MCP servers.'
    }
  ]

  if (isWin) {
    reqs.push(
      {
        id: 'terminal-shell',
        label: 'PowerShell',
        features: ['terminal'],
        kind: 'binary',
        probes: ['powershell', 'pwsh'],
        optional: true, // Windows PowerShell ships with the OS; cmd.exe backstops it
        platforms: ['win32'],
        installHint: 'PowerShell ships with Windows; no action needed.'
      },
      {
        id: 'cua-driver',
        label: 'Desktop control driver',
        features: ['desktop'],
        kind: 'binary',
        probes: ['cua-driver'],
        optional: true, // background driver; the in-process foreground backend is primary
        platforms: ['win32'],
        installHint: 'Bundled with Codexa; used for background desktop control when present.'
      }
    )
  } else {
    reqs.push(
      {
        id: 'xdotool',
        label: 'xdotool (keyboard/mouse control)',
        features: ['desktop'],
        kind: 'binary',
        probes: ['xdotool'],
        optional: false, // no synthetic input without it on X11
        platforms: POSIX,
        installHint: 'Install xdotool (Linux: `sudo apt install xdotool`).'
      },
      {
        id: 'wmctrl',
        label: 'wmctrl (window management)',
        features: ['desktop'],
        kind: 'binary',
        probes: ['wmctrl'],
        optional: true, // window listing/focus degrades; input still works
        platforms: POSIX,
        installHint: 'Install wmctrl (Linux: `sudo apt install wmctrl`).'
      },
      {
        id: 'imagemagick-import',
        label: 'ImageMagick (screenshots)',
        features: ['desktop'],
        kind: 'binary',
        probes: ['import'],
        optional: true, // screenshots degrade; control still works
        platforms: POSIX,
        installHint: 'Install ImageMagick (Linux: `sudo apt install imagemagick`).'
      }
    )
  }

  return reqs.filter((r) => r.platforms.includes(platform))
}
