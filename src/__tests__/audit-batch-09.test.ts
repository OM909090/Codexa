import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const REPO = resolve(__dirname, '../..')

function readRepo(rel: string): string {
  return readFileSync(join(REPO, rel), 'utf8')
}

describe('Audit Batch 09 (BUG-285..BUG-350): Native Bridges, MCP, Kaggle, Scripts, CI & Packaging', () => {
  // ── BUG-285, 286, 288, 289, 294..297, 307..309, 311..313, 319, 320: Go WhatsApp Bridge ──
  describe('Go WhatsApp Bridge (resources/whatsapp-mcp/whatsapp-bridge/main.go)', () => {
    const goSrc = readRepo('resources/whatsapp-mcp/whatsapp-bridge/main.go')

    it('BUG-285/289: requires constant-time Bearer token auth and validates Host/Origin headers', () => {
      expect(goSrc).toContain('subtle.ConstantTimeCompare')
      expect(goSrc).toContain('WA_BRIDGE_TOKEN')
      expect(goSrc).toContain('isAllowedLoopbackHost')
      expect(goSrc).toContain('Origin')
    })

    it('BUG-286/288: enforces media allowlist in send and path-traversal guard in downloadMedia', () => {
      expect(goSrc).toContain('isAllowedMediaPath')
      expect(goSrc).toContain('WA_ALLOWED_MEDIA_DIRS')
      expect(goSrc).toContain('filepath.Rel')
    })

    it('BUG-294..297/307..309/311..313/319/320: enforces HTTP limits/timeouts, 0700/0600 perms, crypto/rand, stderr logging & port bounds', () => {
      expect(goSrc).toContain('http.MaxBytesReader')
      expect(goSrc).toContain('ReadHeaderTimeout')
      expect(goSrc).toContain('IdleTimeout')
      expect(goSrc).toContain('0700')
      expect(goSrc).toContain('0600')
      expect(goSrc).toContain('crypto/rand')
      expect(goSrc).toContain('WA_STORE_DIR')
      expect(goSrc).toContain('os.Stderr')
      expect(goSrc).toContain('65535')
    })
  })

  // ── BUG-298..304, 314..317, 321..322: Python WhatsApp MCP Server & audio.py ──
  describe('Python WhatsApp MCP Server (whatsapp.py & audio.py)', () => {
    it('BUG-298..304/314..317/321: whatsapp.py avoids stdout corruption, clamps pagination, escapes LIKE, parses timestamps & uses Bearer session', () => {
      const pyScript = `
import json, sys, types, os, tempfile, sqlite3, io, contextlib

# Stub requests so we can import whatsapp.py without third-party packages installed
req_mod = types.ModuleType("requests")
class _FakeSession:
    def __init__(self):
        self.headers = {}
    def post(self, *a, **k):
        raise RuntimeError("offline")
req_mod.Session = _FakeSession
req_mod.RequestException = Exception
sys.modules["requests"] = req_mod

sys.path.insert(0, os.path.join(${JSON.stringify(REPO)}, "resources/whatsapp-mcp/whatsapp-mcp-server"))
import whatsapp

# 1. Pagination clamping
assert whatsapp._clamp_pagination(-5, -10) == (1, 0)
assert whatsapp._clamp_pagination(9999, 2) == (200, 2)

# 2. LIKE escaping
assert whatsapp._escape_like("100%_test\\\\x") == "100\\\\%\\\\_test\\\\\\\\x"

# 3. Resilient timestamp parsing (None, Z, Go monotonic m=+...)
assert whatsapp._parse_timestamp(None) is None
assert whatsapp._parse_timestamp_or_epoch(None).year == 1970
t_z = whatsapp._parse_timestamp("2026-01-02T03:04:05Z")
assert t_z is not None and t_z.year == 2026 and t_z.month == 1
t_go = whatsapp._parse_timestamp("2026-01-02 03:04:05.123456 +0000 UTC m=+12.345678")
assert t_go is not None and t_go.year == 2026 and t_go.day == 2

# 4. Shared requests.Session & Bearer token helper
assert isinstance(whatsapp._HTTP_SESSION, _FakeSession)
os.environ["WA_BRIDGE_TOKEN"] = "tok-123"
hdrs = whatsapp._bridge_headers()
assert hdrs.get("Authorization") == "Bearer tok-123"

# 5. Zero stdout emission on DB error and consistent str return type
whatsapp.MESSAGES_DB_PATH = "/nonexistent/codexa-missing-dir/messages.db"
buf_out = io.StringIO()
with contextlib.redirect_stdout(buf_out):
    res = whatsapp.list_messages(limit=-5, page=-2)
assert buf_out.getvalue() == "", f"unexpected stdout: {buf_out.getvalue()!r}"
assert isinstance(res, str)

print(json.dumps({"ok": True}))
`
      const out = execFileSync('python3', ['-c', pyScript], { encoding: 'utf8' })
      expect(JSON.parse(out.trim())).toEqual({ ok: true })
    })

    it('BUG-302/322: audio.py enforces subprocess timeout, distinct errors, and temp-file cleanup', () => {
      const pyScript = `
import json, sys, os, subprocess, tempfile

sys.path.insert(0, os.path.join(${JSON.stringify(REPO)}, "resources/whatsapp-mcp/whatsapp-mcp-server"))
import audio

# Missing ffmpeg binary raises clear FileNotFoundError/RuntimeError message when input exists
fd_in, input_wav = tempfile.mkstemp(prefix="codexa_audio_in_", suffix=".wav")
os.close(fd_in)
orig_run = subprocess.run
captured_kwargs = {}
def fake_run_missing(*args, **kwargs):
    captured_kwargs.update(kwargs)
    raise FileNotFoundError("ffmpeg")

subprocess.run = fake_run_missing
try:
    try:
        audio.convert_to_opus_ogg(input_wav)
        assert False, "expected error"
    except RuntimeError as e:
        assert "ffmpeg" in str(e).lower()
    assert captured_kwargs.get("timeout", 0) > 0
finally:
    subprocess.run = orig_run
    audio.cleanup_temp_file(input_wav)

# Cleanup helper removes temporary files safely
fd, tmp_path = tempfile.mkstemp(prefix="codexa_audio_test_")
os.close(fd)
assert os.path.exists(tmp_path)
audio.cleanup_temp_file(tmp_path)
assert not os.path.exists(tmp_path)

print(json.dumps({"ok": True}))
`
      const out = execFileSync('python3', ['-c', pyScript], { encoding: 'utf8' })
      expect(JSON.parse(out.trim())).toEqual({ ok: true })
    })
  })

  // ── BUG-287, 305, 306, 310, 318, 323: Remotion MCP Server ──────────────────
  describe('Remotion MCP Server (resources/remotion-mcp/server.mjs)', () => {
    it('BUG-287/305/306/310/318/323: blocks SSRF/private IPs, caps scenes & captions, strips CSS url() injection', async () => {
      const mod = (await import(
        /* @vite-ignore */ join(REPO, 'resources/remotion-mcp/server.mjs')
      )) as {
        isPrivateIp: (ip: string) => boolean
        validatePublicMediaUrl: (url: string) => Promise<{ ok: boolean; reason?: string }>
        normalizeSpec: (spec: Record<string, unknown>) => {
          scenes: Array<{ bg?: string; accent?: string }>
          captions: Array<{ start: number; end: number }>
        }
      }

      expect(mod.isPrivateIp('127.0.0.1')).toBe(true)
      expect(mod.isPrivateIp('169.254.169.254')).toBe(true)
      expect(mod.isPrivateIp('10.0.0.1')).toBe(true)
      expect(mod.isPrivateIp('::1')).toBe(true)
      expect(mod.isPrivateIp('8.8.8.8')).toBe(false)

      expect((await mod.validatePublicMediaUrl('http://127.0.0.1/secret.png')).ok).toBe(false)
      expect((await mod.validatePublicMediaUrl('http://169.254.169.254/latest/meta-data')).ok).toBe(
        false
      )
      expect((await mod.validatePublicMediaUrl('http://localhost:3000/a.png')).ok).toBe(false)
      expect((await mod.validatePublicMediaUrl('file:///etc/passwd')).ok).toBe(false)

      // normalizeSpec caps scenes (<=30), captions (<=1000), enforces end>=start, strips url(...)
      const manyScenes = Array.from({ length: 45 }, (_, i) => ({
        title: `Scene ${i}`,
        bg: 'url(http://169.254.169.254/leak)',
        accent: 'expression(alert(1))',
        durationSec: 2
      }))
      const manyCaptions = Array.from({ length: 1200 }, (_, i) => ({
        text: `Cap ${i}`,
        start: 10,
        end: 5 // reversed end < start
      }))
      const spec = mod.normalizeSpec({
        title: 'Test Reel',
        scenes: manyScenes,
        captions: manyCaptions
      })
      expect(spec.scenes.length).toBeLessThanOrEqual(30)
      expect(spec.captions.length).toBeLessThanOrEqual(1000)
      for (const s of spec.scenes) {
        expect(String(s.bg)).not.toContain('url(')
        expect(String(s.accent)).not.toContain('expression(')
      }
      for (const c of spec.captions) {
        expect(c.end).toBeGreaterThanOrEqual(c.start)
      }
    })
  })

  // ── BUG-290..293, 324..326: Kaggle Chatterbox Server & Scripts ─────────────
  describe('Kaggle Chatterbox Server & Helper Scripts', () => {
    it('BUG-290..293/324: kaggle/chatterbox_server.py redacts auth token, serializes state/device, guards paths & b64 size', () => {
      const pySrc = readRepo('kaggle/chatterbox_server.py')
      expect(pySrc).not.toMatch(/print\([^)]*AUTH_TOKEN\)/)
      expect(pySrc).toContain('fingerprint=')
      expect(pySrc).toContain('_state_lock')
      expect(pySrc).toContain('_device_locks')
      expect(pySrc).toContain('is_relative_to')
      expect(pySrc).toContain('MAX_VOICE_B64_CHARS')
      expect(pySrc).toContain('MAX_TRANSCRIBE_B64_CHARS')
      expect(pySrc).not.toContain('"Connection": "keep-alive"')
      expect(pySrc).toContain('127.0.0.1')
    })

    it('BUG-325/326: shell & node scripts use strict mode, loopback defaults, and private temp dirs', () => {
      const shScripts = [
        'scripts/codexa-services.sh',
        'scripts/verify-app-pairing.sh',
        'scripts/verify-app-pairs-e2e.sh',
        'scripts/verify-gateway-from-emulator.sh'
      ]
      for (const rel of shScripts) {
        const txt = readRepo(rel)
        expect(txt).toContain('set -euo pipefail')
      }

      const liveGw = readRepo('scripts/live-gateway.ts')
      expect(liveGw).toContain('127.0.0.1')

      const repro = readRepo('scripts/gateway-double-start-repro.mjs')
      expect(repro).toContain('127.0.0.1')
      const probe = readRepo('scripts/gateway-mechanism-probe.mjs')
      expect(probe).toContain('127.0.0.1')
      const e2e = readRepo('scripts/code-editor-e2e.mjs')
      expect(e2e).toContain('tmpdir')
      const pairSh = readRepo('scripts/verify-app-pairing.sh')
      expect(pairSh).toContain('mktemp -d')
      const e2eSh = readRepo('scripts/verify-app-pairs-e2e.sh')
      expect(e2eSh).toContain('mktemp -d')
      const emuSh = readRepo('scripts/verify-gateway-from-emulator.sh')
      expect(emuSh).toContain('mktemp -d')
    })
  })

  // ── BUG-327..BUG-350: CI, Packaging, Icon, ESLint & Dependencies ───────────
  describe('BUG-327..BUG-350: CI, Packaging, Icon, ESLint & Dependencies', () => {
    it('BUG-327/341: resources/icon.png exists and is a valid 512x512 PNG', () => {
      const iconPath = join(REPO, 'resources/icon.png')
      expect(existsSync(iconPath)).toBe(true)
      const buf = readFileSync(iconPath)
      // PNG signature: 89 50 4E 47 0D 0A 1A 0A
      expect(buf.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      // IHDR width & height at bytes 16..24
      expect(buf.readUInt32BE(16)).toBe(512)
      expect(buf.readUInt32BE(20)).toBe(512)
    })

    it('BUG-328..335/343/345: GitHub workflow removes orphan webserver job, checks macOS, enforces lint & manifest parity', () => {
      const wf = readRepo('.github/workflows/build.yml')
      expect(wf).not.toMatch(/^\s*webserver:\s*$/m)
      expect(wf).toContain('macos-latest')
      expect(wf).toContain('--max-warnings 510')
      expect(wf).toContain('FileTransferService.ts')
      expect(wf).toContain('FileViewer.ts')
      expect(wf).toContain('latest-linux.yml')
    })

    it('BUG-336..342/344/346..350: electron-builder.yml, package.json, vite.config.ts & eslint.config.mjs are hardened', () => {
      const eb = readRepo('electron-builder.yml')
      expect(eb).toContain('icon: resources/icon.png')
      expect(eb).toContain('!whatsapp-bridge/whatsapp-bridge.exe')
      expect(eb).not.toContain('om.prakash@example.com')

      const pkg = JSON.parse(readRepo('package.json'))
      expect(pkg.scripts.dev).not.toContain('0.0.0.0')
      expect(pkg.dependencies?.['@agent-sh/computer-use-linux']).toBeUndefined()
      expect(pkg.optionalDependencies?.['@agent-sh/computer-use-linux']).toBeTruthy()
      expect(pkg.overrides?.undici).toBeTruthy()

      const viteCfg = readRepo('vite.config.ts')
      expect(viteCfg).toContain('127.0.0.1')

      expect(existsSync(join(REPO, 'eslint.config.mjs'))).toBe(true)
      expect(existsSync(join(REPO, 'eslint.config.js'))).toBe(false)
      const eslintCfg = readRepo('eslint.config.mjs')
      expect(eslintCfg).toContain("'react-hooks/exhaustive-deps': 'error'")
      expect(eslintCfg).toContain('scripts/**/*.mjs')
    })
  })
})
