import { describe, expect, it } from 'vitest'
import { agentAdapters } from '../agents.js'
import { chatDriverFor } from './index.js'
import type { ChatAgentEvent } from './types.js'

const read = (agent: string, turnId: string, lines: unknown[]): ChatAgentEvent[] => {
  const parse = chatDriverFor(agent)!.createParser(turnId)
  return lines.flatMap((l) => parse(JSON.stringify(l)))
}

it('offers chat for the agents with structured output only', () => {
  expect(Object.keys(agentAdapters).filter((a) => chatDriverFor(a) !== undefined)).toEqual(['claude', 'codex', 'opencode', 'gemini', 'antigravity', 'notholy'])
  expect(chatDriverFor('constructor')).toBeUndefined()
})

describe('codex chat parser', () => {
  // Captured from `codex exec --json`.
  const turn = [
    { type: 'thread.started', thread_id: 'th' },
    { type: 'turn.started' },
    { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'Reading.', phase: 'commentary' } },
    { type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: 'cat missing', aggregated_output: '', exit_code: null, status: 'in_progress' } },
    { type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: 'cat missing', aggregated_output: 'No such file\n', exit_code: 1, status: 'failed' } },
    { type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: 'plum', phase: 'final_answer' } },
    { type: 'turn.completed', usage: {} },
  ]

  it('maps a turn with a failed command', () => {
    expect(read('codex', 't1', turn)).toEqual([
      { type: 'session', resumeId: 'th' },
      { type: 'message-delta', id: 't1-item_0', text: 'Reading.' },
      { type: 'tool-start', id: 't1-item_1', messageId: 't1-item_0', tool: 'shell', input: '{"command":"cat missing"}' },
      { type: 'tool-end', id: 't1-item_1', output: 'No such file\n', error: 'Exit code 1' },
      { type: 'message-delta', id: 't1-item_2', text: 'plum' },
    ])
  })

  it('reads notholy, which prints the same events', () => {
    expect(read('notholy', 't1', turn)).toEqual(read('codex', 't1', turn))
  })

  it('keeps ids apart between turns, which codex restarts at item_0', () => {
    const ids = (t: string) => read('codex', t, turn).flatMap((e) => ('id' in e ? [e.id] : []))
    expect(ids('t1').some((id) => ids('t2').includes(id))).toBe(false)
  })

  it('maps MCP calls, calls that only complete, and failures', () => {
    expect(
      read('codex', 't', [
        { type: 'item.started', item: { id: 'a', type: 'mcp_tool_call', server: 'project', tool: 'list_targets', arguments: {}, status: 'in_progress' } },
        { type: 'item.completed', item: { id: 'a', type: 'mcp_tool_call', server: 'project', tool: 'list_targets', result: { content: [{ type: 'text', text: '[]' }] }, status: 'completed' } },
        { type: 'item.completed', item: { id: 'b', type: 'web_search', query: 'q' } },
        { type: 'turn.failed', error: { message: 'no quota' } },
      ]),
    ).toEqual([
      { type: 'tool-start', id: 't-a', messageId: 't-start', tool: 'project.list_targets', input: '{}' },
      { type: 'tool-end', id: 't-a', output: '[]' },
      { type: 'tool-start', id: 't-b', messageId: 't-start', tool: 'web_search', input: '{"query":"q"}' },
      { type: 'tool-end', id: 't-b', output: '' },
      { type: 'failure', message: 'no quota' },
    ])
  })
})

describe('opencode chat parser', () => {
  it('maps text, finished tools and errors', () => {
    // Captured from `opencode run --format json`, trimmed.
    const sessionID = 'ses'
    expect(
      read('opencode', 't', [
        { type: 'step_start', sessionID, part: { id: 'p0', messageID: 'm1', type: 'step-start' } },
        { type: 'reasoning', sessionID, part: { id: 'r', messageID: 'm1', type: 'reasoning', text: 'hmm' } },
        { type: 'text', sessionID, part: { id: 'p1', messageID: 'm1', type: 'text', text: 'Reading.' } },
        { type: 'tool_use', sessionID, part: { messageID: 'm1', type: 'tool', id: 'c1', tool: 'read', state: { status: 'error', input: { path: 'x' }, error: 'File not found: x' } } },
        { type: 'tool_use', sessionID, part: { messageID: 'm1', type: 'tool', id: 'c2', tool: 'read', state: { status: 'completed', input: { path: 'y' }, output: 'plum' } } },
        { type: 'text', sessionID, part: { id: 'p2', messageID: 'm1', type: 'text', text: 'Done.' } },
        { type: 'retry', sessionID, messageID: 'm1', error: { message: 'again' } },
        { type: 'error', sessionID, error: { type: 'provider.transport', message: 'Unable to connect' } },
      ]),
    ).toEqual([
      { type: 'session', resumeId: 'ses' },
      { type: 'thinking-delta', id: 'm1', text: 'hmm\n\n' },
      { type: 'message-delta', id: 'm1', text: 'Reading.' },
      { type: 'tool-start', id: 'c1', messageId: 'm1', tool: 'read', input: '{"path":"x"}' },
      { type: 'tool-end', id: 'c1', output: '', error: 'File not found: x' },
      { type: 'tool-start', id: 'c2', messageId: 'm1', tool: 'read', input: '{"path":"y"}' },
      { type: 'tool-end', id: 'c2', output: 'plum' },
      { type: 'message-delta', id: 'm1', text: '\n\nDone.' },
      { type: 'failure', message: 'Unable to connect' },
    ])
  })
})

describe('gemini chat parser', () => {
  it('joins deltas and starts a new message after tools', () => {
    expect(
      read('gemini', 't', [
        { type: 'init', session_id: 'g', model: 'x' },
        { type: 'message', role: 'user', content: 'hi' },
        { type: 'message', role: 'assistant', content: 'Rea', delta: true },
        { type: 'message', role: 'assistant', content: 'ding', delta: true },
        { type: 'tool_use', tool_name: 'read_file', tool_id: 'r', parameters: { path: 'x' } },
        { type: 'tool_result', tool_id: 'r', status: 'error', error: { type: 'X', message: 'missing' } },
        { type: 'message', role: 'assistant', content: 'Done', delta: true },
        { type: 'error', severity: 'warning', message: 'slow' },
        { type: 'result', status: 'success' },
      ]),
    ).toEqual([
      { type: 'session', resumeId: 'g' },
      { type: 'message-delta', id: 't-0', text: 'Rea' },
      { type: 'message-delta', id: 't-0', text: 'ding' },
      { type: 'tool-start', id: 't-r', messageId: 't-0', tool: 'read_file', input: '{"path":"x"}' },
      { type: 'tool-end', id: 't-r', output: '', error: 'missing' },
      { type: 'message-delta', id: 't-1', text: 'Done' },
    ])
  })
})

describe('antigravity chat parser', () => {
  const step = (step_index: number, rest: object) => ({ event: 'step_update', step_update: { conversation_id: 'c', step_index, ...rest } })

  it('maps streamed text, tools with and without an ACTIVE step, and failures', () => {
    // Captured from `agy -p --output-format stream-json`, trimmed.
    expect(
      read('antigravity', 't', [
        { event: 'init', conversation_id: 'c', init: { tools: [] } },
        step(0, { state: 'DONE', step_type: 'user_input' }),
        step(1, { state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Rea' }),
        step(1, { state: 'DONE', step_type: 'agent_response', text_delta: 'ding' }),
        step(2, { state: 'ACTIVE', step_type: 'tool', tool_name: 'view_file', tool_info: { name: 'view_file', parameters: { path: 'x' } } }),
        step(2, { state: 'DONE', step_type: 'tool', tool_name: 'view_file', tool_info: { name: 'view_file', parameters: { path: 'x' }, output: 'plum' } }),
        step(3, { state: 'ERROR', step_type: 'tool', tool_name: 'call_mcp_tool', tool_info: { parameters: { Arguments: { command: 'id' }, ServerName: 'project', ToolName: 'run_command' }, error: { type: 'TOOL_ERROR', message: 'denied' } } }),
        step(4, { state: 'DONE', step_type: 'agent_response', text_delta: 'Done' }),
        step(5, { state: 'DONE', step_type: 'checkpoint' }),
        { event: 'result', result: { status: 'ERROR', error: 'no quota' } },
      ]),
    ).toEqual([
      { type: 'session', resumeId: 'c' },
      { type: 'message-delta', id: 't-1', text: 'Rea' },
      { type: 'message-delta', id: 't-1', text: 'ding' },
      { type: 'tool-start', id: 't-2', messageId: 't-1', tool: 'view_file', input: '{"path":"x"}' },
      { type: 'tool-end', id: 't-2', output: 'plum' },
      { type: 'tool-start', id: 't-3', messageId: 't-1', tool: 'project.run_command', input: '{"command":"id"}' },
      { type: 'tool-end', id: 't-3', output: '', error: 'denied' },
      { type: 'message-delta', id: 't-4', text: 'Done' },
      { type: 'failure', message: 'no quota' },
    ])
    expect(read('antigravity', 't', [{ event: 'result', result: { status: 'SUCCESS', response: 'ok' } }])).toEqual([])
  })
})
