import { isTeamAgentString, teamBaseOf } from '../api/saved-agents.js'
import { AGENT_LABELS } from './agent-labels.js'

/** Agents the engine can run as a chat. Kept in step with `chatDriverFor` in @exe/pty, which the renderer cannot load. */
const CHAT_AGENTS: readonly string[] = ['claude', 'codex', 'opencode', 'gemini', 'antigravity', 'notholy']

/** The CLI a chat runs: a team's is its lead's. */
export function chatCliOf(agent: string): string {
  return isTeamAgentString(agent) ? teamBaseOf(agent) : agent
}

export function isChatAgent(agent: string): boolean {
  return CHAT_AGENTS.includes(chatCliOf(agent))
}

/** An agent's display name, with a team named after its lead. */
export function agentDisplayName(agent: string): string {
  return isTeamAgentString(agent) ? `${AGENT_LABELS[teamBaseOf(agent)]} team` : (AGENT_LABELS[agent] ?? agent)
}
