import { useCallback, useEffect, useMemo, useState } from 'react'
import type { InstalledSkill } from '@shared/ipc'
import type { WorkspaceId } from '@shared/types'
import { swallow } from '@shared/swallow'
import { buildSlashCatalog, type SlashCatalog } from '@shared/skillSlash'
import { codexa, hasBridge } from '../lib/api'

/**
 * Shared in-memory cache of installed skills so multiple persistent workspace
 * composers (`assistant`, `code`, `telegram`, `whatsapp`) do not redundantly
 * re-read every SKILL.md body from SQLite on each mount. Invalidated live on
 * `marketplace:changed`.
 */
let cachedSkills: InstalledSkill[] | null = null
let inflightRead: Promise<InstalledSkill[]> | null = null
const listeners = new Set<(skills: InstalledSkill[]) => void>()
let subscribedBridge = false

function notifyAll(skills: InstalledSkill[]): void {
  cachedSkills = skills
  for (const fn of listeners) fn(skills)
}

function fetchInstalledSkills(force = false): Promise<InstalledSkill[]> {
  if (!hasBridge) return Promise.resolve([])
  if (!force && cachedSkills !== null) return Promise.resolve(cachedSkills)
  if (!force && inflightRead) return inflightRead
  const req = codexa
    .listInstalledSkills()
    .then((list) => {
      const next = Array.isArray(list) ? list : []
      notifyAll(next)
      return next
    })
    .catch((err) => {
      swallow(err, 'ui.skills_list_failed', {}, 'warn')
      return cachedSkills ?? []
    })
    .finally(() => {
      if (inflightRead === req) inflightRead = null
    })
  inflightRead = req
  return req
}

function ensureBridgeSubscription(): void {
  if (subscribedBridge || !hasBridge) return
  subscribedBridge = true
  codexa.onMarketplaceChanged(() => {
    void fetchInstalledSkills(true)
  })
}

/**
 * True when an installed skill is active in `workspace`.
 *
 * Mirrors `ContextAssembler`: WhatsApp Master runs as an owner-privileged
 * surface (`effectiveWs = 'assistant'`), so skills scoped to `'assistant'` are
 * also reachable from the WhatsApp workspace composer.
 */
export function skillVisibleInWorkspace(skill: InstalledSkill, workspace?: WorkspaceId): boolean {
  if (!skill.enabled) return false
  if (!workspace) return true
  if (skill.workspaces.includes(workspace)) return true
  if (workspace === 'whatsapp' && skill.workspaces.includes('assistant')) return true
  return false
}

/**
 * Live enabled skills + prebuilt slash catalog for a workspace's composer.
 * Automatically stays in sync whenever skills are installed, edited, toggled,
 * or deleted in Marketplace.
 */
export function useInstalledSkills(workspace?: WorkspaceId): {
  skills: InstalledSkill[]
  catalog: SlashCatalog
  loading: boolean
  refresh: () => void
} {
  const [allSkills, setAllSkills] = useState<InstalledSkill[]>(() => cachedSkills ?? [])
  const [loading, setLoading] = useState<boolean>(() => hasBridge && cachedSkills === null)

  useEffect(() => {
    if (!hasBridge) return
    ensureBridgeSubscription()
    const onUpdate = (next: InstalledSkill[]): void => {
      setAllSkills(next)
      setLoading(false)
    }
    listeners.add(onUpdate)
    if (cachedSkills !== null) {
      setAllSkills(cachedSkills)
      setLoading(false)
    } else {
      void fetchInstalledSkills(false).then((list) => {
        setAllSkills(list)
        setLoading(false)
      })
    }
    return () => {
      listeners.delete(onUpdate)
    }
  }, [])

  const refresh = useCallback(() => {
    if (!hasBridge) return
    void fetchInstalledSkills(true)
  }, [])

  const skills = useMemo(
    () => allSkills.filter((s) => skillVisibleInWorkspace(s, workspace)),
    [allSkills, workspace]
  )

  const catalog = useMemo(() => buildSlashCatalog(skills), [skills])

  return { skills, catalog, loading, refresh }
}
