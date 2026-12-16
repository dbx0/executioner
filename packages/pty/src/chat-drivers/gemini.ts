import { asObject, asString, contentText, parseJsonLine } from './json.js'
import type { ChatDriver, ChatLineParser } from './types.js'

/** `gemini --output-format stream-json`. Messages carry no id; a new one begins after each round of tools. */
function createParser(turnId: string): ChatLineParser {
  let count = 0
  let afterTool = false
  const messageId = (): string => `${turnId}-${count}`

  return (line) => {
    const event = parseJsonLine(line)
    switch (event?.type) {
      case 'init': {
        const resumeId = asString(event.session_id)
        return resumeId === undefined ? [] : [{ type: 'session', resumeId }]
      }
      case 'message': {
        const text = asString(event.content)
        if (event.role !== 'assistant' || text === undefined || text === '') return []
        if (afterTool) {
          count++
          afterTool = false
        }
        return [{ type: 'message-delta', id: messageId(), text }]
      }
      case 'tool_use':
        afterTool = true
        return [
          {
            type: 'tool-start',
            id: `${turnId}-${String(event.tool_id)}`,
            messageId: messageId(),
            tool: String(event.tool_name),
            input: JSON.stringify(event.parameters ?? {}),
          },
        ]
      case 'tool_result': {
        const id = `${turnId}-${String(event.tool_id)}`
        const output = contentText(event.output)
        if (event.status !== 'error') return [{ type: 'tool-end', id, output }]
        return [{ type: 'tool-end', id, output, error: asString(asObject(event.error)?.message) ?? 'Failed' }]
      }
      case 'error':
      case 'result': {
        const failed = event.type === 'error' ? event.severity === 'error' : event.status === 'error'
        const message = asString(event.message) ?? asString(asObject(event.error)?.message)
        return failed && message !== undefined ? [{ type: 'failure', message }] : []
      }
      default:
        return []
    }
  }
}

export const geminiDriver: ChatDriver = {
  createParser,
  staleResume: /Invalid session identifier|No previous sessions found/i,
}
