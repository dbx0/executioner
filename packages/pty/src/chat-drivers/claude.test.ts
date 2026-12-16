import { describe, expect, it } from 'vitest'
import { claudeDriver } from './claude.js'
import type { ChatAgentEvent } from './types.js'

const read = (...events: unknown[]): ChatAgentEvent[] => {
  const parse = claudeDriver.createParser('t')
  return events.flatMap((e) => parse(typeof e === 'string' ? e : JSON.stringify(e)))
}
const stream = (event: unknown) => ({ type: 'stream_event', event, parent_tool_use_id: null })
const block = (id: string, content: unknown) => ({ type: 'assistant', message: { id, content: [content] }, parent_tool_use_id: null })
const textDelta = (text: string) => stream({ type: 'content_block_delta', delta: { type: 'text_delta', text } })

describe('claude chat parser', () => {
  it('streams text once, though the finished block repeats it', () => {
    expect(
      read(
        stream({ type: 'message_start', message: { id: 'm1' } }),
        stream({ type: 'content_block_start', content_block: { type: 'text', text: '' } }),
        textDelta('The magic word'),
        textDelta(' is plum'),
        block('m1', { type: 'text', text: 'The magic word is plum' }),
      ),
    ).toEqual([
      { type: 'message-delta', id: 'm1', text: 'The magic word' },
      { type: 'message-delta', id: 'm1', text: ' is plum' },
    ])
  })

  it('keeps every block of a message whose blocks arrive as separate events', () => {
    const events = read(
      block('m1', { type: 'thinking', thinking: '' }),
      block('m1', { type: 'text', text: 'one' }),
      block('m1', { type: 'tool_use', id: 'tu', name: 'Read', input: { file_path: 'a' } }),
      block('m1', { type: 'text', text: 'two' }),
    )
    expect(events).toEqual([
      { type: 'message-delta', id: 'm1', text: 'one' },
      { type: 'tool-start', id: 'tu', messageId: 'm1', tool: 'Read', input: '{"file_path":"a"}' },
      { type: 'message-delta', id: 'm1', text: '\n\ntwo' },
    ])
  })

  it('streams the summary of its thinking, or takes it from the finished block', () => {
    const thinking = (text: string) => stream({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: text } })
    const start = stream({ type: 'content_block_start', content_block: { type: 'thinking' } })
    expect(
      read(stream({ type: 'message_start', message: { id: 'm1' } }), start, thinking(''), thinking('one'), block('m1', { type: 'thinking', thinking: 'one' }), start, thinking('two'), block('m2', { type: 'thinking', thinking: 'whole' })),
    ).toEqual([
      { type: 'thinking-delta', id: 'm1', text: 'one' },
      { type: 'thinking-delta', id: 'm1', text: '\n\n' },
      { type: 'thinking-delta', id: 'm1', text: 'two' },
      { type: 'thinking-delta', id: 'm2', text: 'whole' },
    ])
  })

  it('ends tools from the tool_result inside a user event', () => {
    const result = (content: unknown, is_error = false) => ({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu', content, is_error }] },
      parent_tool_use_id: null,
    })
    expect(read(result('ok'), result([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), result('Exit code 1', true))).toEqual([
      { type: 'tool-end', id: 'tu', output: 'ok' },
      { type: 'tool-end', id: 'tu', output: 'a\nb' },
      { type: 'tool-end', id: 'tu', output: '', error: 'Exit code 1' },
    ])
  })

  it('leaves out what a sub-agent says', () => {
    expect(read({ ...block('sub', { type: 'text', text: 'inner' }), parent_tool_use_id: 'tu' })).toEqual([])
  })

  it('follows sub-agents from start to finish, nested ones included', () => {
    const delegate = (id: string, subagent_type: string) => block('m', { type: 'tool_use', id, name: 'Agent', input: { subagent_type, description: 'look' } })
    const ended = (tool_use_id: string, status: string) => ({ type: 'system', subtype: 'task_notification', tool_use_id, status })
    const events = read(delegate('a', 'recon'), { ...delegate('b', 'web'), parent_tool_use_id: 'a' }, ended('a', 'running'), ended('b', 'failed'), ended('a', 'completed'))
    expect(events.filter((e) => e.type.startsWith('subagent'))).toEqual([
      { type: 'subagent-start', id: 'a', description: 'recon: look' },
      { type: 'subagent-start', id: 'b', description: 'web: look', parentId: 'a' },
      { type: 'subagent-end', id: 'b' },
      { type: 'subagent-end', id: 'a' },
    ])
    // Only the lead's own call is part of the conversation.
    expect(events.filter((e) => e.type === 'tool-start')).toHaveLength(1)
  })

  it('reports the session id and a failed result once', () => {
    expect(
      read(
        { type: 'system', subtype: 'hook_started', session_id: 's' },
        { type: 'system', subtype: 'init', session_id: 's', model: 'claude-x' },
        { type: 'assistant', message: { id: 'x', model: '<synthetic>', content: [{ type: 'text', text: 'API Error' }] } },
        { type: 'result', is_error: true, result: 'API Error', session_id: 's' },
        { type: 'result', is_error: false, result: 'fine', session_id: 's' },
      ),
    ).toEqual([
      { type: 'session', resumeId: 's' },
      { type: 'using-model', model: 'claude-x' },
      { type: 'failure', message: 'API Error' },
    ])
  })

  it('ignores lines that are not JSON objects', () => {
    expect(read('', 'not json', '[]', 'null')).toEqual([])
  })
})
