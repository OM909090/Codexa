import { useEffect, useRef, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { Layers, Sparkles, Slash } from 'lucide-react'
import type {
  SlashFilterMode,
  SlashSuggestionItem
} from '@shared/skillSlash'
import './SkillSlashMenu.css'

export interface SkillSlashMenuProps {
  open: boolean
  query: string
  items: readonly SlashSuggestionItem[]
  totalCategories: number
  totalSkills: number
  activeIndex: number
  filterMode: SlashFilterMode
  loading: boolean
  style?: CSSProperties
  onSelect: (item: SlashSuggestionItem) => void
  onHoverIndex: (index: number) => void
  onFilterChange: (mode: SlashFilterMode) => void
}

/**
 * Scrollable slash-command popover for picking a skill category ("deck", e.g.
 * `/marketing`) or an individual skill (e.g. `/linkedin-post-writer`) from any
 * workspace composer.
 *
 * Portaled to `document.body` so overflow-clipping ancestors in compact panels
 * (CodeWorkspace, WhatsAppMaster) never cut off the list. Every interactive
 * control calls `e.preventDefault()` on `onMouseDown` so clicking tabs, rows,
 * or scrollbars never steals focus from the composer textarea.
 */
export function SkillSlashMenu({
  open,
  query,
  items,
  totalCategories,
  totalSkills,
  activeIndex,
  filterMode,
  loading,
  style,
  onSelect,
  onHoverIndex,
  onFilterChange
}: SkillSlashMenuProps) {
  const listRef = useRef<HTMLDivElement>(null)

  // Keep the keyboard-highlighted option scrolled cleanly into view.
  useEffect(() => {
    if (!open || activeIndex < 0) return
    const container = listRef.current
    if (!container) return
    const activeEl = container.querySelector<HTMLElement>(`[data-slash-idx="${activeIndex}"]`)
    if (activeEl) {
      activeEl.scrollIntoView({ block: 'nearest' })
    }
  }, [open, activeIndex, items.length])

  if (!open) return null

  const firstCategoryIdx = items.findIndex((i) => i.kind === 'category')
  const firstSkillIdx = items.findIndex((i) => i.kind === 'skill')
  const showSectionHeaders = filterMode === 'all' && firstCategoryIdx !== -1 && firstSkillIdx !== -1
  const totalInstalled = totalSkills

  return createPortal(
    <div
      className="cdx-slash-menu"
      style={style}
      role="dialog"
      aria-modal="false"
      aria-label="Skill and category deck suggestions"
      onMouseDown={(e) => {
        // Prevent clicks inside the menu chrome/scrollbar from blurring the textarea.
        e.preventDefault()
      }}
    >
      <div className="cdx-slash-menu__head">
        <div className="cdx-slash-menu__title">
          <span className="cdx-slash-menu__slash-badge" aria-hidden="true">
            <Slash size={11} />
          </span>
          <span className="cdx-slash-menu__heading">Skills &amp; Decks</span>
          {query && (
            <span className="cdx-slash-menu__query" title={`Filtering by /${query}`}>
              /{query}
            </span>
          )}
        </div>

        <div className="cdx-slash-menu__tabs" role="tablist" aria-label="Filter suggestions">
          <button
            type="button"
            role="tab"
            aria-selected={filterMode === 'all'}
            className={`cdx-slash-menu__tab ${filterMode === 'all' ? 'active' : ''}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onFilterChange('all')}
          >
            All
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filterMode === 'categories'}
            className={`cdx-slash-menu__tab ${filterMode === 'categories' ? 'active' : ''}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onFilterChange('categories')}
          >
            Decks <span className="cdx-slash-menu__tab-count">{totalCategories}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filterMode === 'skills'}
            className={`cdx-slash-menu__tab ${filterMode === 'skills' ? 'active' : ''}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onFilterChange('skills')}
          >
            Skills <span className="cdx-slash-menu__tab-count">{totalSkills}</span>
          </button>
        </div>
      </div>

      <div
        ref={listRef}
        className="cdx-slash-menu__list"
        role="listbox"
        aria-label="Available skills and categories"
      >
        {loading ? (
          <div className="cdx-slash-menu__empty" role="status">
            Loading skills…
          </div>
        ) : totalInstalled === 0 ? (
          <div className="cdx-slash-menu__empty" role="note">
            No enabled skills in this workspace yet. Install or enable skills in Marketplace.
          </div>
        ) : items.length === 0 ? (
          <div className="cdx-slash-menu__empty" role="note">
            No skills or categories match “/{query}”.
          </div>
        ) : (
          items.map((item, idx) => {
            const isSelected = idx === activeIndex
            const showCategoryHeader = showSectionHeaders && idx === firstCategoryIdx
            const showSkillHeader = showSectionHeaders && idx === firstSkillIdx

            return (
              <div key={item.kind === 'category' ? `cat:${item.category}` : `skill:${item.id}`}>
                {showCategoryHeader && (
                  <div className="cdx-slash-menu__section" aria-hidden="true">
                    <Layers size={11} />
                    <span>Skill Decks (Categories)</span>
                  </div>
                )}
                {showSkillHeader && (
                  <div className="cdx-slash-menu__section" aria-hidden="true">
                    <Sparkles size={11} />
                    <span>Individual Skills</span>
                  </div>
                )}

                <button
                  type="button"
                  role="option"
                  id={`cdx-slash-opt-${idx}`}
                  data-slash-idx={idx}
                  aria-selected={isSelected}
                  className={`cdx-slash-menu__item cdx-slash-menu__item--${item.kind} ${isSelected ? 'active' : ''}`}
                  onMouseEnter={() => onHoverIndex(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    onSelect(item)
                  }}
                >
                  <span className={`cdx-slash-menu__icon cdx-slash-menu__icon--${item.kind}`} aria-hidden="true">
                    {item.kind === 'category' ? <Layers size={14} /> : <Sparkles size={13} />}
                  </span>

                  <span className="cdx-slash-menu__body">
                    <span className="cdx-slash-menu__top">
                      <span className="cdx-slash-menu__slug">/{item.slug}</span>
                      {item.kind === 'category' ? (
                        <span className="cdx-slash-menu__badge cdx-slash-menu__badge--deck">
                          {item.count} {item.count === 1 ? 'skill' : 'skills'}
                        </span>
                      ) : (
                        <span className="cdx-slash-menu__badge cdx-slash-menu__badge--cat">
                          {item.category}
                        </span>
                      )}
                    </span>

                    <span className="cdx-slash-menu__desc">
                      {item.kind === 'category'
                        ? item.skillNames.slice(0, 4).join(', ') +
                          (item.skillNames.length > 4 ? ` +${item.skillNames.length - 4} more` : '')
                        : item.summary || item.name}
                    </span>
                  </span>
                </button>
              </div>
            )
          })
        )}
      </div>

      <div className="cdx-slash-menu__foot" aria-hidden="true">
        <span>↑↓ scroll</span>
        <span>·</span>
        <span>↵ / Tab pick</span>
        <span>·</span>
        <span>Esc close</span>
      </div>
    </div>,
    document.body
  )
}
