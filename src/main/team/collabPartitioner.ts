import { readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { COLLAB_MAX_WORKERS_PER_PLANNER } from '@shared/team'
import { normalizeOwnershipPath } from '@shared/fileOwnership'

/**
 * PHASE 0 — DETERMINISTIC REPOSITORY PARTITIONER & SQUAD SIZER
 *
 * Splits a repository into disjoint, non-overlapping code areas so every tracked
 * file has an owner without the Orchestrator reading code into its own context.
 * Groups workers into squads of at most 5 workers per Planner (`COLLAB_MAX_WORKERS_PER_PLANNER`),
 * with Planner 1 designated as the Council Chair.
 */

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  'build',
  '.next',
  '.nuxt',
  'coverage',
  '.venv',
  'venv',
  '__pycache__',
  '.turbo',
  '.cache',
  'target',
  'vendor'
])

const HOT_FILE_NAMES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'tsconfig.json',
  'vite.config.ts',
  'electron.vite.config.ts',
  'Cargo.toml',
  'pyproject.toml',
  'go.mod'
])

/** Extra hot paths that are files, not basenames (shared interfaces / entry points). */
const HOT_FILE_PATHS = new Set(['src/shared/ipc.ts', 'src/main/contracts.ts', 'src/preload/index.ts'])

/**
 * Whether a project-relative path is a shared hot file (F14): a file whose
 * concurrent edits produce merge conflicts, so a cross-file declaration on it
 * needs lead approval instead of an instant grant. Same rule `scanRepoTree`
 * uses to build a team's `hotFiles` list, exported so default-mode teams
 * (which have no partitioner run) can apply it too.
 */
export function isHotFilePath(projectRelativePath: string): boolean {
  const norm = normalizeOwnershipPath(projectRelativePath)
  if (!norm) return false
  if (HOT_FILE_PATHS.has(norm)) return true
  const base = norm.split('/').pop() ?? ''
  return HOT_FILE_NAMES.has(base)
}

export interface CollabAreaSpec {
  areaId: string
  name: string
  role: string
  owns: string[]
  fileCount: number
  sampleFiles: string[]
  auditTask: string
}

export interface CollabSquadSpec {
  squadId: string
  plannerId: string
  plannerName: string
  plannerRole: string
  isChair: boolean
  workerIds: string[]
  areaNames: string[]
}

export interface CollabPartitionResult {
  areas: CollabAreaSpec[]
  squads: CollabSquadSpec[]
  hotFiles: string[]
  totalFiles: number
}

function slug(raw: string, max = 24): string {
  return (
    (raw ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, max)
      .replace(/-+$/g, '') || 'area'
  )
}

interface ScannedTree {
  files: string[]
  hotFiles: string[]
}

export function scanRepoTree(root: string, maxFiles = 4000): ScannedTree {
  const files: string[] = []
  const hotFiles: string[] = []
  if (!root) return { files, hotFiles }

  const walk = (absDir: string, relPrefix: string, depth: number): void => {
    if (files.length >= maxFiles || depth > 8) return
    let entries: string[] = []
    try {
      entries = readdirSync(absDir)
    } catch {
      return
    }
    entries.sort()
    for (const name of entries) {
      if (files.length >= maxFiles) return
      if (IGNORED_DIRS.has(name) || name.startsWith('.DS_Store')) continue
      const abs = path.join(absDir, name)
      const rel = relPrefix ? `${relPrefix}/${name}` : name
      try {
        const st = statSync(abs)
        if (st.isDirectory()) {
          if (name.startsWith('.') && name !== '.github') continue
          walk(abs, rel, depth + 1)
        } else if (st.isFile()) {
          const norm = normalizeOwnershipPath(rel)
          files.push(norm)
          if (
            HOT_FILE_NAMES.has(name) ||
            norm === 'src/shared/ipc.ts' ||
            norm === 'src/main/contracts.ts' ||
            norm === 'src/preload/index.ts'
          ) {
            hotFiles.push(norm)
          }
        }
      } catch {
        // ignore transient / unreadable entry
      }
    }
  }

  walk(root, '', 0)
  return { files, hotFiles }
}

/**
 * Deterministically partition a project into disjoint areas and size the
 * Planner + Worker squads (at most 5 workers per planner).
 */
export function partitionRepositoryForCollab(input: {
  projectRoot: string
  goal: string
  requestedAreas?: Array<{ name?: string; role?: string; owns?: string[]; task?: string }>
  maxWorkers?: number
}): CollabPartitionResult {
  const maxWorkers = Math.max(1, Math.min(15, input.maxWorkers ?? 10))
  const { files, hotFiles } = scanRepoTree(input.projectRoot)

  let areas: CollabAreaSpec[] = []

  // 1. Honour caller-supplied disjoint areas when valid (strictly enforce non-overlapping ownership)
  if (input.requestedAreas && input.requestedAreas.length > 0) {
    const usedIds = new Set<string>()
    const claimedPatterns: string[] = []
    const patPrefix = (p: string): string => (p === '*' || p === '**' ? '' : p.replace(/\/\*\*?$/, ''))
    const overlaps = (a: string, b: string): boolean => {
      const pa = patPrefix(a)
      const pb = patPrefix(b)
      if (pa === '' || pb === '') return true
      return pa === pb || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`)
    }
    const reqList = input.requestedAreas.slice(0, maxWorkers)
    for (const [idx, req] of reqList.entries()) {
      const name = (req.name ?? '').trim() || `worker-${idx + 1}`
      let areaId = `worker-${slug(name, 18)}`
      for (let k = 2; usedIds.has(areaId); k++) areaId = `worker-${slug(name, 18)}-${k}`
      usedIds.add(areaId)
      const rawOwns = (req.owns ?? [])
        .map((p) => normalizeOwnershipPath(String(p ?? '').trim()))
        .filter(Boolean)
      // Reject overlapping patterns already claimed by an earlier worker (and reject wildcard ** on multi-worker teams)
      const disjointOwns: string[] = []
      for (const pat of rawOwns) {
        if (reqList.length > 1 && (pat === '*' || pat === '**')) continue
        if (claimedPatterns.some((prev) => overlaps(prev, pat))) continue
        if (disjointOwns.some((prev) => overlaps(prev, pat))) continue
        disjointOwns.push(pat)
      }
      let effectiveOwns: string[]
      if (disjointOwns.length > 0) {
        effectiveOwns = disjointOwns
      } else if (reqList.length === 1) {
        effectiveOwns = ['**']
      } else {
        let fallback = `${slug(name, 18)}/**`
        for (let k = 2; claimedPatterns.some((prev) => overlaps(prev, fallback)); k++) {
          fallback = `${slug(name, 18)}-${k}/**`
        }
        effectiveOwns = [fallback]
      }
      claimedPatterns.push(...effectiveOwns)
      const matched = files.filter((f) =>
        effectiveOwns.some((pat) => {
          if (pat === '*' || pat === '**') return true
          const prefix = pat.replace(/\/\*\*?$/, '')
          return f === prefix || f.startsWith(`${prefix}/`)
        })
      )
      areas.push({
        areaId,
        name,
        role: (req.role ?? '').trim() || `Area Worker (${effectiveOwns.join(', ')})`,
        owns: effectiveOwns,
        fileCount: matched.length,
        sampleFiles: matched.slice(0, 8),
        auditTask:
          (req.task ?? '').trim() ||
          `Audit your owned area (${effectiveOwns.join(', ')}) for the task "${input.goal}". Identify existing files (or target directory layout if greenfield), exported symbols/interfaces, invariants, dependencies on other areas, and verification commands, then submit your structured Area Dossier and hold.`
      })
    }
  }

  // 2. Otherwise deterministically partition from the repository file tree
  if (areas.length === 0) {
    const buckets = new Map<string, { label: string; role: string; patterns: string[]; files: string[] }>()
    const addToBucket = (key: string, label: string, role: string, pattern: string, file: string): void => {
      let b = buckets.get(key)
      if (!b) {
        b = { label, role, patterns: [pattern], files: [] }
        buckets.set(key, b)
      } else if (!b.patterns.includes(pattern)) {
        b.patterns.push(pattern)
      }
      b.files.push(file)
    }

    const hasSrc = files.some((f) => f.startsWith('src/'))
    for (const f of files) {
      const parts = f.split('/')
      if (hasSrc && parts[0] === 'src' && parts.length >= 3) {
        const sub = parts[1]!
        // Split large `src/main` or `src/renderer` into meaningful domain slices if possible
        if ((sub === 'main' || sub === 'renderer') && parts.length >= 4 && files.length > 40) {
          const domain = parts[2]!
          const key = `src/${sub}/${domain}`
          addToBucket(key, `${sub}-${domain}`, `Area Worker: src/${sub}/${domain}`, `src/${sub}/${domain}/**`, f)
        } else {
          const key = `src/${sub}`
          addToBucket(key, `src-${sub}`, `Area Worker: src/${sub}`, `src/${sub}/**`, f)
        }
      } else if (parts.length >= 2) {
        const top = parts[0]!
        addToBucket(top, top, `Area Worker: ${top}`, `${top}/**`, f)
      } else {
        addToBucket('root-config', 'root-config', 'Area Worker: root & config files', f, f)
      }
    }

    // Coalesce smallest buckets if there are more buckets than maxWorkers
    const sorted = [...buckets.values()].sort((a, b) => b.files.length - a.files.length)
    const kept = sorted.slice(0, maxWorkers)
    if (sorted.length > maxWorkers && kept.length > 0) {
      const overflow = sorted.slice(maxWorkers)
      const tail = kept[kept.length - 1]!
      for (const extra of overflow) {
        tail.files.push(...extra.files)
        for (const pat of extra.patterns) {
          if (!tail.patterns.includes(pat)) tail.patterns.push(pat)
        }
      }
    }

    // Greenfield / empty repository fallback: cover the entire workspace ('**') so workers can scaffold any file
    if (kept.length === 0) {
      kept.push({
        label: 'app-core',
        role: 'Area Worker: full project scaffold & core modules',
        patterns: ['**'],
        files: []
      })
    }

    const usedIds = new Set<string>()
    areas = kept.map((b) => {
      let areaId = `worker-${slug(b.label, 18)}`
      for (let k = 2; usedIds.has(areaId); k++) areaId = `worker-${slug(b.label, 18)}-${k}`
      usedIds.add(areaId)
      const owns = b.patterns.length > 0 ? [...b.patterns] : ['**']
      return {
        areaId,
        name: b.label,
        role: b.role,
        owns,
        fileCount: b.files.length,
        sampleFiles: b.files.slice(0, 8),
        auditTask: [
          `Audit your owned area (${owns.join(', ')}) for the goal: "${input.goal}".`,
          b.files.length > 0
            ? `Discovered files (${b.files.length} total): ${b.files.slice(0, 8).join(', ')}.`
            : 'The project directory currently has no source files in this slice (greenfield). Inspect the directory state and report the exact files and module interfaces that must be created.',
          'Explore your area immediately (read-only during Audit), build your durable Area Dossier (key files, symbols/signatures, cross-area dependencies, risks, and verification commands), call `collab_submit_dossier` to send your report to your Squad Planner, and enter Hold.'
        ]
          .filter(Boolean)
          .join(' ')
      }
    })
  }

  // 3. Group workers into squads of at most COLLAB_MAX_WORKERS_PER_PLANNER (5) per Planner
  const squads: CollabSquadSpec[] = []
  const totalPlans = Math.max(1, Math.ceil(areas.length / COLLAB_MAX_WORKERS_PER_PLANNER))
  for (let p = 0; p < totalPlans; p++) {
    const slice = areas.slice(p * COLLAB_MAX_WORKERS_PER_PLANNER, (p + 1) * COLLAB_MAX_WORKERS_PER_PLANNER)
    const isChair = p === 0
    const squadNum = p + 1
    const plannerId = isChair ? 'planner-chair' : `planner-${squadNum}`
    const plannerName = isChair ? 'planner-chair' : `planner-${squadNum}`
    squads.push({
      squadId: `squad-${squadNum}`,
      plannerId,
      plannerName,
      plannerRole: isChair
        ? `Chair Planner (Squad ${squadNum}: ${slice.map((a) => a.name).join(', ')})`
        : `Squad ${squadNum} Planner (${slice.map((a) => a.name).join(', ')})`,
      isChair,
      workerIds: slice.map((a) => a.areaId),
      areaNames: slice.map((a) => a.name)
    })
  }

  return {
    areas,
    squads,
    hotFiles,
    totalFiles: files.length
  }
}
