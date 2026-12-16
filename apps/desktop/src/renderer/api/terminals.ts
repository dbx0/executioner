import type { AxiosInstance } from 'axios'

export interface CreatedTerminal {
  id: string
  /** The mode the engine used, which is 'terminal' for an agent it cannot run as a chat. */
  mode?: 'terminal' | 'chat'
}

export type TerminalSpec = { kind: 'shell' } | { agent: string; resume?: string; prompt?: string; mode?: 'terminal' | 'chat'; model?: string; effort?: string }

export const terminalsApi = (client: AxiosInstance) => ({
  create: (spec: TerminalSpec) =>
    client.post<CreatedTerminal>('/terminals', spec).then((r) => r.data),
  /** End a chat and stop its agent. */
  closeChat: (id: string) => client.delete(`/terminals/${encodeURIComponent(id)}/chat`),
})
