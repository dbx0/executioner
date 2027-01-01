import { describe, expect, it } from 'vitest'
import { agentAdapters } from '../agents.js'
import { chatDriverFor } from './index.js'
import type { ChatAgentEvent } from './types.js'

const read = (agent: string, turnId: string, lines: unknown[]): ChatAgentEvent[] => {
  const parse = chatDriverFor(agent)!.createParser(turnId)
  return lines.flatMap((l) => parse(JSON.stringify(l)))
}

it('offers chat for the agents with structured output only', () => {
  expect(Object.keys(agentAdapters).filter((a) => chatDriverFor(a) !== undefined)).toEqual(['claude', 'codex', 'opencode', 'gemini', 'antigravity', 'dsh'])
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

describe('dsh chat parser', () => {
  // Captured from `dsh --profile headless --json`, trimmed.
  const run = [
    { type: 'session', sessionId: 'session-0a77', cwd: 'C:\\work' },
    { type: 'status', phase: 'turn_start', turn: 1 },
    { type: 'status', phase: 'step_start', turn: 1, step: 1 },
    { type: 'thinking', text: '' },
    { type: 'tool_call', callId: 'call_00_a', tool: 'glob', input: { pattern: '*' } },
    { type: 'tool_result', callId: 'call_00_a', status: 'completed', result: 'alpha.txt\nbeta.txt' },
    { type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 6339, outputTokens: 37 } },
    { type: 'status', phase: 'step_start', turn: 1, step: 2 },
    { type: 'thinking', text: 'The current directory contains alpha.txt and beta.txt.' },
    { type: 'text', text: 'The files are: alpha.txt, beta.txt' },
    { type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } },
    { type: 'final', sessionId: 'session-0a77', reason: { kind: 'completed' }, text: 'The files are: alpha.txt, beta.txt' },
  ]

  it('maps steps to messages, tools and the session, without repeating the final answer', () => {
    expect(read('dsh', 't', run)).toEqual([
      { type: 'session', resumeId: 'session-0a77' },
      { type: 'tool-start', id: 't-call_00_a', messageId: 't-1-1', tool: 'glob', input: '{"pattern":"*"}' },
      { type: 'tool-end', id: 't-call_00_a', output: 'alpha.txt\nbeta.txt' },
      { type: 'thinking-delta', id: 't-1-2', text: 'The current directory contains alpha.txt and beta.txt.' },
      { type: 'message-delta', id: 't-1-2', text: 'The files are: alpha.txt, beta.txt' },
    ])
  })

  it('names MCP tools after their server, reports failed calls by their reason, and adds what a cut text block lost', () => {
    expect(
      read('dsh', 't', [
        { type: 'status', phase: 'step_start', turn: 1, step: 1 },
        { type: 'tool_call', callId: 'c1', tool: 'mcp__project__run_command', input: '{"command":"id"}' },
        { type: 'tool_result', callId: 'c1', status: 'error', result: 'Error: Operator denied the command', error: { name: 'McpError', code: 'DENIED' } },
        { type: 'tool_call', callId: 'c2', tool: 'write', input: { file_path: 'x' } },
        { type: 'tool_result', callId: 'c2', status: 'error', result: 'Error: [sandbox: file access denied under read-only mode]\n[escalation available]', error: { name: 'FsError', code: 'FS_SANDBOX_DENIED' } },
        { type: 'text', text: 'No, both were refused. See' },
        { type: 'final', sessionId: 's', reason: { kind: 'completed' }, text: 'No, both were refused. See the two errors above.' },
      ]),
    ).toEqual([
      { type: 'tool-start', id: 't-c1', messageId: 't-1-1', tool: 'project.run_command', input: '{"command":"id"}' },
      { type: 'tool-end', id: 't-c1', output: '', error: 'Operator denied the command' },
      { type: 'tool-start', id: 't-c2', messageId: 't-1-1', tool: 'write', input: '{"file_path":"x"}' },
      { type: 'tool-end', id: 't-c2', output: '[escalation available]', error: '[sandbox: file access denied under read-only mode]' },
      { type: 'message-delta', id: 't-1-1', text: 'No, both were refused. See' },
      { type: 'message-delta', id: 't-1-1', text: ' the two errors above.' },
    ])
  })

  it('reports a turn that did not complete, once, and the errors dsh prints as events', () => {
    const over = { type: 'final', sessionId: 's', reason: { kind: 'error', error: { message: 'no quota' } }, text: '' }
    expect(read('dsh', 't', [{ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'error', error: { message: 'no quota' } } }, over])).toEqual([
      { type: 'failure', message: 'dsh ended the turn: error: no quota' },
    ])
    expect(read('dsh', 't', [over])).toEqual([{ type: 'failure', message: 'dsh ended the turn: error: no quota' }])
    expect(read('dsh', 't', [{ type: 'error', message: 'session "s" does not exist' }])).toEqual([{ type: 'failure', message: 'session "s" does not exist' }])
  })
})
