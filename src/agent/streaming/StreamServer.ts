// src/agent/streaming/StreamServer.ts
// Push-based stream server that ships frames to the renderer via Electron IPC.
// This is the "headless" implementation that works without a real browser/MCP.
// When a real browser tool emits a screenshot, we forward it through here.

import { EventEmitter } from 'eventemitter3'
import { BrowserWindow } from 'electron'

export interface StreamFrame {
  type: 'frame' | 'action' | 'thought' | 'screenshot'
  data: string
  timestamp: number
}

export class StreamServer extends EventEmitter {
  private mode: 'browser' | 'desktop' = 'browser'
  private mainWindow: BrowserWindow | null = null
  private lastFrame: StreamFrame | null = null

  attach(window: BrowserWindow, mode: 'browser' | 'desktop'): void {
    this.mainWindow = window
    this.mode = mode
  }

  detach(): void {
    this.mainWindow = null
  }

  push(frame: Omit<StreamFrame, 'timestamp'>): void {
    const full: StreamFrame = { ...frame, timestamp: Date.now() }
    this.lastFrame = full
    this.emit('frame', full)
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send('stream:frame', {
        mode: this.mode,
        ...full,
      })
    }
  }

  setLastFrame(frame: StreamFrame | null): void {
    this.lastFrame = frame
  }

  getLastFrame(): StreamFrame | null {
    return this.lastFrame
  }
}

export const browserStream = new StreamServer()
export const desktopStream = new StreamServer()
