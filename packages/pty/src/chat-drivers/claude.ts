import { asObject, asString, contentText, parseJsonLine, subagentLabel } from './json.js'
import type { ChatAgentEvent, ChatDriver, ChatLineParser } from './types.js'

/** Task statuses that mean a sub-agent has finished. */
const FINISHED = ['completed', 'failed', 'killed', 'stopped']

/** The sub-agents a message starts. `parentId` is set when the message is itself a sub-agent's. */
function startedSubagents(message: Record<string, unknown> | undefined, parentId: string | undefined): ChatAgentEvent[] {
  if (!Array.isArray(message?.content)) return []
  return message.content.flatMap((raw): ChatAgentEvent[] => {
    const block = asObject(raw)
    if (block?.type !== 'tool_use' || (block.name !== 'Agent' && block.name !== 'Task')) return []
    const input = asObject(block.input)
    const description = subagentLabel(input?.subagent_type, input?.description)
    return [{ type: 'subagent-start', id: String(block.id), description, ...(parentId === undefined ? {} : { parentId }) }]
  })
}

/**
 * `claude -p --output-format stream-json --verbose --include-partial-messages`.
 * Text arrives as stream_event deltas. Each finished content block then follows
 * as its own `assistant` event holding only that block, all under one message id.
 */
function createParser(): ChatLineParser {
  let streamingId: string | undefined
  const streamed = new Set<string>()
  const streamedThinking = new Set<string>()
  const hasText = new Set<string>()
  const hasThinking = new Set<string>()

  /** Keeps two text blocks of one message apart. */
  const separator = (id: string): string => (hasText.has(id) ? '\n\n' : '')

  /** Claude reports its progress through a thinking block with empty deltas, then sends a summary of it. */
  const thinking = (id: string, text: string | undefined): ChatAgentEvent[] => {
    if (text === undefined || text === '') return []
    hasThinking.add(id)
    return [{ type: 'thinking-delta', id, text }]
  }

  const streamEvent = (event: Record<string, unknown> | undefined): ChatAgentEvent[] => {
    if (event?.type === 'message_start') {
      streamingId = asString(asObject(event.message)?.id)
      return []
    }
    const id = streamingId
    if (id === undefined) return []
    if (event?.type === 'content_block_start' && asObject(event.content_block)?.type === 'text') {
      const text = separator(id)
      return text === '' ? [] : [{ type: 'message-delta', id, text }]
    }
    if (event?.type === 'content_block_start' && asObject(event.content_block)?.type === 'thinking') {
      return hasThinking.has(id) ? thinking(id, '\n\n') : []
    }
    const delta = event?.type === 'content_block_delta' ? asObject(event.delta) : undefined
    if (delta?.type === 'thinking_delta') {
      streamedThinking.add(id)
      return thinking(id, asString(delta.thinking))
    }
    const text = delta?.type === 'text_delta' ? asString(delta.text) : undefined
    if (text === undefined || text === '') return []
    streamed.add(id)
    hasText.add(id)
    return [{ type: 'message-delta', id, text }]
  }

  const assistant = (message: Record<string, unknown> | undefined): ChatAgentEvent[] => {
    const id = asString(message?.id)
    // A synthetic message repeats an API error the `result` event also reports.
    if (id === undefined || message?.model === '<synthetic>' || !Array.isArray(message?.content)) return []
    const events: ChatAgentEvent[] = []
    for (const raw of message.content) {
      const block = asObject(raw)
      const text = asString(block?.text)
      if (block?.type === 'text' && text !== undefined && text !== '' && !streamed.has(id)) {
        events.push({ type: 'message-delta', id, text: separator(id) + text })
        hasText.add(id)
      } else if (block?.type === 'thinking' && !streamedThinking.has(id)) {
        events.push(...thinking(id, asString(block.thinking)))
      } else if (block?.type === 'tool_use') {
        events.push({
          type: 'tool-start',
          id: String(block.id),
          messageId: id,
          tool: String(block.name),
          input: JSON.stringify(block.input ?? {}),
        })
      }
    }
    return events
  }

  const toolResults = (message: Record<string, unknown> | undefined): ChatAgentEvent[] => {
    if (!Array.isArray(message?.content)) return []
    const events: ChatAgentEvent[] = []
    for (const raw of message.content) {
      const block = asObject(raw)
      const id = asString(block?.tool_use_id)
      if (block?.type !== 'tool_result' || id === undefined) continue
      const output = contentText(block.content)
      events.push(
        block.is_error === true
          ? { type: 'tool-end', id, output: '', error: output === '' ? 'Failed' : output }
          : { type: 'tool-end', id, output },
      )
    }
    return events
  }

  return (line) => {
    const event = parseJsonLine(line)
    if (event === undefined) return []
    // A sub-agent's own messages carry the id of the tool call that spawned it.
    // They are its work, not the conversation, but it may start others.
    const parentId = asString(event.parent_tool_use_id)
    if (parentId !== undefined) return event.type === 'assistant' ? startedSubagents(asObject(event.message), parentId) : []
    switch (event.type) {
      case 'system': {
        // A background sub-agent's tool result only says it was launched; this says it ended.
        const taskOf = asString(event.tool_use_id)
        if (event.subtype === 'task_notification' && taskOf !== undefined && FINISHED.includes(String(event.status))) {
          return [{ type: 'subagent-end', id: taskOf }]
        }
        const resumeId = asString(event.session_id)
        if (event.subtype !== 'init' || resumeId === undefined) return []
        const model = asString(event.model)
        return [{ type: 'session', resumeId }, ...(model === undefined ? [] : [{ type: 'using-model' as const, model }])]
      }
      case 'stream_event':
        return streamEvent(asObject(event.event))
      case 'assistant':
        return [...assistant(asObject(event.message)), ...startedSubagents(asObject(event.message), undefined)]
      case 'user':
        return toolResults(asObject(event.message))
      case 'result': {
        if (event.is_error !== true) return []
        const listed = Array.isArray(event.errors) ? event.errors.filter((e) => typeof e === 'string').join('\n') : ''
        const message = asString(event.result) || listed || asString(event.subtype) || 'Claude reported an error'
        return [{ type: 'failure', message }]
      }
      default:
        return []
    }
  }
}

export const claudeDriver: ChatDriver = { createParser, staleResume: /No conversation found/i }
