import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { chatDriverFor, type ChatMessage } from '@exe/pty'

/** Enough to pick a conversation back up; a long one would only slow the chat down. */
const MAX_MESSAGES = 300

/** Encode an absolute project root the way Claude Code names its transcript dir. */
export function encodeProjectDir(root: string): string {
  return root.replace(/[^a-zA-Z0-9]/g, '-')
}

/** Where Claude Code keeps the transcripts of the sessions started in `root`. */
export function transcriptDir(root: string): string {
  return join(homedir(), '.claude', 'projects', encodeProjectDir(root))
}

/** What the operator typed in a `user` entry, or undefined for a tool result or anything the CLI wrote itself. */
function typedText(content: unknown): string | undefined {
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.flatMap((b: { type?: unknown; text?: unknown }) => (b.type === 'text' && typeof b.text === 'string' ? [b.text] : [])).join('\n')
        : ''
  const trimmed = text.trim()
  return trimmed === '' || trimmed.startsWith('<') ? undefined : trimmed
}

/**
 * A Claude transcript as chat messages, so a conversation held in a terminal
 * can be read when it is continued as a chat. Its assistant and tool entries
 * have the shape of the CLI's streamed ones, so the chat's own parser reads
 * them.
 */
export function transcriptMessages(text: string): ChatMessage[] {
  const parse = chatDriverFor('claude')!.createParser('transcript')
  const messages = new Map<string, ChatMessage>()

  for (const line of text.split('\n')) {
    let entry: { type?: unknown; uuid?: unknown; timestamp?: unknown; isMeta?: unknown; isSidechain?: unknown; message?: { content?: unknown } }
    try {
      entry = JSON.parse(line) as typeof entry
    } catch {
      continue
    }
    // A sidechain is a sub-agent's own conversation.
    if ((entry.type !== 'user' && entry.type !== 'assistant') || entry.isMeta === true || entry.isSidechain === true) continue
    const createdAt = Date.parse(String(entry.timestamp)) || 0
    const typed = entry.type === 'user' ? typedText(entry.message?.content) : undefined
    if (typed !== undefined) {
      const id = String(entry.uuid)
      messages.set(id, { id, role: 'user', text: typed, tools: [], createdAt })
      continue
    }
    const edit = (id: string, change: (m: ChatMessage) => ChatMessage): void =>
      void messages.set(id, change(messages.get(id) ?? { id, role: 'assistant', text: '', tools: [], createdAt }))
    for (const e of parse(line)) {
      if (e.type === 'message-delta') edit(e.id, (m) => ({ ...m, text: m.text + e.text }))
      if (e.type === 'thinking-delta') edit(e.id, (m) => ({ ...m, thinking: (m.thinking ?? '') + e.text }))
      if (e.type === 'tool-start') {
        // Until its result shows up further down.
        const call = { id: e.id, tool: e.tool, input: e.input, output: '', status: 'error' as const, error: 'Stopped' }
        edit(e.messageId, (m) => ({ ...m, tools: [...m.tools, call] }))
      }
      if (e.type === 'tool-end') {
        const owner = [...messages.values()].find((m) => m.tools.some((t) => t.id === e.id))
        if (owner === undefined) continue
        const tools = owner.tools.map((t) => {
          if (t.id !== e.id) return t
          const { error: _pending, ...call } = t
          return { ...call, output: e.output, ...(e.error === undefined ? { status: 'done' as const } : { status: 'error' as const, error: e.error }) }
        })
        messages.set(owner.id, { ...owner, tools })
      }
    }
  }
  return [...messages.values()].slice(-MAX_MESSAGES)
}

/** The messages of Claude conversation `id` held in `root`, or none when it has no readable transcript. */
export function readTranscript(root: string, id: string): ChatMessage[] {
  if (!/^[\w-]+$/.test(id)) return []
  try {
    return transcriptMessages(readFileSync(join(transcriptDir(root), `${id}.jsonl`), 'utf8'))
  } catch {
    return []
  }
}
