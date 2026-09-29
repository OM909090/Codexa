import { describe, it, expect } from 'vitest'
import { cleanBuffer, externalChange, isDirty, saveAction, type FileBuffer } from '../renderer/main/lib/editorBuffers'

/**
 * The Code editor's buffer rules (pure — the real-app behaviour is exercised by
 * scripts/code-editor-e2e.mjs). Each case below is a failure the live app showed
 * before the rules existed:
 *   • undoing back to the saved text left the tab "unsaved" (a flag set per
 *     keystroke, cleared only by a save), and an agent write to it was then
 *     refused as if it would destroy the user's work;
 *   • a Ctrl+S wrote blind, silently reverting the agent's (or a shell's) newer
 *     version of the file.
 */
const buf = (text: string, disk: string | null): FileBuffer => ({ text, disk })

describe('isDirty — unsaved is text vs its disk base', () => {
  it('a freshly read buffer is clean', () => {
    expect(isDirty(cleanBuffer('a'))).toBe(false)
  })
  it('an edit makes it unsaved, and undoing back to the base makes it clean again', () => {
    expect(isDirty(buf('a!', 'a'))).toBe(true)
    expect(isDirty(buf('a', 'a'))).toBe(false)
  })
  it('an unknown base counts as unsaved; no buffer counts as clean', () => {
    expect(isDirty(buf('a', null))).toBe(true)
    expect(isDirty(undefined)).toBe(false)
  })
})

describe('externalChange — a new version appears on disk', () => {
  it('nothing to do when the base already is that version', () => {
    expect(externalChange(buf('a!', 'a'), 'a')).toBe('none')
  })
  it('adopts it over a clean buffer', () => {
    expect(externalChange(cleanBuffer('a'), 'b')).toBe('adopt')
  })
  it('adopts it when the unsaved edits already equal it', () => {
    expect(externalChange(buf('b', 'a'), 'b')).toBe('adopt')
  })
  it('keeps unsaved edits that differ from it', () => {
    expect(externalChange(buf('a!', 'a'), 'b')).toBe('keep')
  })
  it('a buffer undone back to its base is clean, so it adopts', () => {
    expect(externalChange(buf('a', 'a'), 'b')).toBe('adopt')
  })
})

describe('saveAction — what a Ctrl+S may do', () => {
  it('skips a clean buffer (a reflexive save must not revert an outside change)', () => {
    expect(saveAction(cleanBuffer('a'), 'b')).toBe('skip')
  })
  it('writes when disk still holds the base', () => {
    expect(saveAction(buf('a!', 'a'), 'a')).toBe('write')
  })
  it('writes when disk already holds exactly this text', () => {
    expect(saveAction(buf('b', 'a'), 'b')).toBe('write')
  })
  it('writes when the file is gone (the write recreates it)', () => {
    expect(saveAction(buf('a!', 'a'), null)).toBe('write')
  })
  it('asks when disk moved on since the base', () => {
    expect(saveAction(buf('a!', 'a'), 'b')).toBe('confirm')
  })
  it('asks when the base is unknown and disk differs', () => {
    expect(saveAction(buf('a!', null), 'b')).toBe('confirm')
  })
})
