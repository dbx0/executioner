import axios, { type AxiosInstance } from 'axios'

export type CredentialKind = 'basic' | 'bearer' | 'header' | 'login' | 'code'

/** A vault credential as the engine describes it. The secret is never part of it. */
export interface Credential {
  id: string
  name: string
  kind: CredentialKind
  host: string
  includeSubdomains: boolean
  username: string
  headerName: string
  allowInvalidCert: boolean
  source: 'operator' | 'agent-request'
  sessionOnly: boolean
  createdAt: string
  updatedAt: string
  lastUsedAt: string | null
}

export interface CredentialDraft {
  name: string
  kind: CredentialKind
  host: string
  includeSubdomains: boolean
  username: string
  headerName: string
  secret: string
  allowInvalidCert: boolean
}

/** What an agent asked the operator for. */
export interface CredentialAsk {
  id: string
  sessionId: string
  name: string
  kind: CredentialKind
  host: string
  username: string
  headerName: string
  reason: string
  includeSubdomains: boolean
  allowInvalidCert: boolean
  /** For a one-time code: how many characters the form expects. */
  digits?: number
  replacesId?: string
  scopeStatus?: string
  askedAt: number
}

export type CredentialAnswer = { decision: 'deny' } | ({ decision: 'save'; persist: boolean } & CredentialDraft)

export const credentialsApi = (client: AxiosInstance) => ({
  list: () => client.get<Credential[]>('/credentials').then((r) => r.data),
  create: (draft: CredentialDraft) => client.post<Credential>('/credentials', draft).then((r) => r.data),
  /** An empty `secret` keeps the stored one. */
  update: (id: string, draft: CredentialDraft) => client.put<Credential>(`/credentials/${encodeURIComponent(id)}`, draft).then((r) => r.data),
  remove: (id: string) => client.delete(`/credentials/${encodeURIComponent(id)}`).then(() => undefined),
  asks: () => client.get<CredentialAsk[]>('/credential-asks').then((r) => r.data),
  answer: (askId: string, answer: CredentialAnswer) =>
    client.post(`/credential-asks/${encodeURIComponent(askId)}/answer`, answer).then(() => undefined),
  config: () => client.get<{ proxy: boolean }>('/vault-config').then((r) => r.data),
  setConfig: (config: { proxy: boolean }) => client.put<{ proxy: boolean }>('/vault-config', config).then((r) => r.data),
})

/** The engine's own words for a refused write ("A credential named x already exists."), else a plain fallback. */
export function credentialError(e: unknown): string {
  if (axios.isAxiosError(e)) {
    const message = (e.response?.data as { error?: unknown } | undefined)?.error
    if (typeof message === 'string' && message !== '') return message
  }
  return 'The credential could not be saved. Try again.'
}
