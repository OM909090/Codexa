import { invoke } from '@tauri-apps/api/core'

export interface WindowInfo {
  title: string
  id: number
}

export async function screenCapture(): Promise<string> {
  return invoke<string>('screen_capture')
}

export async function mouseClick(x: number, y: number): Promise<void> {
  return invoke<void>('mouse_click', { x, y })
}

export async function mouseMove(x: number, y: number): Promise<void> {
  return invoke<void>('mouse_move', { x, y })
}

export async function mouseDrag(x1: number, y1: number, x2: number, y2: number): Promise<void> {
  return invoke<void>('mouse_drag', { x1, y1, x2, y2 })
}

export async function keyPress(key: string): Promise<void> {
  return invoke<void>('key_press', { key })
}

export async function typeText(text: string): Promise<void> {
  return invoke<void>('type_text', { text })
}

export async function scroll(direction: 'up' | 'down', amount: number): Promise<void> {
  return invoke<void>('scroll', { direction, amount })
}

export async function getWindowList(): Promise<WindowInfo[]> {
  return invoke<WindowInfo[]>('get_window_list')
}

export async function focusWindow(title: string): Promise<void> {
  return invoke<void>('focus_window', { title })
}
