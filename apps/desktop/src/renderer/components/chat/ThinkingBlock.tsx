import type { JSX } from 'react'
import { useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { cn } from '../../lib/utils.js'

/** The agent's reasoning: one muted line that opens into the whole of it. */
export function ThinkingBlock({ text }: { text: string }): JSX.Element {
  const [open, setOpen] = useState(false)
  const whole = text.trim()
  return (
    <div className="w-full max-w-[85%] pl-6 text-xs text-muted-foreground">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-1.5 rounded-control py-0.5 text-left outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <ChevronRight className={cn('size-3.5 shrink-0 transition-transform', open && 'rotate-90')} strokeWidth={2} />
        <span className="shrink-0 font-medium">Thinking</span>
        {!open && <span className="min-w-0 flex-1 truncate opacity-70">{whole.split('\n', 1)[0]}</span>}
      </button>
      {open && <p className="ml-[7px] mt-1 whitespace-pre-wrap break-words border-l border-glass-border pl-3 leading-relaxed">{whole}</p>}
    </div>
  )
}
