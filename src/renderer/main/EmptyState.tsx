import { useState } from 'react'
import { ChevronDown, Folder, Mic } from 'lucide-react'
import './EmptyState.css'

interface ModelOption {
  id: string
  label: string
  description?: string
}

interface LocationOption {
  id: string
  label: string
}

interface Props {
  /** Current agent / workspace name shown above the input. */
  agentName: string
  /** Available models to switch between. */
  models: ModelOption[]
  /** Currently selected model. */
  activeModelId: string
  /** Available locations (Local, Remote, etc). */
  locations: LocationOption[]
  /** Currently selected location. */
  activeLocationId: string
  /** Submit handler — receives the input value. */
  onSubmit: (value: string) => void
  /** Selection handlers. */
  onSelectModel: (id: string) => void
  onSelectLocation: (id: string) => void
  /** Voice toggle. */
  onToggleVoice: () => void
  /** Optional: shows whether voice is currently active. */
  voiceActive?: boolean
}

/**
 * EmptyState — the centered welcome surface when no conversation is active.
 *
 * Layout (matches reference):
 *       ┌─────────────────────────────┐
 *       │ 📁 antigravity ▼            │
 *       ├─────────────────────────────┤
 *       │ Ask anything, @ to mention, │
 *       │ / for actions               │
 *       │ [+ Gemini 3.5 Flash (High)▼]│
 *       │                       [🎤]  │
 *       └─────────────────────────────┘
 *       [📁 Local ▼]
 */
export function EmptyState({
  agentName,
  models,
  activeModelId,
  locations,
  activeLocationId,
  onSubmit,
  onSelectModel,
  onSelectLocation,
  onToggleVoice,
  voiceActive,
}: Props) {
  const [value, setValue] = useState('')
  const [modelOpen, setModelOpen] = useState(false)
  const [locationOpen, setLocationOpen] = useState(false)

  const activeModel = models.find((m) => m.id === activeModelId) ?? models[0]
  const activeLocation = locations.find((l) => l.id === activeLocationId) ?? locations[0]

  const handleSubmit = () => {
    const trimmed = value.trim()
    if (!trimmed) return
    onSubmit(trimmed)
    setValue('')
  }

  return (
    <div className="empty-state">
      {/* Agent selector pill */}
      <button className="empty-state__agent" type="button">
        <Folder size={12} />
        <span>{agentName}</span>
        <ChevronDown size={12} />
      </button>

      {/* Main input — large, roomy, with model selector + mic inside */}
      <div className="empty-state__input-wrap">
        <textarea
          className="empty-state__input"
          placeholder="Ask anything, @ to mention, / for actions"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              handleSubmit()
            }
          }}
          rows={2}
          aria-label="Ask anything"
        />

        <div className="empty-state__controls">
          <div className="empty-state__dropdown-wrap">
            <button
              className="empty-state__dropdown"
              onClick={() => setModelOpen((v) => !v)}
              aria-haspopup="listbox"
              aria-expanded={modelOpen}
              type="button"
            >
              <PlusCircle />
              <span>{activeModel?.label ?? 'Select model'}</span>
              <ChevronDown size={12} />
            </button>
            {modelOpen && (
              <div className="empty-state__menu" role="listbox">
                {models.map((m) => (
                  <button
                    key={m.id}
                    className={`empty-state__menu-item ${
                      m.id === activeModelId ? 'is-active' : ''
                    }`}
                    onClick={() => {
                      onSelectModel(m.id)
                      setModelOpen(false)
                    }}
                    role="option"
                    aria-selected={m.id === activeModelId}
                    type="button"
                  >
                    <span className="empty-state__menu-label">{m.label}</span>
                    {m.description && (
                      <span className="empty-state__menu-desc">{m.description}</span>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>

          <button
            className={`empty-state__mic ${voiceActive ? 'is-active' : ''}`}
            onClick={onToggleVoice}
            aria-label={voiceActive ? 'Stop voice' : 'Start voice'}
            type="button"
          >
            <Mic size={14} />
          </button>
        </div>
      </div>

      {/* Location selector — separate pill below the input */}
      <div className="empty-state__dropdown-wrap">
        <button
          className="empty-state__location"
          onClick={() => setLocationOpen((v) => !v)}
          aria-haspopup="listbox"
          aria-expanded={locationOpen}
          type="button"
        >
          <Folder size={12} />
          <span>{activeLocation?.label ?? 'Local'}</span>
          <ChevronDown size={12} />
        </button>
        {locationOpen && (
          <div className="empty-state__menu empty-state__menu--down" role="listbox">
            {locations.map((l) => (
              <button
                key={l.id}
                className={`empty-state__menu-item ${
                  l.id === activeLocationId ? 'is-active' : ''
                }`}
                onClick={() => {
                  onSelectLocation(l.id)
                  setLocationOpen(false)
                }}
                role="option"
                aria-selected={l.id === activeLocationId}
                type="button"
              >
                <span className="empty-state__menu-label">{l.label}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

/** Tiny inline "+" glyph for the model pill — keeps the visual light. */
function PlusCircle() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
      <circle cx="6" cy="6" r="5.5" stroke="currentColor" strokeWidth="1" />
      <line x1="6" y1="3.5" x2="6" y2="8.5" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
      <line x1="3.5" y1="6" x2="8.5" y2="6" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
    </svg>
  )
}
export type { ModelOption, LocationOption }

