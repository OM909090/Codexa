import { useAgentRuntimeStore } from '../../store/agentRuntimeStore'
import { answerQuestion } from '../../renderer/agentActions'

export function QuestionDialog() {
  const pendingQuestion = useAgentRuntimeStore((s) => s.pendingQuestion)

  if (!pendingQuestion) return null

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm animate-fade-in">
      <div className="bg-[var(--bg-surface0)] border border-[var(--border-default)] rounded-xl p-5 max-w-md w-full mx-4 shadow-2xl animate-scale-in">
        <h3 className="text-lg font-medium mb-4 text-white">{pendingQuestion.question}</h3>
        <div className="flex flex-col gap-2">
          {pendingQuestion.options.map((opt) => (
            <button
              key={opt}
              type="button"
              onClick={() => answerQuestion(opt)}
              className="px-4 py-2 rounded-lg border border-[var(--border-default)] text-left text-[13px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] hover:border-white transition-colors"
            >
              {opt}
            </button>
          ))}
          <button
            type="button"
            onClick={() => answerQuestion('')}
            className="px-4 py-2 rounded-lg text-[12px] text-[var(--text-muted)] hover:text-white transition-colors"
          >
            Dismiss
          </button>
        </div>
      </div>
    </div>
  )
}
