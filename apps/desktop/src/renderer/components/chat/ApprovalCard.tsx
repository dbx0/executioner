import type { JSX } from 'react'
import type { ChatApproval, ChatDecision } from '@exe/pty'
import { parseInput, prettyInput } from '../../lib/chat-messages.js'
import { Button } from '../ui/button.js'

/** The agent wants to run something: what it is, where it runs, and the operator's answer. */
export function ApprovalCard({
  approval,
  agent,
  onAnswer,
}: {
  approval: ChatApproval
  agent: string
  onAnswer: (decision: ChatDecision) => void
}): JSX.Element {
  const { command } = parseInput(approval.input)
  const isCommand = approval.tool === 'run_command' && typeof command === 'string'
  return (
    <div role="group" aria-label="Approval" className="flex flex-col gap-2 rounded-[14px] border border-glass-border bg-glass px-3 py-2.5">
      <div className="text-[13px]">
        {agent} wants to run {isCommand ? 'a command' : approval.tool === 'run_workflow' ? 'a workflow' : approval.tool}
        <span className="text-muted-foreground"> on {approval.where ?? 'the default backend'}</span>
      </div>
      <pre className="scrollbar-sleek max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-[10px] border border-glass-border bg-background p-2 font-mono text-[12px]">
        {isCommand ? command : prettyInput(approval.input)}
      </pre>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={() => onAnswer('deny')}>
          Deny
        </Button>
        <Button variant="glass" size="sm" title="Commands and workflows in this chat run without asking again" onClick={() => onAnswer('always')}>
          Allow all in this chat
        </Button>
        <Button size="sm" onClick={() => onAnswer('allow')}>
          Allow
        </Button>
      </div>
    </div>
  )
}
