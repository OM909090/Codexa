import { type ReactNode, useId } from 'react'

export function ClaudeIcon({ className = 'w-4 h-4' }: { className?: string }) {
  return (
    <>
      <svg fill="none" className={`${className} dark:hidden block`} viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <path fill="#141413" fillRule="evenodd" d="M13.827 3.52h3.603L24 20h-3.603l-6.57-16.48zm-7.258 0h3.767L16.906 20h-3.674l-1.343-3.461H5.017l-1.344 3.46H0L6.57 3.522zm4.132 9.959L8.453 7.687 6.205 13.48H10.7z" />
      </svg>
      <svg fill="#fff" className={`${className} hidden dark:block`} viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <path fillRule="evenodd" d="M13.827 3.52h3.603L24 20h-3.603l-6.57-16.48zm-7.258 0h3.767L16.906 20h-3.674l-1.343-3.461H5.017l-1.344 3.46H0L6.57 3.522zm4.132 9.959L8.453 7.687 6.205 13.48H10.7z" />
      </svg>
    </>
  )
}

export function OpenAIIcon({ className = 'w-4 h-4' }: { className?: string }) {
  return (
    <>
      <svg xmlns="http://www.w3.org/2000/svg" className={`${className} dark:hidden block`} viewBox="0 0 256 260">
        <title>OpenAI Icon Light</title>
        <path d="M239.184 106.203a64.716 64.716 0 0 0-5.576-53.103C219.452 28.459 191 15.784 163.213 21.74A65.586 65.586 0 0 0 52.096 45.22a64.716 64.716 0 0 0-43.23 31.36c-14.31 24.602-11.061 55.634 8.033 76.74a64.665 64.665 0 0 0 5.525 53.102c14.174 24.65 42.644 37.324 70.446 31.36a64.72 64.72 0 0 0 48.754 21.744c28.481.025 53.714-18.361 62.414-45.481a64.767 64.767 0 0 0 43.229-31.36c14.137-24.558 10.875-55.423-8.083-76.483Zm-97.56 136.338a48.397 48.397 0 0 1-31.105-11.255l1.535-.87 51.67-29.825a8.595 8.595 0 0 0 4.247-7.367v-72.85l21.845 12.636c.218.111.37.32.409.563v60.367c-.056 26.818-21.783 48.545-48.601 48.601ZM34.658 197.93a48.345 48.345 0 0 1-5.781-32.589l1.534.921 51.722 29.826a8.339 8.339 0 0 0 8.441 0l63.181-36.425v25.221a.87.87 0 0 1-.358.665l-52.335 30.184c-23.257 13.398-52.97 5.431-66.404-17.803ZM23.549 85.38a48.499 48.499 0 0 1 25.58-21.333v61.39a8.288 8.288 0 0 0 4.195 7.316l62.874 36.272-21.845 12.636a.819.819 0 0 1-.767 0L41.353 151.53c-23.211-13.454-31.171-43.144-17.804-66.405v.256Z" />
      </svg>
      <svg xmlns="http://www.w3.org/2000/svg" className={`${className} hidden dark:block`} viewBox="0 0 256 260">
        <title>OpenAI Icon Dark</title>
        <path fill="#fff" d="M239.184 106.203a64.716 64.716 0 0 0-5.576-53.103C219.452 28.459 191 15.784 163.213 21.74A65.586 65.586 0 0 0 52.096 45.22a64.716 64.716 0 0 0-43.23 31.36c-14.31 24.602-11.061 55.634 8.033 76.74a64.665 64.665 0 0 0 5.525 53.102c14.174 24.65 42.644 37.324 70.446 31.36a64.72 64.72 0 0 0 48.754 21.744c28.481.025 53.714-18.361 62.414-45.481a64.767 64.767 0 0 0 43.229-31.36c14.137-24.558 10.875-55.423-8.083-76.483Z" />
      </svg>
    </>
  )
}

export function GeminiIcon({ className = 'w-4 h-4' }: { className?: string }) {
  const gradientId = useId()
  return (
    <svg className={className} viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id={gradientId} x1="0%" x2="68.73%" y1="100%" y2="30.395%">
          <stop offset="0%" stopColor="#1C7DFF" />
          <stop offset="52.021%" stopColor="#1C69FF" />
          <stop offset="100%" stopColor="#F0DCD6" />
        </linearGradient>
      </defs>
      <path d="M12 24A14.304 14.304 0 000 12 14.304 14.304 0 0012 0a14.305 14.305 0 0012 12 14.305 14.305 0 00-12 12" fill={`url(#${gradientId})`} fillRule="nonzero" />
    </svg>
  )
}

export function GroqIcon({ className = 'w-4 h-4' }: { className?: string }) {
  return (
    <>
      <svg className={`${className} dark:hidden block`} viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5" stroke="#F55036" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
      </svg>
      <svg className={`${className} hidden dark:block`} viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5" stroke="#FFF" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
      </svg>
    </>
  )
}

export function DeepSeekIcon({ className = 'w-4 h-4' }: { className?: string }) {
  return (
    <>
      <svg className={`${className} dark:hidden block`} viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
        <circle cx="12" cy="12" r="10" fill="#4D6BFE" />
        <path d="M8 12h8M12 8v8" stroke="#fff" strokeWidth="2" strokeLinecap="round"/>
      </svg>
      <svg className={`${className} hidden dark:block`} viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
        <circle cx="12" cy="12" r="10" fill="#4D6BFE" />
        <path d="M8 12h8M12 8v8" stroke="#fff" strokeWidth="2" strokeLinecap="round"/>
      </svg>
    </>
  )
}

export function OpenRouterIcon({ className = 'w-4 h-4' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
      <circle cx="12" cy="12" r="10" fill="#6666FF" />
      <path d="M12 3v18M3 12h18" stroke="#fff" strokeWidth="2" strokeLinecap="round" transform="rotate(45 12 12)"/>
    </svg>
  )
}

// eslint-disable-next-line react-refresh/only-export-components
export function getProviderIcon(providerId: string, className?: string): ReactNode {
  switch (providerId) {
    case 'claude': return <ClaudeIcon className={className} />
    case 'openai': return <OpenAIIcon className={className} />
    case 'gemini': return <GeminiIcon className={className} />
    case 'groq': return <GroqIcon className={className} />
    case 'deepseek': return <DeepSeekIcon className={className} />
    case 'openrouter': return <OpenRouterIcon className={className} />
    default: return <svg className={className} viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="1.5"/></svg>
  }
}
