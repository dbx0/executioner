import type { AxiosInstance } from 'axios'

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

export const sessionsApi = (client: AxiosInstance) => ({
  list: () => client.get<{ sessions: SessionSummary[] }>('/sessions').then((r) => r.data.sessions),
})
