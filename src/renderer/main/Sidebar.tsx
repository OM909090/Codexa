import { useState } from 'react'
import {
  Plus,
  Clock,
  Calendar,
  Folder,
  FolderOpen,
  Settings as SettingsIcon,
  List,
  Grid,
  ChevronRight,
} from 'lucide-react'
import './Sidebar.css'

interface Conversation {
  id: string
  title: string
  updatedAt: string        // relative: "2mo", "19d", "now"
  active?: boolean
  unread?: boolean
}

interface ProjectGroup {
  name: string
  conversations: Conversation[]
  expanded?: boolean
}

interface Props {
  projects: ProjectGroup[]
  activeConversationId?: string
  onNewConversation: () => void
  onOpenConversation: (id: string) => void
  onOpenHistory: () => void
  onOpenScheduledTasks: () => void
  onOpenProject: () => void
  onOpenSettings: () => void
}

/**
 * Sidebar — flat dark, project-grouped conversations list.
 *
 * Layout (matches reference):
 * ┌──────────────────────────────────┐
 * │ + New Conversation               │
 * │   Conversation History           │
 * │   Scheduled Tasks                │
 * │                                  │
 * │ PROJECTS                [≡][⊞]  │
 * │   ▾ .openclaw                    │
 * │     • Untitled Conversation      │
 * │     • Configuring OpenRout  2mo │
 * │     ...                          │
 * │     See all (9)                  │
 * │   ▸ antigravity                  │
 * │   ▸ Desktop                      │
 * │   ▸ frontend                     │
 * │                                  │
 * │ ⚙ Settings                       │
 * └──────────────────────────────────┘
 */
export function Sidebar({
  projects,
  activeConversationId,
  onNewConversation,
  onOpenConversation,
  onOpenHistory,
  onOpenScheduledTasks,
  onOpenProject,
  onOpenSettings,
}: Props) {
  const [view, setView] = useState<'list' | 'grid'>('list')

  return (
    <aside className="sidebar">
      {/* ── Primary actions ─────────────────────────────────────────────── */}
      <div className="sidebar__section">
        <button
          className="sidebar__primary-btn"
          onClick={onNewConversation}
          type="button"
        >
          <Plus size={14} strokeWidth={2.5} />
          <span>New Conversation</span>
        </button>

        <button className="sidebar__item" onClick={onOpenHistory} type="button">
          <Clock size={14} />
          <span>Conversation History</span>
        </button>

        <button className="sidebar__item" onClick={onOpenScheduledTasks} type="button">
          <Calendar size={14} />
          <span>Scheduled Tasks</span>
        </button>
      </div>

      {/* ── Projects section ────────────────────────────────────────────── */}
      <div className="sidebar__section sidebar__section--scrollable">
        <div className="sidebar__section-header">
          <span className="sidebar__section-title">Projects</span>
          <div className="sidebar__section-actions">
            <button
              className={`sidebar__view-btn ${view === 'list' ? 'is-active' : ''}`}
              onClick={() => setView('list')}
              aria-label="List view"
              type="button"
            >
              <List size={12} />
            </button>
            <button
              className={`sidebar__view-btn ${view === 'grid' ? 'is-active' : ''}`}
              onClick={() => setView('grid')}
              aria-label="Grid view"
              type="button"
            >
              <Grid size={12} />
            </button>
            <button
              className="sidebar__view-btn"
              onClick={onOpenProject}
              aria-label="Open project folder"
              type="button"
            >
              <FolderOpen size={12} />
            </button>
          </div>
        </div>

        {projects.length === 0 ? (
          <button
            className="sidebar__empty"
            onClick={onOpenProject}
            type="button"
          >
            <Folder size={14} />
            <span>Open a project to begin</span>
          </button>
        ) : (
          <div className="sidebar__projects">
            {projects.map((project) => (
              <ProjectGroup
                key={project.name}
                project={project}
                activeConversationId={activeConversationId}
                onOpenConversation={onOpenConversation}
              />
            ))}
          </div>
        )}
      </div>

      {/* ── Bottom zone ─────────────────────────────────────────────────── */}
      <div className="sidebar__section sidebar__section--bottom">
        <button className="sidebar__item" onClick={onOpenSettings} type="button">
          <SettingsIcon size={14} />
          <span>Settings</span>
        </button>
      </div>
    </aside>
  )
}

/* ── Project group (folder + conversations list) ─────────────────────── */

interface ProjectGroupProps {
  project: ProjectGroup
  activeConversationId?: string
  onOpenConversation: (id: string) => void
}

function ProjectGroup({
  project,
  activeConversationId,
  onOpenConversation,
}: ProjectGroupProps) {
  const [expanded, setExpanded] = useState(project.expanded ?? true)

  // Show first 6, hide rest behind "See all"
  const VISIBLE_LIMIT = 6
  const visible = project.conversations.slice(0, VISIBLE_LIMIT)
  const hiddenCount = Math.max(0, project.conversations.length - VISIBLE_LIMIT)

  return (
    <div className="proj-group">
      <button
        className="proj-group__header"
        onClick={() => setExpanded(!expanded)}
        aria-expanded={expanded}
        type="button"
      >
        <ChevronRight
          size={12}
          className={`proj-group__chevron ${expanded ? 'is-expanded' : ''}`}
        />
        <Folder size={14} className="proj-group__folder-icon" />
        <span className="proj-group__name">{project.name}</span>
        {project.conversations.some((c) => c.active) && (
          <span className="proj-group__active-dot" aria-label="Has active conversation" />
        )}
      </button>

      {expanded && (
        <div className="proj-group__items">
          {visible.map((conv) => (
            <button
              key={conv.id}
              className={`sidebar__item sidebar__item--nested ${
                conv.id === activeConversationId ? 'is-active' : ''
              }`}
              onClick={() => onOpenConversation(conv.id)}
              type="button"
            >
              <span className="sidebar__item-title">{conv.title}</span>
              <span className="sidebar__item-time">{conv.updatedAt}</span>
              {conv.active && <span className="proj-group__active-dot" aria-label="Active" />}
            </button>
          ))}
          {hiddenCount > 0 && (
            <button className="sidebar__see-all" type="button">
              See all ({hiddenCount + VISIBLE_LIMIT})
            </button>
          )}
        </div>
      )}
    </div>
  )
}
export type { Conversation, ProjectGroup }

