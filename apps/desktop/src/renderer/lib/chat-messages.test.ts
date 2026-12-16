import { describe, expect, it } from 'vitest'
import type { ChatEvent, ChatMessage } from '@exe/pty'
import { applyChatEvent, prettyInput, toolSummary } from './chat-messages.js'

const fold = (...events: ChatEvent[]): ChatMessage[] => events.reduce(applyChatEvent, [])

describe('applyChatEvent', () => {
  it('builds each message once, however many events name it', () => {
    const messages = fold(
      { type: 'user-message', id: 'u', text: 'go' },
      { type: 'message-delta', id: 'm', text: 'one' },
      { type: 'tool-start', id: 't', messageId: 'm', tool: 'Bash', input: '{}' },
      { type: 'message-delta', id: 'm', text: ' two' },
      { type: 'tool-end', id: 't', output: 'ok' },
    )
    expect(messages.map((m) => [m.role, m.text])).toEqual([['user', 'go'], ['assistant', 'one two']])
    expect(messages[1]?.tools).toEqual([{ id: 't', tool: 'Bash', input: '{}', output: 'ok', status: 'done' }])
  })

  it('keeps a tool with its message when a follow-up was queued in between', () => {
    const messages = fold(
      { type: 'message-delta', id: 'm', text: 'x' },
      { type: 'user-message', id: 'u', text: 'also' },
      { type: 'tool-start', id: 't', messageId: 'm', tool: 'Bash', input: '{}' },
      { type: 'tool-end', id: 't', output: '', error: 'no' },
    )
    expect(messages[0]?.tools[0]).toMatchObject({ status: 'error', error: 'no' })
    expect(messages[1]?.tools).toEqual([])
  })

  it('shows a tool call that comes before any text, and errors in place', () => {
    const messages = fold(
      { type: 'tool-start', id: 't', messageId: 'm', tool: 'Bash', input: '{}' },
      { type: 'error', id: 'e', message: 'boom' },
    )
    expect(messages.map((m) => [m.id, m.role])).toEqual([['m', 'assistant'], ['e', 'system']])
  })
})

it('summarises tool input by what it acts on', () => {
  expect(toolSummary('{"description":"List","command":"ls -la"}')).toBe('ls -la')
  expect(toolSummary('{"limit":3}')).toBe('{"limit":3}')
  expect(toolSummary('{}')).toBe('')
  expect(toolSummary('raw')).toBe('raw')
  expect(prettyInput('{"a":1}')).toBe('{\n  "a": 1\n}')
})
