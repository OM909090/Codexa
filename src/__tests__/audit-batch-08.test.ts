import { describe, it, expect, vi, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

import {
  sanitizeCalendarLink,
  sealCalendarCredentials,
  loadCalendarCredentials,
  __setCalendarSafeStorageForTests,
  CALENDAR_FETCH_TIMEOUT_MS
} from '../main/welcome/calendar'
import {
  CallAudioBridge,
  MAX_FRAME_BYTES,
  stripWav,
  splitInto
} from '../main/calls/CallAudioBridge'
import {
  normalizeRemoteIp,
  isLoopbackHost,
  parseRequestUrl,
  normalizeDevicePlatform,
  MAX_WS_PAYLOAD_BYTES
} from '../main/calls/CallGatewayServer'
import { normalizeEndpoint, parseAudioResponse } from '../main/voice/plugins/ChatterboxCloudPlugin'
import {
  createPinnedFetch,
  validateSecureEndpoint,
  isLinkLocalAddress,
  SafeFetchError
} from '../main/security/SafeFetch'
import {
  pickShell,
  buildFallbackTerminalCommand,
  safeCwd
} from '../main/services/TerminalService'
import { parseRepoRef } from '../main/marketplace/skillSources'
import { parseDataUrl, MAX_DATA_URL_BYTES } from '../main/transfer/FileTransferService'
import {
  FileViewer,
  MAX_VIEWER_CACHE_BYTES,
  MAX_VIEWER_CACHE_ENTRIES
} from '../main/documents/FileViewer'
import {
  atomicWrite,
  buildVerifyCommandInvocation
} from '../main/team/teamRuntimeHelpers'
import { normalizeChatName, matchChats } from '../main/services/whatsapp/master/chatMatch'
import { normalizeJid, parseAgentDirective } from '../main/services/waJid'
import {
  parseMediaStatePayload,
  parsePendingMediaPayload,
  parseMasterManifestPayload,
  selectBudgetedContextLines
} from '../main/services/whatsapp/waBridgeHelpers'
import { encodeSparse, sparseTokens, sparseDot } from '../main/knowledge/fabric/sparse'
import { lexicalScore, fuseScore } from '../main/knowledge/fuse'
import { normalizeLaunchCommand, normalizeConfigServerId } from '../main/marketplace/mcpConfigFile'
import { sanitizeGitStderr } from '../main/services/WorkspaceGitService'
import type { IEventBus } from '../main/contracts'

const REPO = resolve(__dirname, '../..')

function readRepo(rel: string): string {
  return readFileSync(join(REPO, rel), 'utf8')
}

describe('Audit Batch 08 (BUG-161..BUG-218): Voice/Calls/Calendar & Core Services', () => {
  afterEach(() => {
    __setCalendarSafeStorageForTests(null)
    vi.restoreAllMocks()
  })

  // ── BUG-161..BUG-168: Calendar, Calls, STT, Chatterbox Cloud ───────────────
  describe('BUG-161..BUG-168: Calendar, Calls & Voice Plugins', () => {
    it('BUG-161/167: calendar seals/loads credentials via safeStorage and rejects unsafe links', async () => {
      expect(CALENDAR_FETCH_TIMEOUT_MS).toBeGreaterThan(0)
      expect(sanitizeCalendarLink('https://meet.google.com/abc-defg-hij')).toBe(
        'https://meet.google.com/abc-defg-hij'
      )
      expect(sanitizeCalendarLink('javascript:alert(1)')).toBeUndefined()
      expect(sanitizeCalendarLink('file:///etc/passwd')).toBeUndefined()

      const dir = mkdtempSync(join(tmpdir(), 'codexa-cal-'))
      const credFile = join(dir, 'creds.sealed')
      try {
        __setCalendarSafeStorageForTests({
          isEncryptionAvailable: () => true,
          encryptString: (s: string) => Buffer.from(`ENC:${s}`, 'utf8'),
          decryptString: (b: Buffer) => {
            const txt = b.toString('utf8')
            if (!txt.startsWith('ENC:')) throw new Error('bad ciphertext')
            return txt.slice(4)
          }
        })
        await sealCalendarCredentials(
          { client_id: 'cid', client_secret: 'csec', refresh_token: 'rtok' },
          credFile
        )
        const raw = readFileSync(credFile, 'utf8')
        expect(raw).not.toContain('csec')
        expect(raw).not.toContain('rtok')
        const loaded = await loadCalendarCredentials({ sealedCredPath: credFile })
        expect(loaded).toEqual({
          client_id: 'cid',
          client_secret: 'csec',
          refresh_token: 'rtok'
        })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('BUG-162/163/164: CallAudioBridge caps oversized frames & CallGatewayServer validates hosts/IPs/platforms', () => {
      expect(MAX_FRAME_BYTES).toBeLessThanOrEqual(128 * 1024)
      expect(MAX_WS_PAYLOAD_BYTES).toBeLessThanOrEqual(512 * 1024)

      const received: Buffer[] = []
      const failures: string[] = []
      const bridge = new CallAudioBridge(
        (_callId, pcm) => {
          received.push(pcm)
        },
        (_callId, reason) => {
          failures.push(reason)
        }
      )
      bridge.claim('call-test-1', 'dev-1')
      // Non-owner is rejected
      expect(bridge.acceptMic('call-test-1', 'dev-other', Buffer.alloc(640, 1))).toBe(false)
      // Oversized inbound frame is rejected cleanly
      expect(bridge.acceptMic('call-test-1', 'dev-1', Buffer.alloc(MAX_FRAME_BYTES + 1024, 1))).toBe(false)
      // Valid frame from owner is accepted
      expect(bridge.acceptMic('call-test-1', 'dev-1', Buffer.alloc(640, 2))).toBe(true)
      expect(received.length).toBe(1)

      // WAV header stripping & chunking helpers
      const fakeWav = Buffer.alloc(60, 7)
      fakeWav.write('RIFF', 0, 'ascii')
      fakeWav.writeUInt32LE(52, 4)
      fakeWav.write('WAVE', 8, 'ascii')
      fakeWav.write('fmt ', 12, 'ascii')
      fakeWav.writeUInt32LE(16, 16)
      fakeWav.write('data', 36, 'ascii')
      fakeWav.writeUInt32LE(16, 40)
      expect(stripWav(fakeWav).length).toBe(16)
      expect(splitInto(Buffer.alloc(100), 30).length).toBe(4)

      expect(normalizeRemoteIp('::ffff:127.0.0.1')).toBe('127.0.0.1')
      expect(isLoopbackHost('127.0.0.1')).toBe(true)
      expect(isLoopbackHost('::1')).toBe(true)
      expect(isLoopbackHost('evil.example.com')).toBe(false)
      expect(parseRequestUrl('/ws?token=abc').pathname).toBe('/ws')
      expect(normalizeDevicePlatform('android')).toBe('android')
      expect(normalizeDevicePlatform('desktop')).toBe('desktop')
      expect(normalizeDevicePlatform('unknown')).toBe('android')
    })

    it('BUG-165/166/168: ChatterboxCloudPlugin normalizes/validates endpoints and parses WAV responses', () => {
      expect(normalizeEndpoint('https://tts.example.com/')).toBe('https://tts.example.com')
      expect(normalizeEndpoint('http://127.0.0.1:8000///')).toBe('http://127.0.0.1:8000')
      expect(normalizeEndpoint('file:///etc/passwd')).toBe('')
      expect(normalizeEndpoint('http://tts.example.com')).toBe('')
      expect(parseAudioResponse(Buffer.from('not-audio'))).toBeNull()

      const sttSrc = readRepo('src/main/voice/stt/SpeechToText.ts')
      expect(sttSrc).not.toMatch(/execSync\s*\(/)
      const cbSrc = readRepo('src/main/voice/plugins/ChatterboxCloudPlugin.ts')
      expect(cbSrc).toContain('validateSecureEndpoint')
    })
  })

  // ── BUG-169..BUG-188: SafeFetch, Qdrant, Terminal, Remotion, Skills, Browser, Transfer, Viewer, Team ──
  describe('BUG-169..BUG-188: Services, Sandboxing, Resource Bounds & Helpers', () => {
    it('BUG-169/170: SafeFetch pinned fetch blocks loopback/private/metadata targets and QdrantBackend uses safe endpoints', async () => {
      expect(isLinkLocalAddress('169.254.169.254')).toBe(true)
      expect(isLinkLocalAddress('fe80::1')).toBe(true)
      expect(validateSecureEndpoint('http://169.254.169.254/latest/meta-data')).toBeNull()
      expect(validateSecureEndpoint('https://qdrant.example.com:6333')).toBe(
        'https://qdrant.example.com:6333'
      )

      const pinned = createPinnedFetch({ allowLoopback: false })
      await expect(pinned('http://127.0.0.1:8080/secret')).rejects.toThrow(SafeFetchError)
      await expect(pinned('http://169.254.169.254/latest')).rejects.toThrow(SafeFetchError)

      const qdrantSrc = readRepo('src/main/knowledge/fabric/QdrantBackend.ts')
      expect(qdrantSrc).toContain('createPinnedFetch')
    })

    it('BUG-171: TerminalService picks safe shells cross-platform and avoids shell injection in fallback', () => {
      expect(pickShell('win32', { COMSPEC: 'C:\\Windows\\System32\\cmd.exe' })).toContain('cmd.exe')
      expect(pickShell('linux', { SHELL: '/bin/bash' })).toBe('/bin/bash')
      // Injected SHELL value must be ignored in favor of an allowlisted POSIX shell
      const picked = pickShell('linux', { SHELL: '/tmp/evil;rm -rf /' })
      expect(['/bin/bash', '/bin/sh', '/bin/zsh']).toContain(picked)

      const fallback = buildFallbackTerminalCommand('/bin/bash', 'linux')
      expect(fallback.cmd).toBeTruthy()
      expect(Array.isArray(fallback.args)).toBe(true)
      expect(safeCwd(undefined)).toBeTruthy()
    })

    it('BUG-172/173/174: RemotionRuntime, skillSources & BrowserOsEngine validate refs and binaries', () => {
      expect(parseRepoRef('owner/repo')).toEqual({
        url: 'https://github.com/owner/repo.git',
        dirName: 'github.com__owner__repo'
      })
      expect(parseRepoRef('https://github.com/owner/repo')).toEqual({
        url: 'https://github.com/owner/repo.git',
        dirName: 'github.com__owner__repo'
      })
      expect(parseRepoRef('file:///etc/passwd')).toBeNull()
      expect(parseRepoRef('--upload-pack=evil')).toBeNull()
      expect(parseRepoRef('../traversal/repo')).toBeNull()

      const remotionSrc = readRepo('src/main/remotion/RemotionRuntime.ts')
      expect(remotionSrc).toContain('execFile')
      const browserSrc = readRepo('src/main/browser/BrowserOsEngine.ts')
      expect(browserSrc).not.toMatch(/shell:\s*true/)
    })

    it('BUG-175/176/177/178/179: FileTransferService caps data URLs & FileViewer bounds cache & isolates WhatsApp contacts', async () => {
      expect(MAX_DATA_URL_BYTES).toBeGreaterThan(0)
      const valid = parseDataUrl('data:text/plain;base64,SGVsbG8=')
      expect(valid?.mime).toBe('text/plain')
      expect(valid?.bytes.toString('utf8')).toBe('Hello')

      // Exceeding custom byte cap is rejected cleanly without full decode
      expect(parseDataUrl('data:text/plain;base64,' + 'A'.repeat(200), 10)).toBeNull()
      expect(parseDataUrl('javascript:alert(1)')).toBeNull()

      expect(MAX_VIEWER_CACHE_BYTES).toBeGreaterThan(0)
      expect(MAX_VIEWER_CACHE_ENTRIES).toBeGreaterThan(0)

      const seenFullFlags: boolean[] = []
      const emitted: string[] = []
      const fakeBus = {
        emit: (ev: string) => emitted.push(ev)
      } as unknown as IEventBus
      const viewer = new FileViewer(
        {
          bus: fakeBus,
          documents: {
            buildViewPayload: async (rel: string, full: boolean) => {
              seenFullFlags.push(full)
              return {
                path: rel,
                name: rel,
                kind: 'text' as const,
                mime: 'text/plain',
                size: 11,
                text: 'hello world',
                truncated: false
              }
            }
          } as never
        },
        { maxEntries: 1, maxBytes: 4096 }
      )

      // Isolated WhatsApp contact must NEVER receive full=true even if forceFull=true
      expect(await viewer.open('note.txt', 'whatsapp', 'wa:123@s.whatsapp.net', true)).toBe(true)
      expect(seenFullFlags[0]).toBe(false)
      expect(emitted).toContain('file:open')

      // LRU entry cap evicts oldest workspace when maxEntries=1
      expect(await viewer.open('readme.md', 'code', 'conv-1', false)).toBe(true)
      expect(viewer.getOpen('code')).not.toBeNull()
      expect(viewer.getOpen('whatsapp')).toBeNull()
    })

    it('BUG-185/186/187/188: teamRuntimeHelpers performs atomic writes and safe verify invocation', () => {
      const dir = mkdtempSync(join(tmpdir(), 'codexa-team-'))
      try {
        const target = join(dir, 'state.json')
        atomicWrite(target, '{"ok":true}')
        expect(readFileSync(target, 'utf8')).toBe('{"ok":true}')

        const inv = buildVerifyCommandInvocation(dir, 'npm test', { PATH: '/usr/bin', OPENAI_API_KEY: 'sk-secret' }, 'linux')
        expect(inv.executable).toBeTruthy()
        expect(Array.isArray(inv.args)).toBe(true)
        expect(inv.env.OPENAI_API_KEY).toBeUndefined()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })

  // ── BUG-189..BUG-218: WhatsApp, Knowledge, MCP, Git & Media Helpers ────────
  describe('BUG-189..BUG-218: WhatsApp, Knowledge, MCP & Git Services', () => {
    it('BUG-189/190/212..218: WhatsApp JID, chatMatch, and waBridgeHelpers handle untrusted payloads safely', () => {
      expect(normalizeJid('1234567890:12@s.whatsapp.net')).toBe('1234567890@s.whatsapp.net')
      expect(normalizeJid('1234567890@c.us')).toBe('1234567890@s.whatsapp.net')
      expect(normalizeJid(null)).toBe('')

      const dir = parseAgentDirective('@codexa summarize today', 'codexa')
      expect(dir.mentioned).toBe(true)
      expect(dir.cleaned).toContain('summarize today')

      expect(normalizeChatName('  Café — Team!!  ')).toBe('café team')
      const matches = matchChats('café', [
        { jid: '1@g.us', name: 'Café Team' },
        { jid: '2@g.us', name: 'Other Group' }
      ])
      expect(matches[0]?.jid).toBe('1@g.us')

      // Malformed JSON never throws
      expect(parseMediaStatePayload('{broken json')).toBeNull()
      expect(parsePendingMediaPayload('not-json')).toBeNull()
      expect(parseMasterManifestPayload('not-json')).toEqual([])

      // Budgeted context selector caps output strictly within token budget
      const selected = selectBudgetedContextLines(
        [
          { id: 'm1', timestamp: 1000, content: 'first message', mediaType: '', author: 'contact', speaker: 'Alice' },
          { id: 'm2', timestamp: 2000, content: 'second message', mediaType: '', author: 'contact', speaker: 'Alice' },
          { id: 'm3', timestamp: 3000, content: 'third message', mediaType: '', author: 'contact', speaker: 'Alice' },
          { id: 'm4', timestamp: 4000, content: 'fourth message', mediaType: '', author: 'contact', speaker: 'Alice' }
        ],
        { seedDepth: 10, maxDelta: 10 },
        () => 30,
        65
      )
      expect(selected.lines.length).toBe(2)
      expect(selected.omitted).toBe(2)
    })

    it('BUG-192..197/209/210: Sparse vectorizer and hybrid fusion stay deterministic and finite', () => {
      const toks = sparseTokens('Hello, World! hello_world 2026')
      expect(toks.length).toBeGreaterThan(0)
      const v1 = encodeSparse('hybrid knowledge retrieval')
      const v2 = encodeSparse('hybrid knowledge search')
      expect(v1.indices.length).toBe(v1.values.length)
      const dot = sparseDot(v1, v2)
      expect(Number.isFinite(dot)).toBe(true)
      expect(dot).toBeGreaterThan(0)

      const lex = lexicalScore('Auth Service', 'Handles OAuth token refresh', 'oauth refresh')
      expect(lex).toBeGreaterThan(0)
      const fused = fuseScore({
        semantic: 0.8,
        lexical: lex,
        recency: 0.5,
        salience: 0.4,
        graph: 0.3,
        confidence: 0.9,
        pattern: 0.2
      })
      expect(Number.isFinite(fused)).toBe(true)
      expect(fused).toBeGreaterThan(0)
    })

    it('BUG-201..208: mcpConfigFile normalizes IDs/commands and WorkspaceGitService scrubs credentials from stderr', () => {
      expect(normalizeConfigServerId('  My MCP Server! ')).toMatch(/^[a-z0-9_-]+$/)
      const norm = normalizeLaunchCommand('npx', ['-y', '@scope/pkg'])
      expect(norm?.command).toBeTruthy()
      expect(Array.isArray(norm?.args)).toBe(true)

      const scrubbed = sanitizeGitStderr(
        'fatal: could not read https://user:ghp_secretToken1234567890@github.com/org/repo.git'
      )
      expect(scrubbed).not.toContain('ghp_secretToken1234567890')
    })

    it('BUG-176/180/181/184/214: UpdateService, Watchers, TelegramBridge & waRuntime retain hardened guards', () => {
      const updateSrc = readRepo('src/main/services/UpdateService.ts')
      expect(updateSrc).not.toMatch(/allowDowngrade\s*=\s*true/)

      const gitWatcherSrc = readRepo('src/main/services/GitWatcher.ts')
      expect(gitWatcherSrc).toContain('dispose')

      const tgSrc = readRepo('src/main/services/TelegramBridge.ts')
      expect(tgSrc).not.toMatch(/catch\s*\{\s*\}/)

      const waRuntimeSrc = readRepo('src/main/services/whatsapp/waRuntime.ts')
      expect(waRuntimeSrc).toContain('WA_BRIDGE_TOKEN')
      expect(waRuntimeSrc).toContain('Bearer ${this.bridgeToken}')
    })
  })
})
