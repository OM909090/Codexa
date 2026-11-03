import { useMemo, useRef, useState } from 'react'
import { FileStack, ChevronRight } from 'lucide-react'
import { useArtifacts } from '../hooks/useArtifacts'
import './ArtifactsBar.css'

/**
 * A compact strip of the shared artifacts agents produced in this workspace —
 * the durable hand-off surface made visible. Click an artifact to preview its
 * latest content inline. Renders nothing when there are no artifacts, so it
 * stays out of the way until subagents actually produce work.
 *
 * ONLY the artifacts touched during THIS session are shown. The store is
 * durable, so a workspace that produced artifacts days ago still had them
 * listed — a row of stale chips above the chat input that the owner never
 * created in this conversation (and that says nothing about what is running
 * now).
 */
export function ArtifactsBar({ scope }: { scope: string }) {
  const { artifacts } = useArtifacts(scope)
  const [openId, setOpenId] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState(false)
  // When this view opened — artifacts older than that belong to a previous run.
  const sessionStart = useRef(Date.now())

  const visible = useMemo(
    () => artifacts.filter((a) => (a.updatedAt ?? a.createdAt) >= sessionStart.current),
    [artifacts]
  )

  if (visible.length === 0) return null
  const open = openId ? visible.find((a) => a.id === openId) : undefined

  return (
    <div className="cdx-arts">
      <button className="cdx-arts__head" onClick={() => setCollapsed((v) => !v)} aria-expanded={!collapsed}>
        <ChevronRight size={12} className={`cdx-arts__chev ${collapsed ? '' : 'open'}`} />
        <FileStack size={12} />
        <span>Shared artifacts</span>
        <span className="cdx-arts__count">{visible.length}</span>
      </button>
      {!collapsed && (
        <>
          <div className="cdx-arts__chips">
            {visible.map((a) => (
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
