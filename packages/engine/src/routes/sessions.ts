import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { Hono } from 'hono'
import type { Project } from '@exe/project'
import { transcriptDir } from '../agents/claude-transcript.js'

/**
 * Lists the past agent sessions of this engagement: the chats held in the app,
 * with any agent, and the transcripts Claude Code recorded, which also cover
 * its terminals. Claude stores those at ~/.claude/projects/<encoded>/*.jsonl,
 * where <encoded> is the project root with every non-alphanumeric character
 * replaced by '-'. Mounted under the bearer-guarded /api router; a missing or
 * unreadable transcript directory just leaves them out.
 */

export interface SessionSummary {
  /** The agent's own conversation id, which continues it. */
  id: string
  /** The agent string to continue it with. */
  agent: string
  /** It was held as a chat, so it goes on as one. */
  chat: boolean
  title: string
  firstPrompt: string | null
  messageCount: number
  modifiedAt: number
}

/**
 * Pull the first human prompt and the user/assistant message count out of a
 * raw .jsonl transcript. The first prompt is the first user entry whose content
 * resolves to a non-empty string that is not a tool/command/meta marker (does
 * not start with '<'); it is whitespace-collapsed and capped at 100 chars.
 */
export function summarizeTranscript(text: string): {
  firstPrompt: string | null
  messageCount: number
} {
  let firstPrompt: string | null = null
  let messageCount = 0

  for (const line of text.split('\n')) {
    if (line === '') continue
    let entry: unknown
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as { type?: unknown; message?: unknown }
    if (record.type === 'user' || record.type === 'assistant') messageCount++

    if (firstPrompt === null && record.type === 'user') {
      const content = resolveContent(record.message)
      if (content !== null) {
        const collapsed = content.trim().replace(/\s+/g, ' ')
        if (collapsed !== '' && !collapsed.startsWith('<')) {
          firstPrompt = collapsed.slice(0, 100)
        }
      }
    }
  }

  return { firstPrompt, messageCount }
}

/** Resolve an entry's message content to a string, or null when there is none. */
function resolveContent(message: unknown): string | null {
  if (typeof message !== 'object' || message === null) return null
  const content = (message as { content?: unknown }).content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const textPart = content.find(
      (p): p is { type: string; text?: unknown } =>
        typeof p === 'object' && p !== null && (p as { type?: unknown }).type === 'text',
    )
    if (textPart !== undefined && typeof textPart.text === 'string') return textPart.text
  }
  return null
}

function transcripts(dir: string): SessionSummary[] {
  let files: string[]
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
  } catch {
    return []
  }
  return files.flatMap((file) => {
    try {
      const abs = path.join(dir, file)
      const id = file.slice(0, -'.jsonl'.length)
      const { firstPrompt, messageCount } = summarizeTranscript(readFileSync(abs, 'utf8'))
      return [{ id, agent: 'claude', chat: false, title: firstPrompt ?? id, firstPrompt, messageCount, modifiedAt: statSync(abs).mtimeMs }]
    } catch {
      return []
    }
  })
}

export function sessionRoutes(project: Project): Hono {
  const app = new Hono()
  const dir = transcriptDir(project.root)

  app.get('/sessions', (c) => {
    const byId = new Map(transcripts(dir).map((s) => [s.id, s]))
    for (const chat of project.chats.list()) {
      const transcript = byId.get(chat.resumeId)
      // A chat from before its agent was kept can only be told by its transcript.
      const agent = chat.agent === '' ? transcript?.agent : chat.agent
      if (agent === undefined) continue
      const firstPrompt = chat.firstPrompt.trim().replace(/\s+/g, ' ').slice(0, 100)
      byId.set(chat.resumeId, {
        id: chat.resumeId,
        agent,
        chat: true,
        title: firstPrompt === '' ? (transcript?.title ?? chat.resumeId) : firstPrompt,
        firstPrompt: firstPrompt === '' ? null : firstPrompt,
        messageCount: chat.messageCount,
        modifiedAt: Math.max(chat.modifiedAt, transcript?.modifiedAt ?? 0),
      })
    }
    return c.json({ sessions: [...byId.values()].sort((a, b) => b.modifiedAt - a.modifiedAt) })
  })

  return app
}
