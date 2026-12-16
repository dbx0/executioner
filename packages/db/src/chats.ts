import { and, asc, count, eq, max, ne } from 'drizzle-orm'
import type { ProjectDatabase } from './orm.js'
import { chatEntries, chats } from './tables.js'

export interface StoredChatTool {
  id: string
  tool: string
  input: string
  output: string
  error?: string
  status: 'running' | 'done' | 'error'
}

/** One message of an agent chat. `system` entries are errors shown in the conversation. */
export interface StoredChatMessage {
  id: string
  role: 'user' | 'assistant' | 'system'
  text: string
  thinking?: string
  attachments?: { id: string; name: string; image: boolean }[]
  tools: StoredChatTool[]
  createdAt: number
}

/** A past chat, as a list of them shows it. */
export interface StoredChat {
  /** The agent's own conversation id, which continues it. */
  resumeId: string
  /** The agent string it was opened with; empty for a chat from before that was kept. */
  agent: string
  firstPrompt: string
  messageCount: number
  modifiedAt: number
}

/**
 * The messages of each agent chat, keyed by the chat's session id. Session ids
 * last one engine run, so each chat also records the agent's own conversation
 * id, which is how its messages are found again after a restart.
 */
export class ChatRepository {
  private readonly orm: ProjectDatabase['orm']

  constructor(db: ProjectDatabase) {
    this.orm = db.orm
  }

  /** The chat's messages in the order they were added. */
  history(sessionId: string): StoredChatMessage[] {
    return this.orm
      .select()
      .from(chatEntries)
      .where(eq(chatEntries.sessionId, sessionId))
      .orderBy(asc(chatEntries.seq))
      .all()
      .map((row) => {
        const attachments = JSON.parse(row.attachments) as NonNullable<StoredChatMessage['attachments']>
        return {
          id: row.messageId,
          role: row.role as StoredChatMessage['role'],
          text: row.text,
          ...(row.thinking === '' ? {} : { thinking: row.thinking }),
          ...(attachments.length === 0 ? {} : { attachments }),
          tools: JSON.parse(row.tools) as StoredChatTool[],
          createdAt: row.createdAt,
        }
      })
  }

  /** Add a message, or replace the one with its id, which keeps its place. */
  save(sessionId: string, message: StoredChatMessage): void {
    const content = {
      text: message.text,
      tools: JSON.stringify(message.tools),
      thinking: message.thinking ?? '',
      attachments: JSON.stringify(message.attachments ?? []),
    }
    this.orm
      .insert(chatEntries)
      .values({ sessionId, messageId: message.id, role: message.role, createdAt: message.createdAt, ...content })
      .onConflictDoUpdate({ target: [chatEntries.sessionId, chatEntries.messageId], set: content })
      .run()
  }

  setResume(sessionId: string, resumeId: string, agent: string): void {
    this.orm
      .insert(chats)
      .values({ sessionId, resumeId, agent })
      .onConflictDoUpdate({ target: chats.sessionId, set: { resumeId, agent } })
      .run()
  }

  /** Every chat that can be resumed and has something in it, the latest first. */
  list(): StoredChat[] {
    return this.orm
      .select()
      .from(chats)
      .all()
      .flatMap(({ sessionId, resumeId, agent }) => {
        const of = eq(chatEntries.sessionId, sessionId)
        const totals = this.orm.select({ messages: count(), last: max(chatEntries.createdAt) }).from(chatEntries).where(of).get()
        const first = this.orm
          .select({ text: chatEntries.text })
          .from(chatEntries)
          .where(and(of, eq(chatEntries.role, 'user')))
          .orderBy(asc(chatEntries.seq))
          .limit(1)
          .get()
        if (totals === undefined || totals.messages === 0) return []
        return [{ resumeId, agent, firstPrompt: first?.text ?? '', messageCount: totals.messages, modifiedAt: totals.last ?? 0 }]
      })
      .sort((a, b) => b.modifiedAt - a.modifiedAt)
  }

  /** Move conversation `resumeId` to `sessionId`, the chat that now continues it. */
  adopt(resumeId: string, sessionId: string, agent: string): void {
    this.orm.transaction(() => {
      const rows = this.orm.select().from(chats).where(and(eq(chats.resumeId, resumeId), ne(chats.sessionId, sessionId))).all()
      for (const { sessionId: previous } of rows) {
        for (const message of this.history(previous)) {
          if (message.tools.some((t) => t.status === 'running')) this.save(previous, stopTools(message))
        }
        this.orm.update(chatEntries).set({ sessionId }).where(eq(chatEntries.sessionId, previous)).run()
        this.orm.delete(chats).where(eq(chats.sessionId, previous)).run()
      }
      this.setResume(sessionId, resumeId, agent)
    })
  }
}

/** A call still running when its engine stopped will never finish. */
function stopTools(message: StoredChatMessage): StoredChatMessage {
  return { ...message, tools: message.tools.map((t) => (t.status === 'running' ? { ...t, status: 'error', error: 'Stopped' } : t)) }
}
