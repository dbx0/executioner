import { asObject, asString, contentText, parseJsonLine, type Json } from './json.js'
import type { ChatAgentEvent, ChatDriver, ChatLineParser } from './types.js'

/** An MCP server's tool, `mcp__<server>__<tool>`, shown as `<server>.<tool>` like the other drivers name it. */
function toolName(tool: string): string {
  const mcp = /^mcp__([\w-]+)__(\w+)$/.exec(tool)
  return mcp === null ? tool : `${mcp[1]}.${mcp[2]}`
}

/**
 * `dsh --profile headless --json`. One JSON object per line: the run opens with `session`, every step is
 * `status` around its committed `thinking` and `text` blocks and its `tool_call` / `tool_result` pairs, and
 * `final` carries the whole answer once more. A text block over 8 KB arrives cut, where `final` is lossless.
 * Verified against dsh 0.4.0-rc.2.
 */
function createParser(turnId: string): ChatLineParser {
  let messageId = `${turnId}-start`
  /** The answer as the `text` events have shown it, to tell what `final` still adds. */
  let shown = ''
  let ended = false

  const turnFailure = (reason: unknown): ChatAgentEvent[] => {
    const info = asObject(reason)
    const kind = asString(info?.kind)
    if (ended || kind === undefined || kind === 'completed') return []
    ended = true
    const detail = asString(asObject(info?.error)?.message) ?? asString(info?.message)
    return [{ type: 'failure', message: detail === undefined ? `dsh ended the turn: ${kind}` : `dsh ended the turn: ${kind}: ${detail}` }]
  }

  const toolEnd = (id: string, event: Json): ChatAgentEvent[] => {
    const output = contentText(event.result)
    if (event.status !== 'error') return [{ type: 'tool-end', id, output }]
    // A failed call repeats its reason as the first line of its output.
    const error = asObject(event.error)
    const reason = asString(error?.reason)
    const [first = '', ...rest] = output.split('\n')
    const stripped = first.replace(/^Error: /, '')
    const message = reason ?? (stripped === '' ? [asString(error?.name), asString(error?.code)].filter((p) => p !== undefined).join(' ') : stripped)
    return message === ''
      ? [{ type: 'tool-end', id, output }]
      : [{ type: 'tool-end', id, output: reason === undefined ? rest.join('\n') : output, error: message }]
  }

  return (line) => {
    const event = parseJsonLine(line)
    if (event === undefined) return []
    switch (event.type) {
      case 'session': {
        const resumeId = asString(event.sessionId)
        return resumeId === undefined || resumeId === '' ? [] : [{ type: 'session', resumeId }]
      }
      case 'status':
        // Every step is one assistant message, which numbers share between turns.
        if (event.phase === 'step_start') messageId = `${turnId}-${String(event.turn)}-${String(event.step)}`
        return event.phase === 'turn_end' ? turnFailure(event.reason) : []
      case 'thinking': {
        const text = asString(event.text) ?? ''
        return text === '' ? [] : [{ type: 'thinking-delta', id: messageId, text }]
      }
      case 'text': {
        const text = asString(event.text) ?? ''
        shown += text
        return text === '' ? [] : [{ type: 'message-delta', id: messageId, text }]
      }
      case 'tool_call': {
        const input = event.input
        return [
          {
            type: 'tool-start',
            id: `${turnId}-${String(event.callId)}`,
            messageId,
            tool: toolName(String(event.tool ?? 'tool')),
            // Arguments the model did not write as JSON arrive as the text it wrote.
            input: typeof input === 'string' ? input : JSON.stringify(input ?? {}),
          },
        ]
      }
      case 'tool_result':
        return toolEnd(`${turnId}-${String(event.callId)}`, event)
      case 'final': {
        const events = turnFailure(event.reason)
        const answer = asString(event.text) ?? ''
        const rest = answer.startsWith(shown) ? answer.slice(shown.length) : ''
        if (rest !== '') events.push({ type: 'message-delta', id: messageId, text: rest })
        return events
      }
      case 'error':
        return [{ type: 'failure', message: asString(event.message) ?? 'dsh failed' }]
      default:
        return []
    }
  }
}

export const dshDriver: ChatDriver = { createParser, staleResume: /session .* does not exist/i }
