import React, { useEffect, useRef, useState } from 'react'
import { useSessionStore } from '../../store/sessionStore'
import { useUIStore } from '../../store/uiStore'
import { TitleBar } from './TitleBar'
import { StatusBar } from './StatusBar'
import { ActivityBar } from './ActivityBar'
import { SessionsSidebar } from '../sidebar/SessionsSidebar'
import { ChatView } from '../chat/ChatView'
import { WorkspacePanel } from './WorkspacePanel'
import { ProviderSettings } from '../settings/ProviderSettings'
import { QuestionDialog } from '../chat/QuestionDialog'

export const WorkbenchLayout: React.FC = () => {
  const activeSession = useSessionStore((s) => s.activeSession)
  const setActiveSession = useSessionStore((s) => s.setActiveSession)
  const availableModels = useSessionStore((s) => s.availableModels)
  const setAvailableModels = useSessionStore((s) => s.setAvailableModels)
  const setSessions = useSessionStore((s) => s.setSessions)
  const isSettingsOpen = useUIStore((s) => s.isSettingsOpen)
  const setSettingsOpen = useUIStore((s) => s.setSettingsOpen)
  const projectName = useUIStore((s) => s.projectName)
  const setProject = useUIStore((s) => s.setProject)
  const toggleTerminal = useUIStore((s) => s.toggleTerminal)
  const setWorkspaceView = useUIStore((s) => s.setWorkspaceView)
  const [sessionsCollapsed, setSessionsCollapsed] = useState(false)
  const initRan = useRef(false)

  useEffect(() => {
    if (initRan.current) return
    initRan.current = true

    const init = async () => {
      try {
        const providerRes = await window.agentAPI.listProviders()
        if (providerRes.success && Array.isArray(providerRes.data)) {
          const { useProviderStore } = await import('../../store/providerStore')
          for (const config of providerRes.data) {
            useProviderStore.getState().setProvider(config.type, config)
            useProviderStore.getState().setValidationStatus(config.type, 'valid')
          }
        }
      } catch { /* ignore */ }

      try {
        const modelsRes = await window.agentAPI.allModels()
        if (modelsRes.success && Array.isArray(modelsRes.data)) {
          setAvailableModels(modelsRes.data)
        }
      } catch { /* ignore */ }

      try {
        const res = await window.agentAPI.listSessions()
        if (res.success && Array.isArray(res.data)) {
          setSessions(res.data)
          const currentSession = useSessionStore.getState().activeSession
          if (!currentSession && res.data.length > 0) {
            setActiveSession(res.data[0])
          }
        }
      } catch { /* ignore */ }
    }
    init()
  }, [])

  const handleOpenFolder = async () => {
    try {
      const result = await window.agentAPI.openProject()
      if (result.success && result.data) {
        setProject(result.data.name, result.data.path)
        setWorkspaceView('editor')
      }
    } catch (e) {
      console.error(e)
    }
  }

  return (
    <div className="h-screen w-screen flex flex-col bg-black overflow-hidden">
      <TitleBar
        projectName={projectName}
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenTerminal={toggleTerminal}
        onOpenFolder={handleOpenFolder}
      />

      <div className="flex-1 flex overflow-hidden min-h-0">
        <div className="w-10 shrink-0">
          <ActivityBar onOpenFolder={handleOpenFolder} />
        </div>

        <div
          className="flex-shrink-0 border-r border-[var(--border-default)] overflow-hidden transition-[width] duration-200"
          style={{ width: sessionsCollapsed ? 0 : 220 }}
        >
          {!sessionsCollapsed && (
            <SessionsSidebar onCollapse={() => setSessionsCollapsed(true)} />
          )}
        </div>

        {sessionsCollapsed && (
          <button
            type="button"
            title="Show sessions"
            onClick={() => setSessionsCollapsed(false)}
            className="w-5 shrink-0 border-r border-[var(--border-default)] bg-[var(--bg-mantle)] text-[var(--text-muted)] hover:text-white text-[10px]"
          >
            ›
          </button>
        )}

        <div
          className="flex-shrink-0 flex flex-col border-r border-[var(--border-default)] bg-[var(--bg-base)] overflow-hidden"
          style={{ width: 'min(420px, 36vw)', minWidth: 300, maxWidth: 480 }}
        >
          <ChatView />
        </div>

        <WorkspacePanel />
      </div>

      <StatusBar />
      {isSettingsOpen && <ProviderSettings />}
      <QuestionDialog />
    </div>
  )
}
