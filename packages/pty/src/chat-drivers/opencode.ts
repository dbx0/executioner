import { asObject, asString, contentText, parseJsonLine, subagentLabel } from './json.js'
import type { ChatAgentEvent, ChatDriver, ChatLineParser } from './types.js'

/**
 * `opencode run --format json`. A text part arrives once it is complete, and a
 * tool call once it has finished, so each call starts and ends on one line.
 */
function createParser(): ChatLineParser {
  let resumeId: string | undefined
  const hasText = new Set<string>()

  const read: ChatLineParser = (line) => {
    const event = parseJsonLine(line)
    const part = asObject(event?.part)
    const messageId = asString(part?.messageID)
    if (event?.type === 'error') {
      const error = asObject(event.error)
      const message = asString(error?.message) ?? asString(asObject(error?.data)?.message) ?? asString(error?.name)
      return [{ type: 'failure', message: message ?? 'OpenCode reported an error' }]
    }
    if (part === undefined || messageId === undefined) return []
    if (event?.type === 'text') {
      const text = asString(part.text)
      if (text === undefined || text === '') return []
      const separator = hasText.has(messageId) ? '\n\n' : ''
      hasText.add(messageId)
      return [{ type: 'message-delta', id: messageId, text: separator + text }]
    }
    if (event?.type === 'reasoning') {
      const text = asString(part.text)?.trim()
      return text === undefined || text === '' ? [] : [{ type: 'thinking-delta', id: messageId, text: `${text}\n\n` }]
    }
    if (event?.type === 'tool_use') {
      const id = asString(part.callID) ?? String(part.id)
      const state = asObject(part.state)
      const input = asObject(state?.input)
      // It runs in the background and nothing reports its end but the turn's.
      const delegated: ChatAgentEvent[] =
        (part.tool === 'task' || part.tool === 'subagent') && state?.status !== 'error'
          ? [{ type: 'subagent-start', id, description: subagentLabel(input?.agent ?? input?.subagent_type, input?.description) }]
          : []
      return [
        { type: 'tool-start', id, messageId, tool: String(part.tool), input: JSON.stringify(state?.input ?? {}) },
        state?.status === 'error'
          ? { type: 'tool-end', id, output: '', error: asString(state.error) ?? 'Failed' }
          : { type: 'tool-end', id, output: contentText(state?.output) },
        ...delegated,
      ]
    }
    return []
  }

  return (line) => {
    const events = read(line)
    const id = asString(parseJsonLine(line)?.sessionID)
    if (id === undefined || id === resumeId) return events
    resumeId = id
    return [{ type: 'session', resumeId: id }, ...events]
  }
}

// No staleResume: `--session` creates a conversation whose id no longer exists.
export const opencodeDriver: ChatDriver = { createParser }
