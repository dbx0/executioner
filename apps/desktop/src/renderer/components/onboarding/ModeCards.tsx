import type { JSX, ReactNode } from 'react'
import { useState } from 'react'
import { ArrowUp, Paperclip } from 'lucide-react'
import type { ChatMessage } from '@exe/pty'
import type { InteractionMode } from '../../store/types.js'
import { agentDisplayName, isChatAgent } from '../../lib/chat-agents.js'
import { cn } from '../../lib/utils.js'
import { AgentIcon } from '../brand/AgentIcon.js'
import { MessageBubble } from '../chat/MessageBubble.js'
import { SelectedMark, TileText } from './parts.js'

/** The same short exchange, told by both previews. */
const ASK = 'What is open on 10.0.0.5?'
const COMMAND = 'nmap -sV 10.0.0.5'
const PORTS = [
  { port: '22', service: 'ssh', version: 'OpenSSH 9.6' },
  { port: '443', service: 'https', version: 'nginx 1.26' },
]
const ANSWER = 'Two ports are open:'

const MODES: { id: InteractionMode; name: string; blurb: string }[] = [
  { id: 'chat', name: 'Chat', blurb: 'Messages, with commands as cards you can open and approve.' },
  { id: 'terminal', name: 'Terminal', blurb: 'The agent’s own CLI, the same as running it yourself.' },
]

/**
 * Pick how agent sessions open, seeing each one first. The previews are drawn
 * from the live theme, and the chat one by the chat's own components, so they
 * look like what will open.
 */
export function ModeCards({
  value,
  onChange,
  agent,
}: {
  value: InteractionMode
  onChange: (mode: InteractionMode) => void
  /** Whose session to show. One that has no chat is shown as Claude. */
  agent: string | null
}): JSX.Element {
  const shown = agent !== null && isChatAgent(agent) ? agent : 'claude'
  return (
    <div className="flex flex-col gap-2.5">
      <div className="grid grid-cols-2 gap-2.5">
        {MODES.map((m) => {
          const selected = value === m.id
          return (
            <div
              key={m.id}
              className={cn(
                'relative flex flex-col gap-2.5 rounded-[14px] border p-2.5 transition-colors',
                selected ? 'border-ring bg-glass-active' : 'border-glass-border bg-glass hover:bg-glass-strong',
              )}
            >
              <Frame agent={shown}>{m.id === 'chat' ? <ChatPreview agent={shown} /> : <TerminalPreview />}</Frame>
              {/* The preview holds buttons of its own, so the card's button is stretched over it instead of around it. */}
              <button
                type="button"
                aria-pressed={selected}
                onClick={() => onChange(m.id)}
                className="flex items-start gap-2 px-0.5 text-left outline-none after:absolute after:inset-0 after:rounded-[14px] focus-visible:after:ring-[3px] focus-visible:after:ring-ring/50"
              >
                <TileText title={m.name} blurb={m.blurb} />
                {selected && <SelectedMark />}
              </button>
            </div>
          )
        })}
      </div>
      {agent !== null && agent !== shown && (
        <p className="text-[12px] text-muted-foreground">{agentDisplayName(agent)} has no chat, so it always opens in a terminal. Your choice applies to the other agents.</p>
      )}
    </div>
  )
}

/** A session pane in miniature: its title row over its content, for the eye only. */
function Frame({ agent, children }: { agent: string; children: ReactNode }): JSX.Element {
  return (
    <div inert aria-hidden className="h-[252px] overflow-hidden rounded-[10px] border border-glass-border bg-background text-foreground">
      {/* Laid out at full size and zoomed out, so proportions are the real ones. */}
      <div className="flex h-[420px] flex-col [zoom:0.6]">
        <div className="flex shrink-0 items-center gap-2 border-b border-glass-border px-3 py-2 text-[13px]">
          <AgentIcon agent={agent} className="size-4" />
          {agentDisplayName(agent)}
        </div>
        {children}
      </div>
    </div>
  )
}

function ChatPreview({ agent }: { agent: string }): JSX.Element {
  const [messages] = useState<ChatMessage[]>(() => {
    const createdAt = Date.now()
    const table = ['| Port | Service | Version |', '| ---: | --- | --- |', ...PORTS.map((p) => `| ${p.port} | ${p.service} | ${p.version} |`)]
    return [
      { id: 'ask', role: 'user', text: ASK, tools: [], createdAt },
      {
        id: 'run',
        role: 'assistant',
        text: '',
        tools: [{ id: 'scan', tool: 'run_command', input: JSON.stringify({ command: COMMAND }), output: '', status: 'done' }],
        createdAt,
      },
      { id: 'answer', role: 'assistant', text: `${ANSWER}\n\n${table.join('\n')}`, tools: [], createdAt },
    ]
  })
  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col gap-3 px-3 py-3">
        {messages.map((m) => (
          <MessageBubble key={m.id} message={m} agent={agent} />
        ))}
      </div>
      <div className="flex shrink-0 items-center gap-2 border-t border-glass-border p-3">
        <Paperclip className="size-4 text-muted-foreground" strokeWidth={1.75} />
        <span className="flex-1 rounded-[10px] border border-glass-border bg-glass px-3 py-2 text-[13px] text-muted-foreground">
          Message the agent, or / for skills
        </span>
        <span className="grid size-8 place-items-center rounded-full bg-glass-active">
          <ArrowUp className="size-4" strokeWidth={2} />
        </span>
      </div>
    </>
  )
}

function TerminalPreview(): JSX.Element {
  const row = (port: string, service: string, version: string): string => `${port.padEnd(9)}${service.padEnd(9)}${version}`
  return (
    <div className="flex min-h-0 flex-1 flex-col justify-between whitespace-pre px-3 py-3 font-mono text-[13px] leading-[1.45]">
      <div>
        <div className="text-muted-foreground">{`> ${ASK}`}</div>
        <div className="mt-3">{`● run_command(${COMMAND})`}</div>
        <div className="text-muted-foreground">{`  ⎿  ${row('PORT', 'SERVICE', 'VERSION')}`}</div>
        {PORTS.map((p) => (
          <div key={p.port} className="text-muted-foreground">{`     ${row(`${p.port}/tcp`, p.service, p.version)}`}</div>
        ))}
        <div className="mt-3">{`● ${ANSWER}`}</div>
        {PORTS.map((p) => (
          <div key={p.port}>{`  - ${p.port} ${p.service} (${p.version})`}</div>
        ))}
      </div>
      <div>
        <div className="flex items-center border-y border-glass-border py-1.5">
          {'> '}
          <span className="inline-block h-[1.2em] w-[0.6em] bg-foreground" />
        </div>
        <div className="mt-1 text-muted-foreground">{'  ? for shortcuts'}</div>
      </div>
    </div>
  )
}
