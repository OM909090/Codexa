import React from 'react'

const SHORTCUTS = [
  { label: 'New Agent', keys: ['Ctrl', 'Shift', 'L'] },
  { label: 'Show Terminal', keys: ['Ctrl', 'J'] },
  { label: 'Search Files', keys: ['Ctrl', 'P'] },
  { label: 'Open Browser', keys: ['Ctrl', 'Shift', 'B'] },
  { label: 'Maximize Chat', keys: ['Ctrl', 'Alt', 'E'] },
  { label: 'Add Repository', keys: ['Ctrl', 'Alt', 'A'] },
]

export const EmptyState: React.FC = () => {
  return (
    <div className="flex flex-col items-center justify-center h-full bg-[var(--bg-canvas)] select-none animate-fade-in relative overflow-hidden">
      {/* 3D Wireframe Cube */}
      <div className="relative w-20 h-20 [perspective:600px] mb-6 flex items-center justify-center cursor-pointer group">
        <div className="w-12 h-12 [transform-style:preserve-3d] [transform:rotateX(20deg)_rotateY(30deg)] transition-transform duration-500 group-hover:scale-110">
          <div className="absolute inset-0 w-full h-full [transform-style:preserve-3d] animate-rotate-y">
            {/* Transparent glowing face panels */}
            <div className="absolute inset-0 border border-[var(--accent-mauve)] bg-[var(--accent-mauve-soft)] rounded opacity-50 [transform:translateZ(18px)]" />
            <div className="absolute inset-0 border border-[var(--accent-blue)] bg-[var(--accent-blue-soft)] rounded opacity-50 [transform:rotateY(180deg)_translateZ(18px)]" />
            <div className="absolute inset-0 border border-[var(--accent-teal)] bg-[var(--accent-teal-soft)] rounded opacity-50 [transform:rotateY(-90deg)_translateZ(18px)]" />
            <div className="absolute inset-0 border border-[var(--accent-pink)] bg-[var(--accent-pink-soft)] rounded opacity-50 [transform:rotateY(90deg)_translateZ(18px)]" />
            <div className="absolute inset-0 border border-[var(--accent-lavender)] bg-[var(--accent-lavender-soft)] rounded opacity-50 [transform:rotateX(90deg)_translateZ(18px)]" />
            <div className="absolute inset-0 border border-[var(--accent-yellow)] bg-[var(--accent-yellow-soft)] rounded opacity-50 [transform:rotateX(-90deg)_translateZ(18px)]" />
          </div>
        </div>
      </div>

      <div className="text-[var(--text-primary)] text-sm font-semibold mb-1">No file open</div>
      <div className="text-[var(--text-muted)] text-[11px] mb-6">Open a file from the explorer or type in the chat to start</div>

      <div className="flex flex-col gap-2 w-full max-w-xs bg-[var(--bg-mantle)] p-4 rounded-xl border border-[var(--border-default)] shadow-md stagger-children">
        {SHORTCUTS.map(({ label, keys }) => (
          <div key={label} className="flex items-center gap-3 text-[11px] animate-slide-up">
            <span className="text-[var(--text-muted)] flex-1 text-right font-medium">{label}</span>
            <span className="flex items-center gap-0.5">
              {keys.map((key, i) => (
                <React.Fragment key={i}>
                  {i > 0 && <span className="text-[var(--text-faint)] mx-0.5 text-[9px]">+</span>}
                  <kbd className="kbd">
                    {key}
                  </kbd>
                </React.Fragment>
              ))}
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}

