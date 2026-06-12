/** Batches high-frequency stream updates to one commit per animation frame. */

type FlushFn = () => void

const queues = new Map<string, FlushFn>()
let scheduled = false

export function scheduleFlush(key: string, flush: FlushFn) {
  queues.set(key, flush)
  if (scheduled) return
  scheduled = true
  requestAnimationFrame(() => {
    scheduled = false
    const pending = [...queues.values()]
    queues.clear()
    for (const run of pending) run()
  })
}
