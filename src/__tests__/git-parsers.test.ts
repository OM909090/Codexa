import { describe, expect, it } from 'vitest'
import {
  GRAPH_LOG_FORMAT,
  changeKindOf,
  classifyGitError,
  gitErrorLine,
  isSafeRemoteUrl,
  isSafeRepoPath,
  isSafeRevision,
  mergeChangedFiles,
  parseDecorations,
  parseLogRecords,
  parseNameStatusZ,
  parseNumstatZ,
  parseStatusV2,
  sanitizeGraphQuery
} from '../main/services/gitParsers'

describe('parseStatusV2', () => {
  it('reads branch headers and every entry kind, including paths with spaces', () => {
    const stdout = [
      '# branch.oid 1234567890abcdef1234567890abcdef12345678',
      '# branch.head main',
      '# branch.upstream origin/main',
      '# branch.ab +2 -1',
      '1 .M N... 100644 100644 100644 aaa bbb src/app.ts',
      '1 M. N... 100644 100644 100644 aaa bbb src/staged file.ts',
      '2 R. N... 100644 100644 100644 aaa bbb R100 new name.ts',
      'old name.ts',
      'u UU N... 100644 100644 100644 100644 a b c conflicted.ts',
      '? notes/todo.md',
      ''
    ].join('\0')
    const st = parseStatusV2(stdout)
    expect(st.branch).toBe('main')
    expect(st.upstream).toBe('origin/main')
    expect(st.ahead).toBe(2)
    expect(st.behind).toBe(1)
    expect(st.hasAb).toBe(true)
    expect(st.entries).toEqual([
      { path: 'src/app.ts', x: '.', y: 'M', untracked: false },
      { path: 'src/staged file.ts', x: 'M', y: '.', untracked: false },
      { path: 'new name.ts', oldPath: 'old name.ts', x: 'R', y: '.', untracked: false },
      { path: 'conflicted.ts', x: 'U', y: 'U', untracked: false, conflict: 'UU' },
      { path: 'notes/todo.md', x: '.', y: '.', untracked: true }
    ])
  })

  it('reports a configured upstream that no longer exists as having no ahead/behind header', () => {
    const st = parseStatusV2(['# branch.oid abc', '# branch.head feat', '# branch.upstream origin/feat', ''].join('\0'))
    expect(st.upstream).toBe('origin/feat')
    expect(st.hasAb).toBe(false)
  })
})

describe('numstat and name-status (NUL-delimited)', () => {
  it('parses counts, binary files and rename pairs', () => {
    const numstat = ['3\t1\tsrc/a.ts', '-\t-\timg.png', '2\t0\t', 'old.ts', 'new.ts', ''].join('\0')
    expect(parseNumstatZ(numstat)).toEqual([
      { path: 'src/a.ts', added: 3, removed: 1, binary: false },
      { path: 'img.png', added: 0, removed: 0, binary: true },
      { path: 'new.ts', oldPath: 'old.ts', added: 2, removed: 0, binary: false }
    ])
  })

  it('parses name-status and merges it with the counts', () => {
    const names = parseNameStatusZ(['M', 'src/a.ts', 'R100', 'old.ts', 'new.ts', 'A', 'b.ts', ''].join('\0'))
    expect(names).toEqual([
      { change: 'modified', path: 'src/a.ts' },
      { change: 'renamed', path: 'new.ts', oldPath: 'old.ts' },
      { change: 'added', path: 'b.ts' }
    ])
    const merged = mergeChangedFiles(names, parseNumstatZ(['3\t1\tsrc/a.ts', '0\t0\tb.ts', ''].join('\0')))
    expect(merged.map((f) => [f.path, f.added, f.removed])).toEqual([
      ['src/a.ts', 3, 1],
      ['new.ts', 0, 0],
      ['b.ts', 0, 0]
    ])
  })

  it('maps porcelain letters to change kinds', () => {
    expect(changeKindOf('M')).toBe('modified')
    expect(changeKindOf('.')).toBeNull()
    expect(changeKindOf('U')).toBe('unmerged')
  })
})

describe('log records and decorations', () => {
  const rec = (sha: string, parents: string, subject: string, deco: string) =>
    [sha, parents, 'Ada', 'ada@x.io', '1700000000', '1700000001', subject, deco].join('\x1f') + '\x1e'

  it('parses records with parents, dates and decorations', () => {
    const out = parseLogRecords(
      `${rec('a'.repeat(40), '', 'first', 'HEAD -> refs/heads/main, tag: refs/tags/v1')}\n${rec('b'.repeat(40), 'a'.repeat(40), 'second', '')}`
    )
    expect(out).toHaveLength(2)
    expect(out[0]!.parents).toEqual([])
    expect(out[0]!.authorDate).toBe(1_700_000_000_000)
    expect(out[0]!.refs).toEqual([
      { name: 'HEAD', kind: 'head' },
      { name: 'main', kind: 'local', current: true },
      { name: 'v1', kind: 'tag' }
    ])
    expect(out[1]!.parents).toEqual(['a'.repeat(40)])
  })

  it('skips remote HEAD symbols and keeps remote branches', () => {
    expect(parseDecorations('HEAD -> refs/heads/main, refs/remotes/origin/main, refs/remotes/origin/HEAD, tag: refs/tags/v1.0')).toEqual([
      { name: 'HEAD', kind: 'head' },
      { name: 'main', kind: 'local', current: true },
      { name: 'origin/main', kind: 'remote' },
      { name: 'v1.0', kind: 'tag' }
    ])
  })

  it('declares the format every graph read depends on', () => {
    expect(GRAPH_LOG_FORMAT).toContain('%x1f')
    expect(GRAPH_LOG_FORMAT.endsWith('%x1e')).toBe(true)
  })
})

describe('classifyGitError', () => {
  it.each([
    ['fatal: not a git repository (or any of the parent directories): .git', 'not_repo'],
    ["fatal: Unable to create '/r/.git/index.lock': File exists.", 'lock'],
    ["fatal: Authentication failed for 'https://example.com/r.git/'", 'auth'],
    ["fatal: unable to access 'https://x/': Could not resolve host: x", 'network'],
    [' ! [rejected]        main -> main (non-fast-forward)', 'rejected'],
    ['CONFLICT (content): Merge conflict in a.ts\nAutomatic merge failed; fix conflicts', 'conflict'],
    ['error: Your local changes to the following files would be overwritten by checkout:', 'dirty'],
    ['There is no tracking information for the current branch.', 'no_upstream'],
    ['nothing to commit, working tree clean', 'nothing'],
    ["error: pathspec 'zzz' did not match any file(s) known to git", 'invalid'],
    ['something entirely unexpected', 'unknown']
  ])('%s → %s', (text, code) => {
    expect(classifyGitError(text)).toBe(code)
  })

  it('returns the fatal line without its prefix and skips hints', () => {
    expect(gitErrorLine('hint: pull first\nfatal: nope happened\n')).toBe('nope happened')
  })
})

describe('argument validation', () => {
  it('accepts revisions but never flags, ranges or spaces', () => {
    expect(isSafeRevision('main')).toBe(true)
    expect(isSafeRevision('HEAD~2')).toBe(true)
    expect(isSafeRevision('stash@{0}')).toBe(true)
    expect(isSafeRevision('--force')).toBe(false)
    expect(isSafeRevision('a..b')).toBe(false)
    expect(isSafeRevision('with space')).toBe(false)
  })

  it('keeps repository paths inside the repository', () => {
    expect(isSafeRepoPath('src/a.ts')).toBe(true)
    expect(isSafeRepoPath('../x')).toBe(false)
    expect(isSafeRepoPath('/etc/passwd')).toBe(false)
    expect(isSafeRepoPath('a\0b')).toBe(false)
  })

  it('refuses ext:: remotes and flag-shaped URLs', () => {
    expect(isSafeRemoteUrl('https://github.com/x/y.git')).toBe(true)
    expect(isSafeRemoteUrl('ext::sh -c touch /tmp/x')).toBe(false)
    expect(isSafeRemoteUrl('--upload-pack=evil')).toBe(false)
  })

  it('bounds an untrusted graph query', () => {
    const q = sanitizeGraphQuery({
      scope: 'weird',
      limit: 99_999,
      messageTerms: ['a', 3, '  ', 'b'],
      author: '   ',
      path: 'src/x',
      since: '2026-01-01'
    })
    expect(q.scope).toBeUndefined()
    expect(q.limit).toBe(1000)
    expect(q.skip).toBe(0)
    expect(q.messageTerms).toEqual(['a', 'b'])
    expect(q.author).toBeUndefined()
    expect(q.path).toBe('src/x')
    expect(q.since).toBe('2026-01-01')
  })
})
