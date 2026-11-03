import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileService } from '../main/services/FileService'
import { PathValidator } from '../main/security/PathValidator'
import { OperationalLimits } from '../shared/settings'
import { mediaKindForPath, mimeForPath } from '../shared/fileKind'
import {
  collectRows,
  countVisibleFiles,
  filterFileTree,
  isHiddenName,
  isValidEntryName,
  joinPath,
  listingFingerprint,
  pruneHidden,
  removeNode,
  replaceChildren,
  selectRange,
  sortFileNodes,
  uniqueCopyName,
  type TreeRow
} from '../shared/fileTree'
import type { FileNode } from '../shared/ipc'

/**
 * THE EXPLORER — the lazy file tree of the Code workspace.
 *
 * Two halves are covered here:
 *
 * 1. The PURE tree helpers (`src/shared/fileTree.ts`) — the semantics the
 *    explorer, the filter and the keyboard navigation all agree on.
 * 2. The BACKEND read/write primitives (`FileService.listDir` / `.rename`)
 *    against a real temp directory, because the properties that matter are
 *    filesystem properties: a folder that cannot be read must REPORT that
 *    (an unreadable folder must never look like an empty one), a rename must
 *    never clobber an existing target, and a listing must carry the metadata
 *    the explorer's detail column shows.
 */

describe('explorer tree helpers', () => {
  const tree: FileNode[] = [
    {
      name: 'src',
      path: '/r/src',
      type: 'dir',
      children: [
        { name: 'index.ts', path: '/r/src/index.ts', type: 'file' },
        { name: 'App.css', path: '/r/src/App.css', type: 'file' }
      ]
    },
    { name: 'README.md', path: '/r/README.md', type: 'file' },
    {
      name: 'docs',
      path: '/r/docs',
      type: 'dir',
      children: [{ name: 'guide.md', path: '/r/docs/guide.md', type: 'file' }]
    }
  ]

  it('sorts folders first, then files, case-insensitively', () => {
    const input: FileNode[] = [
      { name: 'zeta.ts', path: '/r/zeta.ts', type: 'file' },
      { name: 'Beta.ts', path: '/r/Beta.ts', type: 'file' },
      { name: 'alpha.ts', path: '/r/alpha.ts', type: 'file' },
      { name: 'src', path: '/r/src', type: 'dir' },
      { name: 'docs', path: '/r/docs', type: 'dir' }
    ]
    const sorted = sortFileNodes(input)
    expect(sorted.map((n) => n.name)).toEqual(['docs', 'src', 'alpha.ts', 'Beta.ts', 'zeta.ts'])
    // The input is not mutated.
    expect(input.map((n) => n.name)).toEqual(['zeta.ts', 'Beta.ts', 'alpha.ts', 'src', 'docs'])
  })

  it('hides dot-files on request, recursively', () => {
    const withHidden: FileNode[] = [
      { name: '.git', path: '/r/.git', type: 'dir', children: [] },
      {
        name: 'src',
        path: '/r/src',
        type: 'dir',
        children: [
          { name: '.env', path: '/r/src/.env', type: 'file' },
          { name: 'index.ts', path: '/r/src/index.ts', type: 'file' }
        ]
      },
      { name: '.npmrc', path: '/r/.npmrc', type: 'file' },
      { name: 'index.ts', path: '/r/index.ts', type: 'file' }
    ]
    expect(isHiddenName('.env')).toBe(true)
    expect(isHiddenName('index.ts')).toBe(false)
    const visible = pruneHidden(withHidden)
    expect(visible.map((n) => n.name)).toEqual(['src', 'index.ts'])
    expect(visible[0]?.children?.map((n) => n.name)).toEqual(['index.ts'])
  })

  it('replaces a directory\'s children in place, immutably', () => {
    const next = replaceChildren(tree, '/r/src', [{ name: 'new.ts', path: '/r/src/new.ts', type: 'file' }])
    expect(next).not.toBe(tree)
    expect(next[0]?.children?.map((n) => n.name)).toEqual(['new.ts'])
    // Untouched branches keep their identity (no needless re-render).
    expect(next[2]).toBe(tree[2])
    // An unknown directory changes nothing at all.
    expect(replaceChildren(tree, '/r/nope', [])).toBe(tree)
  })

  it('removes a node from the tree', () => {
    const next = removeNode(tree, '/r/README.md')
    expect(next.map((n) => n.name)).toEqual(['src', 'docs'])
    expect(removeNode(tree, '/r/src/index.ts').find((n) => n.name === 'src')?.children?.map((n) => n.name)).toEqual([
      'App.css'
    ])
  })

  it('collects only the VISIBLE rows — a collapsed folder hides its children', () => {
    const open = (p: string): boolean => p === '/r/src'
    const rows = collectRows(tree, open)
    expect(rows.map((r) => r.path)).toEqual(['/r/src', '/r/src/index.ts', '/r/src/App.css', '/r/README.md', '/r/docs'])
    expect(rows[1]?.depth).toBe(1)
    // Nothing is expanded → only the top level.
    expect(collectRows(tree, () => false).map((r) => r.path)).toEqual(['/r/src', '/r/README.md', '/r/docs'])
  })

  it('collects rows from a LAZY listing (children resolved on demand)', () => {
    // The lazy explorer holds per-directory listings, not a complete tree.
    const listings: Record<string, FileNode[]> = {
      '/r/src': [
        { name: 'index.ts', path: '/r/src/index.ts', type: 'file' },
        { name: 'deep', path: '/r/src/deep', type: 'dir' }
      ],
      '/r/src/deep': [{ name: 'x.ts', path: '/r/src/deep/x.ts', type: 'file' }]
    }
    const childrenOf = (n: FileNode): FileNode[] | undefined => listings[n.path]
    const rows = collectRows(tree, (p) => p === '/r/src' || p === '/r/src/deep', childrenOf)
    expect(rows.map((r) => r.path)).toEqual([
      '/r/src',
      '/r/src/index.ts',
      '/r/src/deep',
      '/r/src/deep/x.ts',
      '/r/README.md',
      '/r/docs'
    ])
  })

  it('fingerprints a listing so an unchanged re-read is a no-op', () => {
    const a: FileNode[] = [{ name: 'a.ts', path: '/r/a.ts', type: 'file', size: 10, modified: 5 }]
    const b: FileNode[] = [{ name: 'a.ts', path: '/r/a.ts', type: 'file', size: 10, modified: 5 }]
    const changed: FileNode[] = [{ name: 'a.ts', path: '/r/a.ts', type: 'file', size: 11, modified: 5 }]
    expect(listingFingerprint(a)).toBe(listingFingerprint(b))
    expect(listingFingerprint(a)).not.toBe(listingFingerprint(changed))
    expect(listingFingerprint(a)).not.toBe(listingFingerprint([]))
  })

  it('rejects an entry name that is really a path', () => {
    expect(isValidEntryName('index.ts')).toBe(true)
    expect(isValidEntryName('my folder')).toBe(true)
    expect(isValidEntryName('')).toBe(false)
    expect(isValidEntryName('   ')).toBe(false)
    expect(isValidEntryName('.')).toBe(false)
    expect(isValidEntryName('..')).toBe(false)
    expect(isValidEntryName('../escape')).toBe(false)
    expect(isValidEntryName('a/b')).toBe(false)
    expect(isValidEntryName('a\\b')).toBe(false)
    expect(joinPath('/r', 'a.ts')).toBe('/r/a.ts')
    expect(joinPath('/r/', 'a.ts')).toBe('/r/a.ts')
  })

  it('keeps the existing filter semantics (frozen)', () => {
    expect(filterFileTree(tree, '')).toBe(tree)
    expect(countVisibleFiles(filterFileTree(tree, 'INDEX'))).toBe(1)
    expect(countVisibleFiles(filterFileTree(tree, '.md'))).toBe(2)
    expect(filterFileTree(tree, 'docs').map((n) => n.name)).toEqual(['docs'])
    expect(filterFileTree(tree, 'zzz-no-such-file')).toEqual([])
  })
})

describe('media kinds (the preview classification)', () => {
  it('classifies the files a text editor cannot show', () => {
    expect(mediaKindForPath('/r/photo.png')).toBe('image')
    expect(mediaKindForPath('/r/photo.JPG')).toBe('image')
    expect(mediaKindForPath('/r/clip.mp4')).toBe('video')
    expect(mediaKindForPath('/r/clip.webm')).toBe('video')
    expect(mediaKindForPath('/r/song.mp3')).toBe('audio')
    expect(mediaKindForPath('/r/song.flac')).toBe('audio')
  })

  it('leaves ordinary source files alone', () => {
    expect(mediaKindForPath('/r/index.ts')).toBeNull()
    expect(mediaKindForPath('/r/README.md')).toBeNull()
    expect(mediaKindForPath('/r/Makefile')).toBeNull()
    expect(mediaKindForPath(null)).toBeNull()
  })

  it('keeps SVG as editable TEXT (it is XML, not a binary)', () => {
    // The agent's document viewer treats SVG as an image; the code workspace
    // must not — a developer opens an SVG to EDIT it.
    expect(mediaKindForPath('/r/logo.svg')).toBeNull()
  })

  it('maps each kind to a MIME type the browser can render', () => {
    expect(mimeForPath('/r/a.png', 'image')).toBe('image/png')
    expect(mimeForPath('/r/a.webp', 'image')).toBe('image/webp')
    expect(mimeForPath('/r/a.jpg', 'image')).toBe('image/jpeg')
    expect(mimeForPath('/r/a.wav', 'audio')).toBe('audio/wav')
    expect(mimeForPath('/r/a.mp3', 'audio')).toBe('audio/mpeg')
    expect(mimeForPath('/r/a.webm', 'video')).toBe('video/webm')
    expect(mimeForPath('/r/a.mp4', 'video')).toBe('video/mp4')
  })
})

describe('selection and clipboard helpers', () => {
  const rows: TreeRow[] = [
    { path: '/r/a.ts', name: 'a.ts', type: 'file', depth: 0 },
    { path: '/r/b.ts', name: 'b.ts', type: 'file', depth: 0 },
    { path: '/r/c.ts', name: 'c.ts', type: 'file', depth: 0 },
    { path: '/r/d.ts', name: 'd.ts', type: 'file', depth: 0 }
  ]

  it('takes a shift/click range in VISIBLE order, both ways round', () => {
    expect(selectRange(rows, '/r/a.ts', '/r/c.ts')).toEqual(['/r/a.ts', '/r/b.ts', '/r/c.ts'])
    // Backwards: the range still covers the same rows, in visible order.
    expect(selectRange(rows, '/r/c.ts', '/r/a.ts')).toEqual(['/r/a.ts', '/r/b.ts', '/r/c.ts'])
  })

  it('collapses to the clicked row when the anchor is gone', () => {
    // A stale anchor (a file that was deleted) must never select a surprise
    // set of files.
    expect(selectRange(rows, '/r/gone.ts', '/r/c.ts')).toEqual(['/r/c.ts'])
    expect(selectRange(rows, null, '/r/b.ts')).toEqual(['/r/b.ts'])
  })

  it('never overwrites on copy — it suffixes the name', () => {
    const taken = new Set(['notes.md', 'notes (copy).md'])
    expect(uniqueCopyName('other.md', taken)).toBe('other.md')
    expect(uniqueCopyName('notes.md', taken)).toBe('notes (copy 2).md')
    expect(uniqueCopyName('README', taken)).toBe('README')
    // A name with no extension still works.
    const taken2 = new Set(['makefile'])
    expect(uniqueCopyName('makefile', taken2)).toBe('makefile (copy)')
  })
})

describe('FileService.listDir / rename (the explorer\'s backend)', () => {
  let root: string
  let svc: FileService

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'cdx-explorer-'))
    mkdirSync(join(root, 'src'), { recursive: true })
    mkdirSync(join(root, 'docs'), { recursive: true })
    writeFileSync(join(root, 'README.md'), 'hello')
    writeFileSync(join(root, 'src', 'index.ts'), 'export {}\n')
    const v = new PathValidator()
    v.grantRoot(root)
    const limits = OperationalLimits.parse({
      fileReadMaxBytes: 1024 * 1024,
      treeMaxDepth: 8,
      treeMaxNodes: 4000
    })
    svc = new FileService(v, () => limits)
  })

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('lists ONE directory, folders first, with file metadata', async () => {
    const listing = await svc.listDir(root)
    expect(listing.error).toBeUndefined()
    expect(listing.nodes.map((n) => n.name)).toEqual(['docs', 'src', 'README.md'])
    const readme = listing.nodes.find((n) => n.name === 'README.md')
    expect(readme?.type).toBe('file')
    expect(readme?.size).toBe(5)
    expect(typeof readme?.modified).toBe('number')
    // A directory is NOT stat-ed for size — only files carry metadata.
    const docs = listing.nodes.find((n) => n.name === 'docs')
    expect(docs?.type).toBe('dir')
    expect(docs?.size).toBeUndefined()
  })

  it('does not descend into a folder — the listing is one level', async () => {
    const listing = await svc.listDir(root)
    const docs = listing.nodes.find((n) => n.name === 'docs')
    expect(docs?.children).toBeUndefined()
  })

  it('REPORTS an unreadable folder instead of showing it as empty', async () => {
    // A folder that cannot be listed must not be indistinguishable from an
    // empty one — the explorer renders it as an inline error node.
    const locked = join(root, 'locked')
    mkdirSync(locked, { recursive: true })
    writeFileSync(join(locked, 'x.txt'), 'x')
    chmodSync(locked, 0o000)
    try {
      const listing = await svc.listDir(locked)
      // Running as root defeats the permission bits — then the folder is
      // simply readable and the assertion below does not apply.
      if (listing.error === undefined) {
        expect(listing.nodes.map((n) => n.name)).toEqual(['x.txt'])
      } else {
        expect(listing.error).toMatch(/permission denied|not found/i)
        expect(listing.nodes).toEqual([])
      }
    } finally {
      chmodSync(locked, 0o755)
    }
  })

  it('renames a file and refuses to clobber an existing target', async () => {
    await svc.rename(join(root, 'README.md'), join(root, 'README2.md'))
    const listing = await svc.listDir(root)
    expect(listing.nodes.map((n) => n.name)).toContain('README2.md')
    expect(listing.nodes.map((n) => n.name)).not.toContain('README.md')

    writeFileSync(join(root, 'taken.md'), 'x')
    await expect(svc.rename(join(root, 'README2.md'), join(root, 'taken.md'))).rejects.toThrow(/already exists/)
    // The source survives a refused rename.
    const after = await svc.listDir(root)
    expect(after.nodes.map((n) => n.name)).toContain('README2.md')
  })

  it('refuses a rename that escapes the granted root', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'cdx-explorer-out-'))
    try {
      await expect(svc.rename(join(root, 'README2.md'), join(outside, 'stolen.md'))).rejects.toThrow()
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('reads a media file as BYTES with the right MIME type (the preview path)', async () => {
    // A tiny valid PNG header — the bytes are what the renderer turns into a
    // Blob URL, so they must survive the trip intact.
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
    writeFileSync(join(root, 'pic.png'), png)
    const res = await svc.readMedia(join(root, 'pic.png'), 'image')
    expect(res.mime).toBe('image/png')
    expect(res.size).toBe(png.length)
    expect(res.bytes).toBeInstanceOf(Uint8Array)
    expect(Buffer.from(res.bytes).equals(png)).toBe(true)
  })

  it('refuses a media read outside the granted root', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'cdx-explorer-out-'))
    try {
      writeFileSync(join(outside, 'secret.png'), 'x')
      await expect(svc.readMedia(join(outside, 'secret.png'), 'image')).rejects.toThrow()
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('copies a file and a whole folder, and never clobbers', async () => {
    writeFileSync(join(root, 'copy-me.txt'), 'hello')
    mkdirSync(join(root, 'tree', 'nested'), { recursive: true })
    writeFileSync(join(root, 'tree', 'nested', 'deep.txt'), 'deep')

    await svc.copy(join(root, 'copy-me.txt'), join(root, 'copy-me-2.txt'))
    expect(readFileSync(join(root, 'copy-me-2.txt'), 'utf8')).toBe('hello')
    // The source is untouched by a copy.
    expect(readFileSync(join(root, 'copy-me.txt'), 'utf8')).toBe('hello')

    await svc.copy(join(root, 'tree'), join(root, 'tree-copy'))
    expect(readFileSync(join(root, 'tree-copy', 'nested', 'deep.txt'), 'utf8')).toBe('deep')

    // An existing target is never overwritten.
    await expect(svc.copy(join(root, 'copy-me.txt'), join(root, 'copy-me-2.txt'))).rejects.toThrow(/already exists/)
    // A folder cannot be copied into itself.
    await expect(svc.copy(join(root, 'tree'), join(root, 'tree', 'inner'))).rejects.toThrow(/itself/)
  })

  it('refuses a copy that escapes the granted root', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'cdx-explorer-out-'))
    try {
      writeFileSync(join(root, 'escape.txt'), 'x')
      await expect(svc.copy(join(root, 'escape.txt'), join(outside, 'stolen.txt'))).rejects.toThrow()
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})
