import { useState, useRef, useEffect } from 'react'
import type { ModelInfo, ThinkingLevel } from '../../llm/types'
import { PROVIDER_STYLES, THINKING_LEVELS, formatPrice } from '../shared/modelConstants'
import { useClickOutside } from '../shared/useClickOutside'
import { coerceThinkingLevelForModel, isThinkingEnabled } from '../../utils/thinking'

interface ModelPickerProps {
  models: ModelInfo[]
  selectedModel: ModelInfo
  thinkingLevel: ThinkingLevel
  onModelChange: (model: ModelInfo) => void
  onThinkingLevelChange: (level: ThinkingLevel) => void
  compact?: boolean
}

export function ModelPicker({
  models,
  selectedModel,
  thinkingLevel,
  onModelChange,
  onThinkingLevelChange,
  compact = false,
}: ModelPickerProps) {
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<'models' | 'thinking'>('models')
  const [search, setSearch] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  useClickOutside(ref, () => setOpen(false), open)

  useEffect(() => {
    if (open) setTimeout(() => searchRef.current?.focus(), 50)
  }, [open])

  const filtered = search
    ? models.filter(m => m.name.toLowerCase().includes(search.toLowerCase()) || m.provider.toLowerCase().includes(search.toLowerCase()))
    : models

  const grouped = filtered.reduce<Record<string, ModelInfo[]>>((acc, m) => {
    ;(acc[m.provider] ??= []).push(m)
    return acc
  }, {})

  const ps = PROVIDER_STYLES[selectedModel?.provider] ?? PROVIDER_STYLES.custom
  const visibleThinkingLevel = coerceThinkingLevelForModel(thinkingLevel, selectedModel)
  const supportsThinking = selectedModel?.capabilities.supportsThinking ?? false

  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => { setOpen(!open); setSearch('') }}
        className={`flex items-center gap-1 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] transition-all duration-150 ${
          compact ? 'px-1.5 py-0.5 text-[10px] max-w-[110px]' : 'px-2 py-1 text-[11px]'
        }`}
      >
        {!compact && <span className="dot" style={{ background: ps.dot, width: 5, height: 5 }} />}
        <span className={`font-medium truncate ${compact ? 'max-w-[90px]' : 'max-w-[100px]'}`}>{selectedModel?.name ?? 'No model'}</span>
        {isThinkingEnabled(visibleThinkingLevel, selectedModel) && (
          <span className="px-1 py-0.5 rounded text-[9px] font-medium bg-[var(--accent-blue-soft)] text-[var(--text-primary)]">
            think
          </span>
        )}
        <svg className={`w-3 h-3 text-[var(--text-faint)] transition-transform duration-200 ${open ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {open && (
        <div className="absolute bottom-full mb-1 left-0 w-80 rounded-xl glass border border-[var(--border-default)] shadow-2xl shadow-black/40 overflow-hidden z-50 animate-scale-in">
          <div className="flex border-b border-[var(--border-default)]">
            {(['models', 'thinking'] as const).map((t) => (
              <button
                key={t}
                onClick={() => setTab(t)}
                className={`relative flex-1 py-2 text-[11px] font-medium transition-all duration-150 ${
                  tab === t
                    ? 'text-[var(--text-primary)]'
                    : 'text-[var(--text-faint)] hover:text-[var(--text-secondary)]'
                }`}
              >
                {t === 'models' ? 'Models' : 'Thinking'}
                {tab === t && (
                  <span className="absolute bottom-0 left-4 right-4 h-[2px] bg-white rounded-t-full" />
                )}
              </button>
            ))}
          </div>

          {tab === 'models' && (
            <div className="px-2 py-1.5 border-b border-[var(--border-subtle)]">
              <div className="flex items-center gap-2 px-2 py-1 rounded-md bg-[var(--bg-surface0)] border border-[var(--border-default)] focus-within:border-[var(--border-focus)] transition-colors">
                <svg className="w-3 h-3 text-[var(--text-faint)] shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
                <input
                  ref={searchRef}
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search models…"
                  className="flex-1 bg-transparent text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-faint)] outline-none"
                />
              </div>
            </div>
          )}

          <div className="overflow-y-auto max-h-64 p-1 scroll-hover">
            {tab === 'models' ? (
              Object.keys(grouped).length === 0 ? (
                <div className="py-6 text-center text-[11px] text-[var(--text-faint)]">No models found</div>
              ) : (
                Object.entries(grouped).map(([provider, ms]) => {
                  const style = PROVIDER_STYLES[provider] ?? PROVIDER_STYLES.custom
                  return (
                    <div key={provider} className="mb-1">
                      <div className="flex items-center gap-1.5 px-2 py-1.5">
                        <span className="dot" style={{ background: style.dot, width: 5, height: 5 }} />
                        <span className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: style.text }}>
                          {provider}
                        </span>
                      </div>
                      <div className="stagger-children">
                        {ms.map((m) => (
                          <button
                            key={m.id}
                            onClick={() => { onModelChange(m); setOpen(false) }}
                            className={`w-full text-left px-2.5 py-1.5 rounded-lg text-[11px] flex items-center justify-between transition-all duration-150 animate-in fade-in ${
                              m.id === selectedModel?.id
                                ? 'bg-[var(--bg-surface0)] text-[var(--text-primary)] border border-[var(--border-strong)]'
                                : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] border border-transparent'
                            }`}
                          >
                            <div className="flex flex-col gap-0.5 min-w-0">
                              <span className="font-medium truncate">{m.name}</span>
                              <span className="text-[9px] text-[var(--text-faint)] flex gap-1.5">
                                <span className="font-mono">{(m.capabilities.maxContextTokens / 1000).toFixed(0)}K</span>
                                {m.capabilities.supportsThinking && <span title="Thinking">💭</span>}
                                {m.capabilities.supportsTools && <span title="Tools">🔧</span>}
                                {m.capabilities.supportsVision && <span title="Vision">👁</span>}
                              </span>
                            </div>
                            {m.pricing && (
                              <span className="text-[9px] text-[var(--text-faint)] ml-2 whitespace-nowrap font-mono">{formatPrice(m)}</span>
                            )}
                          </button>
                        ))}
                      </div>
                    </div>
                  )
                })
              )
            ) : (
              <div className="space-y-0.5">
                {!supportsThinking && (
                  <div className="px-3 py-2 text-[11px] text-[var(--text-faint)] border-b border-[var(--border-subtle)]">
                    This model uses provider defaults and does not expose a thinking effort setting.
                  </div>
                )}
                {THINKING_LEVELS.map(({ level, label, budget }) => {
                  const disabled = !supportsThinking && level !== 'default'
                  return (
                  <button
                    key={level}
                    onClick={() => { onThinkingLevelChange(level); setOpen(false) }}
                    disabled={disabled}
                    className={`w-full text-left px-3 py-2.5 rounded-lg text-[11px] flex items-center justify-between transition-all duration-150 ${
                      visibleThinkingLevel === level
                        ? 'bg-[var(--accent-blue-soft)] text-[var(--text-primary)] border border-[var(--border-strong)]'
                        : disabled
                          ? 'text-[var(--text-disabled)] border border-transparent cursor-not-allowed'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] border border-transparent'
                    }`}
                  >
                    <span className="font-medium">{label}</span>
                    {budget && <span className="text-[9px] text-[var(--text-faint)] font-mono">{budget}</span>}
                  </button>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
