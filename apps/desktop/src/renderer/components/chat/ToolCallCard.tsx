import type { JSX } from 'react'
import { useState } from 'react'
import { Check, ChevronRight, X } from 'lucide-react'
import type { ChatToolCall } from '@exe/pty'
import { Spinner } from '../ui/spinner.js'
import { prettyInput, toolSummary } from '../../lib/chat-messages.js'
import { cn } from '../../lib/utils.js'

/** A collapsible record of one tool call: name and status up top, input and output when expanded. */
export function ToolCallCard({ tool }: { tool: ChatToolCall }): JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <div className="overflow-hidden rounded-[10px] border border-glass-border bg-glass text-xs">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} strokeWidth={2} />
        <span className="shrink-0 font-mono text-foreground">{tool.tool}</span>
        {!open && <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">{toolSummary(tool.input)}</span>}
        <span className="ml-auto shrink-0">
          {tool.status === 'running' ? (
            <Spinner size="sm" />
          ) : tool.status === 'done' ? (
            <Check className="size-3.5 text-muted-foreground" strokeWidth={2} />
          ) : (
            <X className="size-3.5 text-destructive" strokeWidth={2} />
          )}
        </span>
      </button>
      {open && (
        <div className="flex flex-col gap-2 border-t border-glass-border px-2.5 py-2">
          <pre className="scrollbar-sleek max-h-60 overflow-auto whitespace-pre-wrap break-words font-mono text-[12px]">{prettyInput(tool.input)}</pre>
          {tool.output !== '' && (
            <pre className="scrollbar-sleek max-h-60 overflow-auto whitespace-pre-wrap break-words font-mono text-[12px] text-muted-foreground">{tool.output}</pre>
          )}
          {tool.error !== undefined && tool.error !== '' && (
            <pre className="scrollbar-sleek max-h-60 overflow-auto whitespace-pre-wrap break-words font-mono text-[12px] text-destructive">{tool.error}</pre>
          )}
        </div>
      )}
    </div>
  )
}
