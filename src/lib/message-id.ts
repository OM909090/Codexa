let msgIdCounter = 3000

export function initMessageIdCounter(existingIds: string[]): void {
  let maxId = 3000
  for (const id of existingIds) {
    const match = id.match(/^msg-(\d+)$/)
    if (match) {
      const num = parseInt(match[1], 10)
      if (num > maxId) maxId = num
    }
  }
  msgIdCounter = maxId
}

export function nextMessageId(): string {
  return `msg-${++msgIdCounter}`
}
