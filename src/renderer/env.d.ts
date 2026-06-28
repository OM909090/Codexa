/// <reference types="vite/client" />
import type { CodexaApi } from '@shared/ipc'

declare global {
  interface Window {
    codexa: CodexaApi
  }
}

export {}
