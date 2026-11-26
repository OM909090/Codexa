import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseInlineFileRef,
  parseMarkdownFileHref,
  splitTextWithFileLinks
} from './fileLinkParser'

test('parseInlineFileRef recognizes workspace paths, line numbers, bare filenames, and extensionless files', () => {
  assert.deepEqual(parseInlineFileRef('src/App.tsx:42'), {
    path: 'src/App.tsx',
    line: 42,
    label: 'src/App.tsx:42'
  })
  assert.deepEqual(parseInlineFileRef('./src/renderer/main/App.tsx:12:4'), {
    path: './src/renderer/main/App.tsx',
    line: 12,
    col: 4,
    label: './src/renderer/main/App.tsx:12:4'
  })
  assert.deepEqual(parseInlineFileRef('docs/spec.md#L18'), {
    path: 'docs/spec.md',
    line: 18,
    label: 'docs/spec.md#L18'
  })
  assert.deepEqual(parseInlineFileRef('report-2026.pdf'), {
    path: 'report-2026.pdf',
    label: 'report-2026.pdf'
  })
  assert.deepEqual(parseInlineFileRef('Dockerfile'), {
    path: 'Dockerfile',
    label: 'Dockerfile'
  })
  assert.deepEqual(parseInlineFileRef('/Users/alice/notes.md'), {
    path: '/Users/alice/notes.md',
    label: '/Users/alice/notes.md'
  })
})

test('parseInlineFileRef rejects URLs, emails, versions, and JS member expressions', () => {
  assert.equal(parseInlineFileRef('https://example.com/app.js'), null)
  assert.equal(parseInlineFileRef('javascript:alert(1)'), null)
  assert.equal(parseInlineFileRef('alice@example.com'), null)
  assert.equal(parseInlineFileRef('v1.2.3'), null)
  assert.equal(parseInlineFileRef('console.log'), null)
  assert.equal(parseInlineFileRef('process.env'), null)
  assert.equal(parseInlineFileRef('next.js'), null)
  assert.equal(parseInlineFileRef('el.scrollTop'), null)
})

test('parseMarkdownFileHref allows safe local/file:// links and rejects web & javascript schemes', () => {
  assert.deepEqual(parseMarkdownFileHref('src/main/index.ts#L99'), {
    path: 'src/main/index.ts',
    line: 99,
    label: 'src/main/index.ts#L99'
  })
  assert.deepEqual(parseMarkdownFileHref('file:///Users/me/my%20report.pdf'), {
    path: '/Users/me/my report.pdf',
    label: '/Users/me/my report.pdf'
  })
  assert.equal(parseMarkdownFileHref('https://openai.com/index.html'), null)
  assert.equal(parseMarkdownFileHref('javascript:alert(1)'), null)
  assert.equal(parseMarkdownFileHref('data:text/html,<script>alert(1)</script>'), null)
  assert.equal(parseMarkdownFileHref('mailto:test@example.com'), null)
})

test('splitTextWithFileLinks extracts file links from prose while preserving punctuation and ignoring URLs', () => {
  const segs = splitTextWithFileLinks(
    'Updated src/App.tsx:42 and saved summary.pdf. See https://example.com/file.ts or console.log for details.'
  )
  const files = segs.filter((s) => s.type === 'file').map((s) => s.ref)
  assert.deepEqual(files, [
    { path: 'src/App.tsx', line: 42, label: 'src/App.tsx:42' },
    { path: 'summary.pdf', label: 'summary.pdf' }
  ])
  // Reassembling raw + text yields exact original string
  const rebuilt = segs.map((s) => (s.type === 'text' ? s.value : s.raw)).join('')
  assert.equal(
    rebuilt,
    'Updated src/App.tsx:42 and saved summary.pdf. See https://example.com/file.ts or console.log for details.'
  )
})
