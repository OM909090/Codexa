import { useCallback, useEffect, useState } from 'react'
import type { Settings } from '@shared/settings'
import type { DeepPartial } from '@shared/ipc'
import { codexa, hasBridge } from '../lib/api'

/**
 * Loads settings via `getSettings()` (secrets arrive redacted), subscribes to
 * `onSettingsChanged`, and exposes a `save(patch)` that round-trips through
 * `saveSettings` and returns the persisted (redacted) settings.
 */
export function useSettings() {
  const [settings, setSettings] = useState<Settings | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    if (!hasBridge) {
      setLoading(false)
      return
    }
    let alive = true
    codexa
      .getSettings()
      .then((s) => {
        if (alive) {
          setSettings(s)
          setLoading(false)
        }
      })
      .catch(() => alive && setLoading(false))
    const unsub = codexa.onSettingsChanged((s) => alive && setSettings(s))
    return () => {
      alive = false
      unsub()
    }
  }, [])

  const save = useCallback(async (patch: DeepPartial<Settings>) => {
    const next = await codexa.saveSettings(patch)
    setSettings(next)
    return next
  }, [])

  return { settings, loading, save }
}
