import type { JSX } from 'react'
import { useApp } from '../../store.js'
import type { Session } from '../../store/types.js'
import { agentDisplayName, chatCliOf } from '../../lib/chat-agents.js'
import { AgentStatusDot } from '../brand/AgentStatusDot.js'
import type { ChatModelState } from '@exe/pty'
import { ModelPicker } from './ModelPicker.js'

/** The thin row along the top of a chat pane: the terminal's status row, with the model to talk to. */
export function ChatStatusBar({
  session,
  model,
  onSelectModel,
}: {
  session: Session
  model: ChatModelState
  onSelectModel: (model: string | null, effort: string | null) => void
}): JSX.Element {
  const root = useApp((s) => s.activeRoot)
  const state = useApp((s) => s.sessionState[session.id] ?? 'idle')
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-glass-border px-4 text-xs text-muted-foreground">
      <span className="shrink-0 font-mono text-foreground">{agentDisplayName(session.agent)}</span>
      <ModelPicker cli={chatCliOf(session.agent)} model={model} onSelect={onSelectModel} />
      {root !== null && <span className="min-w-0 flex-1 truncate font-mono">{root}</span>}
      <span className="ml-auto flex shrink-0 items-center gap-1.5">
        <AgentStatusDot state={state} />
        {state === 'working' ? 'Working' : 'Idle'}
      </span>
    </div>
  )
}
