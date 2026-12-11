/**
 * Async confirmation dialog pub/sub replacing synchronous `window.confirm()`.
 *
 * Mount `<ConfirmDialogHost />` once at the application root (`App.tsx`). Any
 * component or hook can then `await confirmDialog('Discard unsaved changes?')`
 * without blocking the JS thread or failing inside sandboxed iframes.
 */
export interface ConfirmDialogOptions {
  title?: string
  confirmLabel?: string
  cancelLabel?: string
  destructive?: boolean
  /** Alias for `destructive`. */
  danger?: boolean
}

export interface ConfirmDialogInput extends ConfirmDialogOptions {
  message: string
}

export interface ConfirmDialogRequest extends ConfirmDialogOptions {
  id: number
  message: string
  resolve: (confirmed: boolean) => void
}

type Listener = (req: ConfirmDialogRequest | null) => void

let seq = 0
let active: ConfirmDialogRequest | null = null
const queue: ConfirmDialogRequest[] = []
const listeners = new Set<Listener>()

function notify(): void {
  for (const fn of listeners) fn(active)
}

function pump(): void {
  if (active || queue.length === 0) return
  active = queue.shift() ?? null
  notify()
}

export function confirmDialog(
  messageOrInput: string | ConfirmDialogInput,
  opts: ConfirmDialogOptions = {}
): Promise<boolean> {
  // If no host is mounted (e.g., headless unit tests), resolve false safely
  // rather than hanging forever or invoking blocking confirm prompts.
  if (listeners.size === 0) {
    return Promise.resolve(false)
  }
  const input: ConfirmDialogInput =
    typeof messageOrInput === 'string' ? { ...opts, message: messageOrInput } : messageOrInput
  const isDestructive = input.destructive ?? input.danger ?? true
  return new Promise<boolean>((resolve) => {
    queue.push({
      id: ++seq,
      message: input.message,
      title: input.title ?? 'Confirm action',
      confirmLabel: input.confirmLabel ?? 'Confirm',
      cancelLabel: input.cancelLabel ?? 'Cancel',
      destructive: isDestructive,
      resolve
    })
    pump()
  })
}

export function resolveConfirmDialog(id: number, confirmed: boolean): void {
  if (!active || active.id !== id) return
  const current = active
  active = null
  current.resolve(confirmed)
  notify()
  pump()
}

export function subscribeConfirmDialog(listener: Listener): () => void {
  listeners.add(listener)
  listener(active)
  return () => {
    listeners.delete(listener)
  }
}
