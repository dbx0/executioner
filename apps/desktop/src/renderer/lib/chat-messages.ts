import type { ChatEvent, ChatMessage, ChatToolCall } from '@exe/pty'

function message(id: string, role: ChatMessage['role'], text: string): ChatMessage {
  return { id, role, text, tools: [], createdAt: Date.now() }
}

/** Change message `id`, adding it to the end first when this is its first event. */
function upsert(messages: ChatMessage[], id: string, change: (m: ChatMessage) => ChatMessage): ChatMessage[] {
  if (!messages.some((m) => m.id === id)) return [...messages, change(message(id, 'assistant', ''))]
  return messages.map((m) => (m.id === id ? change(m) : m))
}

/** Fold one engine event into the message list. Messages it does not touch keep their identity. */
export function applyChatEvent(messages: ChatMessage[], ev: ChatEvent): ChatMessage[] {
  switch (ev.type) {
    case 'history':
      return ev.messages
    case 'user-message':
      return [...messages, { ...message(ev.id, 'user', ev.text), ...(ev.attachments === undefined ? {} : { attachments: ev.attachments }) }]
    case 'error':
      return [...messages, message(ev.id, 'system', ev.message)]
    case 'message-delta':
      return upsert(messages, ev.id, (m) => ({ ...m, text: m.text + ev.text }))
    case 'thinking-delta':
      return upsert(messages, ev.id, (m) => ({ ...m, thinking: (m.thinking ?? '') + ev.text }))
    case 'tool-start': {
      const call: ChatToolCall = { id: ev.id, tool: ev.tool, input: ev.input, output: '', status: 'running' }
      return upsert(messages, ev.messageId, (m) => ({ ...m, tools: [...m.tools, call] }))
    }
    case 'tool-end':
      return messages.map((m) =>
        m.tools.some((t) => t.id === ev.id)
          ? {
              ...m,
              tools: m.tools.map((t) =>
                t.id !== ev.id
                  ? t
                  : { ...t, output: ev.output, ...(ev.error === undefined ? { status: 'done' } : { status: 'error', error: ev.error }) },
              ),
            }
          : m,
      )
    default:
      return messages
  }
}

const SUMMARY_KEYS = ['command', 'file_path', 'filePath', 'path', 'pattern', 'query', 'url', 'description']

/** A tool call's arguments, or none when the input is not a JSON object. */
export function parseInput(input: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(input)
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** The one line that says what a tool call does: its command or path when it has one, else its raw input. */
export function toolSummary(input: string): string {
  const parsed = parseInput(input)
  for (const key of SUMMARY_KEYS) {
    const value = parsed[key]
    if (typeof value === 'string' && value !== '') return value
  }
  return input === '{}' ? '' : input
}

/** Tool input laid out for reading. */
export function prettyInput(input: string): string {
  try {
    return JSON.stringify(JSON.parse(input), null, 2)
  } catch {
    return input
  }
}
