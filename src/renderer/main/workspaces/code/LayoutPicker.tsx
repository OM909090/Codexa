import { ARRANGEMENTS, useLayoutStore } from './stores/layoutStore'

const PANEL_LABELS: Record<string, string> = {
  files: 'Files',
  editor: 'Editor',
  agent: 'Agent',
  inspector: 'Inspector',
  pipeline: 'Pipelines'
}

function PanelIcon({ panel }: { panel: string }) {
  const iconProps = { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const }

  switch (panel) {
    case 'files':
      return (
        <svg {...iconProps}>
          <path d="M3 7l3-3h5l2 3h8v12H3z" />
        </svg>
      )
    case 'editor':
      return (
        <svg {...iconProps}>
          <path d="M12 20h9" />
          <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
        </svg>
      )
    case 'agent':
      return (
        <svg {...iconProps}>
          <path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z" />
        </svg>
      )
    case 'inspector':
      return (
        <svg {...iconProps}>
          <path d="M1 12s4-8 11-8 11 8-11 8-11-8-11-8z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      )
    case 'pipeline':
      return (
        <svg {...iconProps}>
          <path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z" />
          <path d="M12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z" />
        </svg>
      )
    default:
      return null
  }
}

export function LayoutPicker({ onChoose }: { onChoose?: () => void }) {
  const { setArrangement } = useLayoutStore()

  function choose(id: string) {
    setArrangement(id)
    onChoose?.()
  }

  return (
    <div className="layout-picker-overlay">
      <div className="layout-picker">
        <div className="lp-header">
          <h2 className="lp-title">Choose Your Layout</h2>
          <button className="lp-close" onClick={() => choose('sidekick')} title="Use default">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
        <p className="lp-subtitle">Arrange your panels — switch anytime with Ctrl+L</p>

        <div className="lp-grid">
          {Object.values(ARRANGEMENTS).map((arr) => (
            <button
              key={arr.id}
              className="lp-card"
              onClick={() => choose(arr.id)}
              title={arr.description}
            >
              <div className="lp-preview">
                {(['left', 'center', 'right'] as const).map((pos) => {
                  const panel = arr.positions[pos]
                  return (
                    <div
                      key={pos}
                      className={`lp-panel lp-${panel}`}
                      style={{ flex: pos === 'center' ? 1.4 : 1 }}
                    >
                      <span className="lp-panel-icon">
                        <PanelIcon panel={panel} />
                      </span>
                      <span className="lp-panel-label">{PANEL_LABELS[panel]}</span>
                    </div>
                  )
                })}
              </div>
              <div className="lp-info">
                <span className="lp-name">{arr.name}</span>
                <span className="lp-desc">{arr.description}</span>
              </div>
            </button>
          ))}
        </div>

        <button className="lp-skip" onClick={() => choose('sidekick')}>
          Use default (Sidekick)
        </button>
      </div>
    </div>
  )
}
