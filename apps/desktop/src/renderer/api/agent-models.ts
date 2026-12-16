import type { AxiosInstance } from 'axios'

/** A model an agent can be pinned to (mirrors the engine's). */
export interface AgentModel {
  id: string
  label: string
  detail?: string
  /** Who serves it and, when they resell others' models, who made it. */
  group?: string[]
  /** The exact model an alias stands for. */
  resolves?: string
  /** The effort levels it takes, lowest first. */
  efforts: string[]
}

/** `source` says whether they came from the agent's CLI, a known set, or couldn't be listed. */
export interface AgentModelsResult {
  agent: string
  models: AgentModel[]
  /** The effort levels that can be set while the agent is left on its default model. */
  defaultEfforts: string[]
  source: 'cli' | 'known' | 'none'
}

export const agentModelsApi = (client: AxiosInstance) => ({
  list: (agent: string) =>
    client.get<AgentModelsResult>('/agent-models', { params: { agent } }).then((r) => r.data),
})
