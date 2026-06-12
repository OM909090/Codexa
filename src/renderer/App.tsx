import { WorkbenchLayout } from '../ui/layout/WorkbenchLayout'
import { initAgentBridge } from './initAgentBridge'
import { useEffect } from 'react'
import { useSessionStore } from '../store/sessionStore'
import { useAgentRuntimeStore } from '../store/agentRuntimeStore'

export function App() {
  useEffect(() => {
    initAgentBridge()
  }, [])

  useEffect(() => {
    let prevId = useSessionStore.getState().activeSession?.id
    return useSessionStore.subscribe((state) => {
      const id = state.activeSession?.id
      if (id !== prevId && !state.isStreaming) {
        useAgentRuntimeStore.getState().reset()
      }
      prevId = id
    })
  }, [])

  return <WorkbenchLayout />
}
