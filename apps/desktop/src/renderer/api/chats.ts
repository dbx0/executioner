import { isAxiosError, type AxiosInstance } from 'axios'
import type { ChatAttachment } from '@exe/pty'

/** A skill a chat can call as `/name`. */
export interface ChatSkill {
  name: string
  description: string
}

/** Why a file could not be attached, in words the user can act on. */
export function attachProblem(name: string, error: unknown): string {
  const status = isAxiosError(error) ? error.response?.status : undefined
  if (status === 413) return `${name} is larger than 25 MB.`
  // The window can be newer than the engine behind it, which only a restart replaces.
  if (status === 404) return `Could not attach ${name}. Close the app and open it again to finish updating.`
  if (status === undefined) return `Could not attach ${name}. The engine did not answer.`
  return `Could not attach ${name}. The engine reported an error (${status}).`
}

export const chatsApi = (client: AxiosInstance) => ({
  attach: (file: File) =>
    client
      .post<ChatAttachment>('/chats/attachments', file, {
        params: { name: file.name },
        headers: { 'content-type': 'application/octet-stream' },
      })
      .then((r) => r.data),
  /** An attached image's bytes, for showing it. */
  image: (id: string) => client.get<Blob>(`/chats/attachments/${encodeURIComponent(id)}`, { responseType: 'blob' }).then((r) => r.data),
  skills: (agent: string) => client.get<ChatSkill[]>('/chats/skills', { params: { agent } }).then((r) => r.data),
})
