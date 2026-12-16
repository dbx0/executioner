import type { JSX } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ChatApproval, ChatAttachment, ChatEvent, ChatInput as ChatInputMsg, ChatMessage, ChatModelState } from '@exe/pty'
import { useApp } from '../../store.js'
import type { Session } from '../../store/types.js'
import type { EngineConnection } from '../../lib/connection.js'
import { chatUrl } from '../../lib/chat-ws.js'
import { applyChatEvent } from '../../lib/chat-messages.js'
import { agentDisplayName, chatCliOf } from '../../lib/chat-agents.js'
import { isTeamSession, TeamPanel } from '../TeamPanel.js'
import { Spinner } from '../ui/spinner.js'
import { ApprovalCard } from './ApprovalCard.js'
import { ChatStatusBar } from './ChatStatusBar.js'
import { MessageBubble } from './MessageBubble.js'
import { ChatInput } from './ChatInput.js'

const BACKOFF_MS = [1000, 2000, 4000, 10000]
/** The engine's close codes for a bad token and an unknown session. Retrying cannot fix either. */
const PERMANENT_CLOSE = [4401, 4404]
/** Scrolled within this distance of the end, the list follows new output. */
const NEAR_BOTTOM_PX = 100

/** A chat conversation with an agent, in place of the PTY terminal. */
export function ChatPane({ connection, session }: { connection: EngineConnection; session: Session }): JSX.Element {
  const updateSessionResume = useApp((s) => s.updateSessionResume)
  const updateSessionModel = useApp((s) => s.updateSessionModel)
  const handleAgentEvent = useApp((s) => s.handleAgentEvent)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [approvals, setApprovals] = useState<ChatApproval[]>([])
  const [model, setModel] = useState<ChatModelState>({ selected: session.model ?? null, effort: session.effort ?? null, using: null })
  const [working, setWorking] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const nearBottomRef = useRef(true)
  const sessionId = session.id

  useEffect(() => {
    let closed = false
    let attempt = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const connect = (): void => {
      const ws = new WebSocket(chatUrl(connection, sessionId))
      wsRef.current = ws
      ws.onmessage = (e) => {
        if (closed) return
        const ev = JSON.parse(String(e.data)) as ChatEvent
        if (ev.type === 'history') {
          attempt = 0
          setNotice(null)
          // The engine repeats any request still waiting after the history.
          setApprovals([])
        } else if (ev.type === 'approval-request') {
          setApprovals((a) => [...a, ev.approval])
        } else if (ev.type === 'approval-end') {
          setApprovals((a) => a.filter((x) => x.id !== ev.id))
        } else if (ev.type === 'session') {
          updateSessionResume(sessionId, ev.resumeId)
        } else if (ev.type === 'model') {
          setModel({ selected: ev.selected, effort: ev.effort, using: ev.using })
          updateSessionModel(sessionId, ev.selected, ev.effort)
        } else if (ev.type === 'state') {
          setWorking(ev.state === 'working')
          // The event bus reports this too, but not what it was before this pane opened.
          handleAgentEvent(sessionId, ev.state === 'working' ? 'PreToolUse' : 'Stop', {})
        }
        setMessages((m) => applyChatEvent(m, ev))
      }
      ws.onclose = (e) => {
        if (closed) return
        setWorking(false)
        setApprovals([])
        if (PERMANENT_CLOSE.includes(e.code)) {
          setNotice('This chat is no longer running. Close it and open a new one.')
          return
        }
        setNotice('Connection lost. Reconnecting…')
        timer = setTimeout(connect, BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)])
        attempt += 1
      }
    }
    connect()
    return () => {
      closed = true
      clearTimeout(timer)
      wsRef.current?.close()
      wsRef.current = null
    }
  }, [connection, sessionId, updateSessionResume, updateSessionModel, handleAgentEvent])

  useEffect(() => {
    const el = listRef.current
    if (el !== null && nearBottomRef.current) el.scrollTop = el.scrollHeight
  }, [messages, working, notice, approvals])

  const onScroll = useCallback((): void => {
    const el = listRef.current
    if (el !== null) nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX
  }, [])

  const post = useCallback((msg: ChatInputMsg): boolean => {
    const ws = wsRef.current
    if (ws === null || ws.readyState !== WebSocket.OPEN) return false
    ws.send(JSON.stringify(msg))
    return true
  }, [])

  // The engine echoes the message back, which is what puts it in the list.
  const onSend = useCallback(
    (text: string, attachments: ChatAttachment[]): boolean => {
      nearBottomRef.current = true
      return post({ type: 'message', text, attachments: attachments.map(({ id, name }) => ({ id, name })) })
    },
    [post],
  )
  const onInterrupt = useCallback((): void => void post({ type: 'interrupt' }), [post])

  // Shown at once, so the slider follows the hand; the engine's echo then confirms it.
  const onSelectModel = useCallback(
    (selected: string | null, effort: string | null): void => {
      if (post({ type: 'model', model: selected, effort })) setModel((m) => ({ selected, effort, using: selected === m.selected ? m.using : null }))
    },
    [post],
  )

  const agent = agentDisplayName(session.agent)

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      {isTeamSession(session.agent) && <TeamPanel sessionId={sessionId} agent={session.agent} />}
      <ChatStatusBar session={session} model={model} onSelectModel={onSelectModel} />
      <div ref={listRef} onScroll={onScroll} className="scrollbar-sleek flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3">
        {messages.map((m) => (
          <MessageBubble key={m.id} message={m} agent={session.agent} />
        ))}
        {working && (
          <div role="status" className="flex items-center gap-2 pl-6 text-xs text-muted-foreground">
            <Spinner size="sm" />
            {agent} is {approvals.length > 0 ? 'waiting for your approval' : 'working'}
          </div>
        )}
        {notice !== null && <div className="rounded-[10px] border border-glass-border px-3 py-2 text-xs text-muted-foreground">{notice}</div>}
      </div>
      {approvals.length > 0 && (
        <div className="scrollbar-sleek flex max-h-[50%] shrink-0 flex-col gap-2 overflow-y-auto px-3 pb-2">
          {approvals.map((a) => (
            <ApprovalCard key={a.id} approval={a} agent={agent} onAnswer={(decision) => post({ type: 'approval', id: a.id, decision })} />
          ))}
        </div>
      )}
      <ChatInput cli={chatCliOf(session.agent)} onSend={onSend} onInterrupt={onInterrupt} working={working} />
    </div>
  )
}
