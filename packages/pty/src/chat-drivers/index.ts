import { antigravityDriver } from './antigravity.js'
import { claudeDriver } from './claude.js'
import { codexDriver } from './codex.js'
import { geminiDriver } from './gemini.js'
import { opencodeDriver } from './opencode.js'
import type { ChatDriver } from './types.js'

const CHAT_DRIVERS = new Map<string, ChatDriver>([
  ['claude', claudeDriver],
  ['codex', codexDriver],
  ['opencode', opencodeDriver],
  ['gemini', geminiDriver],
  ['antigravity', antigravityDriver],
  // `notholy exec --json` prints the same events as codex.
  ['notholy', codexDriver],
])

/** The chat driver for an agent CLI, or undefined when it can only run in a terminal. */
export function chatDriverFor(agent: string): ChatDriver | undefined {
  return CHAT_DRIVERS.get(agent)
}
