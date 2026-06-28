import { useMemo } from 'react'
import { parseMarkdown, type Block, type InlineRun } from './AgentMarkdown'

/**
 * Renders an agent text block. Designed for streaming — every call is pure,
 * memoized, and re-parses the latest accumulator. Color-highlights section
 * icons, syntax-colors code blocks, and renders tables, lists, and quotes.
 */
export function AgentMarkdown({ source }: { source: string }) {
  const blocks = useMemo(() => parseMarkdown(source), [source])
  return (
    <div className="agent-md">
      {blocks.map((b, i) => (
        <BlockView key={i} block={b} />
      ))}
    </div>
  )
}

function BlockView({ block }: { block: Block }) {
  switch (block.type) {
    case 'heading': {
      const Tag = (`h${block.level}`) as 'h1' | 'h2' | 'h3'
      return <Tag className={`md-h md-h${block.level}`}>{block.text.map((r, i) => <Inline key={i} run={r} />)}</Tag>
    }
    case 'paragraph':
      return <p className="md-p">{block.runs.map((r, i) => <Inline key={i} run={r} />)}</p>
    case 'code':
      return <pre className={`md-code lang-${block.lang || 'txt'}`}><code>{block.text}</code></pre>
    case 'quote':
      return <blockquote className="md-quote">{block.runs.map((r, i) => <Inline key={i} run={r} />)}</blockquote>
    case 'rule':
      return <hr className="md-rule" />
    case 'list':
      if (block.ordered) {
        return (
          <ol className="md-ol">
            {block.items.map((it, i) => <li key={i}>{it.map((r, j) => <Inline key={j} run={r} />)}</li>)}
          </ol>
        )
      }
      return (
        <ul className="md-ul">
          {block.items.map((it, i) => <li key={i}>{it.map((r, j) => <Inline key={j} run={r} />)}</li>)}
        </ul>
      )
    case 'table':
      return (
        <table className="md-table">
          <thead>
            <tr>{block.head.map((c, i) => <th key={i}>{c.map((r, j) => <Inline key={j} run={r} />)}</th>)}</tr>
          </thead>
          <tbody>
            {block.rows.map((row, i) => (
              <tr key={i}>{row.map((c, j) => <td key={j}>{c.map((r, k) => <Inline key={k} run={r} />)}</td>)}</tr>
            ))}
          </tbody>
        </table>
      )
  }
}

function Inline({ run }: { run: InlineRun }) {
  let el: React.ReactNode = run.text
  if (run.code) el = <code className="md-inline-code">{el}</code>
  if (run.italic) el = <em>{el}</em>
  if (run.bold) el = <strong>{el}</strong>
  if (run.color) el = <span className="md-colored" style={{ color: run.color }}>{el}</span>
  return <>{el}</>
}
