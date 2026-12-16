import { asObject, asString, contentText, parseJsonLine, type Json } from './json.js'
import type { ChatAgentEvent, ChatDriver, ChatLineParser } from './types.js'

function toolEnd(id: string, info: Json | undefined): ChatAgentEvent {
  const output = contentText(info?.output)
  const error = asObject(info?.error)
  if (error === undefined) return { type: 'tool-end', id, output }
  const message = asString(error.message) ?? 'Failed'
  // A failed MCP call repeats its message as its output.
  return { type: 'tool-end', id, output: output === message ? '' : output, error: message }
}

/**
 * `agy -p --output-format stream-json`. Everything the agent does is a numbered
 * step, sent as ACTIVE while it runs and DONE or ERROR once it ends; a short step may
 * only send DONE. Step numbers are prefixed with the turn to keep ids unique.
 */
function createParser(turnId: string): ChatLineParser {
  let messageId = `${turnId}-start`
  const started = new Set<string>()

  const step = (update: Json): ChatAgentEvent[] => {
    const id = `${turnId}-${String(update.step_index)}`
    if (update.step_type === 'agent_response') {
      const text = asString(update.text_delta)
      if (text === undefined || text === '') return []
      messageId = id
      return [{ type: 'message-delta', id, text }]
    }
    if (update.step_type !== 'tool') return []
    const info = asObject(update.tool_info)
    const events: ChatAgentEvent[] = []
    if (!started.has(id)) {
      started.add(id)
      const parameters = asObject(info?.parameters)
      const name = asString(update.tool_name) ?? asString(info?.name) ?? 'tool'
      // MCP calls all go through one tool; show the one they are for.
      const call =
        name === 'call_mcp_tool'
          ? { tool: `${String(parameters?.ServerName)}.${String(parameters?.ToolName)}`, input: parameters?.Arguments }
          : { tool: name, input: parameters }
      events.push({ type: 'tool-start', id, messageId, tool: call.tool, input: JSON.stringify(call.input ?? {}) })
    }
    if (update.state !== 'ACTIVE') events.push(toolEnd(id, info))
    return events
  }

  return (line) => {
    const event = parseJsonLine(line)
    if (event?.event === 'init') {
      const resumeId = asString(event.conversation_id)
      return resumeId === undefined || resumeId === '' ? [] : [{ type: 'session', resumeId }]
    }
    if (event?.event === 'step_update') {
      const update = asObject(event.step_update)
      return update === undefined ? [] : step(update)
    }
    const result = event?.event === 'result' ? asObject(event.result) : undefined
    if (result === undefined || result.status === 'SUCCESS') return []
    return [{ type: 'failure', message: asString(result.error) ?? `Antigravity ended with status ${String(result.status)}` }]
  }
}

export const antigravityDriver: ChatDriver = { createParser, staleResume: /conversation .* not found/i }
