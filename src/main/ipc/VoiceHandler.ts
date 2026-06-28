import { IPC, VoiceControlActionSchema, VoiceTextSchema, type VoiceStatus } from '@shared/ipc'
import { BaseHandler } from './BaseHandler'
import type { HandlerDeps } from './registerHandlers'

export class VoiceHandler extends BaseHandler {
  constructor(private readonly deps: HandlerDeps) {
    super()
  }

  register(): void {
    this.handle(IPC.voiceControl, async (_e, action: string, text?: string) => {
      const parsed = VoiceControlActionSchema.safeParse(action)
      if (!parsed.success) throw new TypeError(`Invalid voice action: ${parsed.error.message}`)
      if (text !== undefined) {
        const t = VoiceTextSchema.safeParse(text)
        if (!t.success) throw new TypeError(`Invalid voice text: ${t.error.message}`)
      }
      if (!this.deps.voiceEngine) return {}

      switch (parsed.data) {
        case 'start': {
          const islandWin = this.deps.getIslandWindow()
          if (islandWin && !islandWin.isDestroyed()) {
            try { islandWin.showInactive() } catch { /* best-effort */ }
          }
          await this.deps.voiceEngine.start()
          return {}
        }
        case 'stop': {
          this.deps.voiceEngine.stop()
          const mainWin = this.deps.getMainWindow()
          const islandWin = this.deps.getIslandWindow()
          if (islandWin && !islandWin.isDestroyed() && mainWin && !mainWin.isMinimized() && mainWin.isVisible()) {
            try { islandWin.hide() } catch { /* best-effort */ }
          }
          return {}
        }
        case 'transcript': {
          const taskId = this.deps.voiceEngine.processTranscript(text ?? '')
          return { taskId: taskId ?? undefined }
        }
        case 'tts-done':
          this.deps.voiceEngine.ttsDone()
          return {}
        case 'tts-failed':
          this.deps.voiceEngine.ttsFailed()
          return {}
        case 'barge_in':
          this.deps.voiceEngine.handleBargeIn()
          return {}
      }
      return {}
    })

    this.handle(IPC.voiceStatus, () => {
      if (!this.deps.voiceEngine) return { available: false, listening: false, profileCount: 0, profiles: [] }
      return {
        available: this.deps.voiceEngine.isAvailable(),
        listening: this.deps.voiceEngine.isListening(),
        profileCount: 0,
        profiles: [] as Array<{ name: string; engine?: string; language?: string }>
      } satisfies VoiceStatus
    })

    this.handle(IPC.voiceProfiles, async () => {
      if (!this.deps.voiceEngine) return []
      return this.deps.voiceEngine.listProfiles()
    })

    this.handle(IPC.voiceToken, () => {
      return this.deps.voiceServerManager?.getAuthToken() ?? null
    })
  }
}
