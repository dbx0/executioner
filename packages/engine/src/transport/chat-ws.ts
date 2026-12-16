import type { Server } from 'node:http'
import { z } from 'zod'
import { WebSocketServer, type WebSocket } from 'ws'
import type { ChatEvent, ChatInput, ChatMessage, ChatSession, Subscription } from '@exe/pty'
import type { ChatRepository } from '@exe/db'
import { findAttachments } from '../agents/chat-attachments.js'
import { chatEffortSchema, chatModelSchema } from '../routes/terminals.js'
import { isTrustedUpgrade, timingSafeCompare } from './auth.js'
import type { EventBus } from './events.js'

/**
 * Persists a chat session's events for as long as the session lives, whether
 * or not a socket is attached. A renderer that reconnects mid-turn then gets
 * the partial message in its history frame.
 */
export function persistChatEvents(sessionId: string, agent: string, session: ChatSession, chats: ChatRepository): Subscription {
  /** The messages the current turn is still writing. */
  const open = new Map<string, ChatMessage>()

  const save = (message: ChatMessage): void => chats.save(sessionId, message)
  const update = (id: string, change: (m: ChatMessage) => ChatMessage): void => {
    const message = change(open.get(id) ?? { id, role: 'assistant', text: '', tools: [], createdAt: Date.now() })
    open.set(id, message)
    save(message)
  }

  return session.onEvent((e: ChatEvent) => {
    switch (e.type) {
      case 'session':
        chats.setResume(sessionId, e.resumeId, agent)
        break
      case 'user-message':
        save({ id: e.id, role: 'user', text: e.text, tools: [], createdAt: Date.now(), ...(e.attachments === undefined ? {} : { attachments: e.attachments }) })
        break
      case 'error':
        save({ id: e.id, role: 'system', text: e.message, tools: [], createdAt: Date.now() })
        break
      case 'message-delta':
        update(e.id, (m) => ({ ...m, text: m.text + e.text }))
        break
      case 'thinking-delta':
        update(e.id, (m) => ({ ...m, thinking: (m.thinking ?? '') + e.text }))
        break
      case 'tool-start':
        update(e.messageId, (m) => ({
          ...m,
          tools: [...m.tools, { id: e.id, tool: e.tool, input: e.input, output: '', status: 'running' }],
        }))
        break
      case 'tool-end': {
        const owner = [...open.values()].find((m) => m.tools.some((t) => t.id === e.id))
        if (owner === undefined) break
        const outcome = e.error === undefined ? { status: 'done' as const } : { status: 'error' as const, error: e.error }
        update(owner.id, (m) => ({
          ...m,
          tools: m.tools.map((t) => (t.id === e.id ? { ...t, output: e.output, ...outcome } : t)),
        }))
        break
      }
      case 'state':
        if (e.state === 'idle') open.clear()
        break
    }
  })
}

/**
 * Reports a chat's status and sub-agents on the event bus under the names a
 * terminal's use, so the sidebar, tabs and team panel show it like any other.
 */
export function publishChatStatus(sessionId: string, session: ChatSession, bus: EventBus): Subscription {
  const publish = (event: string, payload: unknown): void =>
    void bus.publish({ type: 'agent', executionId: sessionId, nodeId: event, data: JSON.stringify(payload) })
  return session.onEvent((e) => {
    if (e.type === 'user-message') publish('UserPromptSubmit', { prompt: e.text })
    if (e.type === 'subagent-start') {
      publish(e.type, { id: e.id, description: e.description, ...(e.parentId === undefined ? {} : { parentId: e.parentId }) })
    }
    if (e.type === 'subagent-end') publish('subagent-stop', { id: e.id })
    if (e.type === 'state') publish(e.state === 'working' ? 'PreToolUse' : 'Stop', {})
  })
}

/**
 * Bridges /chat/:id to a ChatSession. The first frames are the history
 * (including any message still streaming), the agent's conversation id, its
 * model, the current state and any approval still waiting; after that every ChatEvent goes out as a JSON text frame, and
 * ChatInput JSON frames come in. Token travels in the query, as with /pty and
 * /events. Like a PTY, the session outlives its sockets: the desktop drops the
 * socket on every engagement switch.
 */
export function attachChatSocket(
  http: Server,
  sessions: Map<string, ChatSession>,
  chats: ChatRepository,
  token: string,
  root: string,
): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true })

  http.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (!url.pathname.startsWith('/chat/')) return // let other upgrade handlers (e.g. /pty) run

    if (!isTrustedUpgrade(request.headers)) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
      return
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      const presented = url.searchParams.get('token') ?? ''
      if (!timingSafeCompare(presented, token)) {
        ws.close(4401, 'unauthorised')
        return
      }
      const id = url.pathname.slice('/chat/'.length)
      const session = sessions.get(id)
      if (session === undefined) {
        ws.close(4404, 'no such session')
        return
      }
      bind(ws, id, session, chats, root)
    })
  })

  return wss
}

const chatInputSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('message'),
    text: z.string(),
    attachments: z.array(z.object({ id: z.string(), name: z.string() })).default([]),
  }),
  z.object({ type: z.literal('model'), model: chatModelSchema.nullable(), effort: chatEffortSchema.nullable() }),
  z.object({ type: z.literal('interrupt') }),
  z.object({ type: z.literal('approval'), id: z.string(), decision: z.enum(['allow', 'always', 'deny']) }),
])

function parseInput(raw: unknown): ChatInput | undefined {
  let value: unknown
  try {
    value = JSON.parse(String(raw))
  } catch {
    return undefined
  }
  const input = chatInputSchema.safeParse(value).data
  return input?.type === 'message' && input.text.trim() === '' && input.attachments.length === 0 ? undefined : input
}

function bind(ws: WebSocket, sessionId: string, session: ChatSession, chats: ChatRepository, root: string): void {
  const send = (event: ChatEvent): void => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(event))
  }
  // Snapshot and subscription in one synchronous block so no event slips
  // between them.
  send({ type: 'history', messages: chats.history(sessionId) })
  if (session.resumeId !== undefined) send({ type: 'session', resumeId: session.resumeId })
  send({ type: 'model', ...session.model })
  send({ type: 'state', state: session.state })
  for (const approval of session.pendingApprovals()) send({ type: 'approval-request', approval })
  const subscription = session.onEvent(send)
  ws.on('close', () => subscription.dispose())
  session.onClose(() => ws.close())

  ws.on('message', (raw) => {
    const input = parseInput(raw)
    if (input?.type === 'interrupt') session.interrupt()
    if (input?.type === 'approval') session.answerApproval(input.id, input.decision)
    if (input?.type === 'model') session.selectModel(input.model, input.effort)
    if (input?.type === 'message') session.sendMessage(input.text, findAttachments(root, input.attachments ?? []))
  })
}
