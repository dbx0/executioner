import { asObject, asString, contentText, parseJsonLine, type Json } from './json.js'
import type { ChatAgentEvent, ChatDriver, ChatLineParser } from './types.js'

/** The tool name and input to show for a codex item, or undefined when it is not a tool call. */
function toolOf(item: Json): { tool: string; input: string } | undefined {
  switch (item.type) {
    case 'command_execution':
      return { tool: 'shell', input: JSON.stringify({ command: item.command }) }
    case 'mcp_tool_call':
      return { tool: `${String(item.server)}.${String(item.tool)}`, input: JSON.stringify(item.arguments ?? {}) }
    case 'file_change':
      return { tool: 'edit', input: JSON.stringify({ changes: item.changes }) }
    case 'web_search':
      return { tool: 'web_search', input: JSON.stringify({ query: item.query }) }
    default:
      return undefined
  }
}

function toolEnd(id: string, item: Json): ChatAgentEvent {
  const output =
    item.type === 'command_execution'
      ? (asString(item.aggregated_output) ?? '')
      : item.type === 'mcp_tool_call'
        ? contentText(asObject(item.result)?.content)
        : ''
  if (item.status !== 'failed' && item.status !== 'declined') return { type: 'tool-end', id, output }
  const fallback = typeof item.exit_code === 'number' ? `Exit code ${item.exit_code}` : 'Failed'
  return { type: 'tool-end', id, output, error: asString(asObject(item.error)?.message) ?? fallback }
}

/** `codex exec --json`. Item ids restart at item_0 on every run, so they are prefixed with the turn. */
function createParser(turnId: string): ChatLineParser {
  let messageId = `${turnId}-start`
  const started = new Set<string>()

  return (line) => {
    const event = parseJsonLine(line)
    if (event === undefined) return []
    if (event.type === 'thread.started') {
      const resumeId = asString(event.thread_id)
      return resumeId === undefined ? [] : [{ type: 'session', resumeId }]
    }
    if (event.type === 'turn.failed') {
      return [{ type: 'failure', message: asString(asObject(event.error)?.message) ?? 'The agent reported an error' }]
    }
    if (event.type === 'error') {
      return [{ type: 'failure', message: asString(event.message) ?? 'The agent reported an error' }]
    }
    const item = asObject(event.item)
    if (item === undefined || (event.type !== 'item.started' && event.type !== 'item.completed')) return []
    const id = `${turnId}-${String(item.id)}`
    const completed = event.type === 'item.completed'
    if (item.type === 'agent_message') {
      const text = asString(item.text)
      if (!completed || text === undefined || text === '') return []
      messageId = id
      return [{ type: 'message-delta', id, text }]
    }
    if (item.type === 'reasoning') {
      const text = asString(item.text)
      return completed && text !== undefined && text !== '' ? [{ type: 'thinking-delta', id, text }] : []
    }
    const tool = toolOf(item)
    if (tool === undefined) return []
    const events: ChatAgentEvent[] = []
    if (!started.has(id)) {
      started.add(id)
      events.push({ type: 'tool-start', id, messageId, ...tool })
    }
    if (completed) events.push(toolEnd(id, item))
    return events
  }
}

export const codexDriver: ChatDriver = { createParser, staleResume: /no rollout found/i }
