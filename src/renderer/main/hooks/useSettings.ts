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
  /**
   * Why a load failure needs its OWN state rather than just `loading: false`:
   * the failure path used to be `.catch(() => setLoading(false))`, leaving
   * `settings` null. The Settings view renders
   * `if (loading || !settings) return <spinner "Loading settings…" />`, so a
   * failed load showed that spinner FOREVER — no message, no retry, no way for
   * the user to tell a slow load from a broken one.
   */
  const [error, setError] = useState<string | null>(null)
  /** Bumped by `retry()` to re-run the load effect. */
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!hasBridge) {
      setLoading(false)
      // No preload bridge is a real, explainable condition — not "still loading".
      setError('Settings are unavailable: the app bridge is not connected.')
      return
    }
    let alive = true
    setLoading(true)
    setError(null)
    codexa
      .getSettings()
      .then((s) => {
        if (!alive) return
        setSettings(s)
        setLoading(false)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setLoading(false)
        setError(err instanceof Error ? err.message : String(err))
      })
    const unsub = codexa.onSettingsChanged((s) => alive && setSettings(s))
    return () => {
      alive = false
      unsub()
    }
  }, [attempt])

  const retry = useCallback(() => setAttempt((n) => n + 1), [])

  const save = useCallback(async (patch: DeepPartial<Settings>) => {
    // Guard the bridge like the load path does, so calling save() in a bare
    // browser (no preload) doesn't throw on an undefined bridge.
    if (!hasBridge) return settings as Settings
    const next = await codexa.saveSettings(patch)
    setSettings(next)
    return next
  }, [settings])

  return { settings, loading, error, retry, save }
}
