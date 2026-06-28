import { describe, it, expect, vi, beforeEach } from 'vitest'
import { VoiceEngine } from '../main/voice/VoiceEngine'
import type { IslandController } from '../main/island/IslandController'
import type { ChatService } from '../main/chat/ChatService'
import type { VoiceServerManager } from '../main/voice/VoiceServerManager'

describe('VoiceEngine', () => {
  let mockIsland: IslandController
  let mockChat: ChatService
  let mockServerManager: VoiceServerManager
  let voiceEngine: VoiceEngine

  beforeEach(() => {
    mockIsland = {
      state: { status: 'idle', mode: 'docked', caption: '', accent: '', workspace: 'assistant' },
      update: vi.fn(),
      setStatus: vi.fn(),
      setMode: vi.fn(),
      setAccent: vi.fn(),
      setWorkspace: vi.fn(),
      pushTo: vi.fn(),
      broadcastVoiceState: vi.fn()
    } as unknown as IslandController

    mockChat = {
      startVoiceTask: vi.fn(() => 'task-123'),
      setVoiceAgentMode: vi.fn((m: 'auto' | 'plan') => m)
    } as unknown as ChatService

    mockServerManager = {
      ensureRunning: vi.fn().mockResolvedValue({ tts: true, stt: true }),
      isTtsReady: vi.fn().mockReturnValue(true),
      isSttReady: vi.fn().mockReturnValue(true),
      stopAll: vi.fn(),
    } as unknown as VoiceServerManager

    voiceEngine = new VoiceEngine(mockIsland, mockChat, mockServerManager)
  })

  describe('TTS server availability', () => {
    it('reports unavailable when TTS server is not reachable', async () => {
      global.fetch = vi.fn().mockRejectedValue(new Error('Connection refused'))
      const engine = new VoiceEngine(mockIsland, mockChat, mockServerManager)
      const available = await engine.checkTts()
      expect(available).toBe(false)
    })

    it('reports available when TTS server responds', async () => {
      global.fetch = vi.fn().mockResolvedValue({ ok: true })
      const engine = new VoiceEngine(mockIsland, mockChat, mockServerManager)
      const available = await engine.checkTts()
      expect(available).toBe(true)
    })
  })

  describe('isListening', () => {
    it('starts false, flips true on start, false on stop', async () => {
      expect(voiceEngine.isListening()).toBe(false)
      await voiceEngine.start()
      expect(voiceEngine.isListening()).toBe(true)
      voiceEngine.stop()
      expect(voiceEngine.isListening()).toBe(false)
    })
  })

  describe('start — ensures servers are running', () => {
    it('calls serverManager.ensureRunning on start', async () => {
      await voiceEngine.start()
      expect(mockServerManager.ensureRunning).toHaveBeenCalled()
      expect(mockIsland.setStatus).toHaveBeenCalledWith('listening', 'Listening…')
    })
  })

  describe('processTranscript (wake word + dispatch)', () => {
    it('strips wake word and starts a voice task', () => {
      vi.mocked(mockChat.startVoiceTask).mockReturnValue('task-xyz')
      const id = voiceEngine.processTranscript('hey codexa open Chrome')
      expect(id).toBe('task-xyz')
      expect(mockChat.startVoiceTask).toHaveBeenCalledWith('open Chrome', expect.any(Function))
      expect(mockIsland.setStatus).toHaveBeenCalledWith('thinking', 'Thinking…')
    })

    it('returns null when only the wake word is spoken', () => {
      vi.useFakeTimers()
      const id = voiceEngine.processTranscript('hey codexa')
      expect(id).toBeNull()
      expect(mockIsland.setStatus).toHaveBeenCalledWith('speaking', 'Yes?')
      vi.runAllTimers()
      vi.useRealTimers()
    })

    it('returns null for empty input', () => {
      expect(voiceEngine.processTranscript('')).toBeNull()
    })

    it('does NOT set speaking=true in processTranscript (bug fix)', () => {
      voiceEngine.processTranscript('hello world')
      // The island status should be 'thinking' then 'acting', NOT 'speaking'
      // 'speaking' is only set when text_delta arrives from the agent
      const calls = vi.mocked(mockIsland.setStatus).mock.calls
      const statuses = calls.map(c => c[0])
      expect(statuses).toContain('thinking')
      expect(statuses).toContain('acting')
      // speaking should NOT be set by processTranscript alone
      expect(statuses[statuses.length - 1]).toBe('acting')
    })
  })

  describe('voice agent mode switching', () => {
    it('switches to plan mode without dispatching a task', () => {
      const id = voiceEngine.processTranscript('plan mode')
      expect(id).toBeNull()
      expect(mockChat.setVoiceAgentMode).toHaveBeenCalledWith('plan')
      expect(mockChat.startVoiceTask).not.toHaveBeenCalled()
    })

    it('switches to auto mode on "execute" (with wake word + punctuation)', () => {
      const id = voiceEngine.processTranscript('hey codexa execute.')
      expect(id).toBeNull()
      expect(mockChat.setVoiceAgentMode).toHaveBeenCalledWith('auto')
      expect(mockChat.startVoiceTask).not.toHaveBeenCalled()
    })

    it('treats a normal request as a task, not a mode switch', () => {
      voiceEngine.processTranscript('open Chrome')
      expect(mockChat.setVoiceAgentMode).not.toHaveBeenCalled()
      expect(mockChat.startVoiceTask).toHaveBeenCalled()
    })
  })

  describe('state machine (tts-done → listening)', () => {
    it('ttsDone transitions back to listening when listening flag is true', async () => {
      await voiceEngine.start() // sets listening=true
      expect(voiceEngine.isListening()).toBe(true)
      voiceEngine.ttsDone()
      expect(voiceEngine.isListening()).toBe(true)
      expect(mockIsland.setStatus).toHaveBeenCalledWith('listening', 'Listening…')
    })

    it('ttsDone transitions to idle when listening flag is false', () => {
      voiceEngine.stop() // sets listening=false
      voiceEngine.ttsDone()
      expect(mockIsland.setStatus).toHaveBeenCalledWith('idle', 'Ready')
    })

    it('broadcasts tts-done is NOT called from main process (renderer handles it)', () => {
      voiceEngine.ttsDone()
      // broadcastVoiceState is no longer called by VoiceEngine
      // The renderer manages isSpeakingRef locally via TTS WebSocket events
      expect(mockIsland.broadcastVoiceState).not.toHaveBeenCalled()
    })
  })

  describe('canListen', () => {
    it('returns true initially', () => {
      expect(voiceEngine.canListen()).toBe(true)
    })

    it('returns false during cooldown after ttsDone', () => {
      vi.useFakeTimers()
      voiceEngine.ttsDone()
      expect(voiceEngine.canListen()).toBe(false)
      vi.advanceTimersByTime(301)
      expect(voiceEngine.canListen()).toBe(true)
      vi.useRealTimers()
    })
  })
})
