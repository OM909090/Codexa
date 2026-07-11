import { useState } from 'react'
import { FileStack, ChevronRight } from 'lucide-react'
import { useArtifacts } from '../hooks/useArtifacts'
import './ArtifactsBar.css'

/**
 * A compact strip of the shared artifacts agents produced in this workspace —
 * the durable hand-off surface made visible. Click an artifact to preview its
 * latest content inline. Renders nothing when there are no artifacts, so it
 * stays out of the way until subagents actually produce work.
 */
export function ArtifactsBar({ scope }: { scope: string }) {
  const { artifacts } = useArtifacts(scope)
  const [openId, setOpenId] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState(false)

  if (artifacts.length === 0) return null
  const open = openId ? artifacts.find((a) => a.id === openId) : undefined

  return (
    <div className="cdx-arts">
      <button className="cdx-arts__head" onClick={() => setCollapsed((v) => !v)} aria-expanded={!collapsed}>
        <ChevronRight size={12} className={`cdx-arts__chev ${collapsed ? '' : 'open'}`} />
        <FileStack size={12} />
        <span>Shared artifacts</span>
        <span className="cdx-arts__count">{artifacts.length}</span>
      </button>
      {!collapsed && (
        <>
          <div className="cdx-arts__chips">
            {artifacts.map((a) => (
              <button
                key={a.id}
                className={`cdx-arts__chip ${openId === a.id ? 'active' : ''}`}
                title={`${a.name} — v${a.version}${a.producer ? ` · by ${a.producer}` : ''}`}
                onClick={() => setOpenId(openId === a.id ? null : a.id)}
              >
                <span className="cdx-arts__name">{a.name}</span>
                <span className="cdx-arts__v">v{a.version}</span>
              </button>
            ))}
          </div>
          {open && (
            <div className="cdx-arts__view">
              <div className="cdx-arts__view-head">
                {open.name}
                {open.kind && <span className="cdx-arts__kind">{open.kind}</span>}
              </div>
              <pre className="cdx-arts__content">{open.content}</pre>
            </div>
          )}
        </>
      )}
    </div>
  )
}
