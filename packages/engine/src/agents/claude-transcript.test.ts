import { expect, it } from 'vitest'
import { transcriptMessages } from './claude-transcript.js'

const at = '2026-12-16T00:00:00.000Z'
const line = (entry: object) => JSON.stringify({ timestamp: at, ...entry })
const said = (id: string, content: object) => line({ type: 'assistant', message: { id, content: [content] } })

it('turns a transcript into the conversation the operator saw', () => {
  const text = [
    line({ type: 'user', uuid: 'u0', isMeta: true, message: { content: 'hook context' } }),
    line({ type: 'user', uuid: 'u1', message: { content: 'scan it' } }),
    line({ type: 'user', uuid: 'u2', message: { content: '<command-name>/model</command-name>' } }),
    said('m1', { type: 'text', text: 'Scanning.' }),
    said('m1', { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'nmap' } }),
    line({ type: 'assistant', isSidechain: true, message: { id: 's', content: [{ type: 'text', text: 'sub-agent' }] } }),
    line({ type: 'user', uuid: 'u3', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: '22 open' }] } }),
    'not json',
    said('m2', { type: 'tool_use', id: 't2', name: 'Bash', input: {} }),
  ].join('\n')
  const createdAt = Date.parse(at)
  expect(transcriptMessages(text)).toEqual([
    { id: 'u1', role: 'user', text: 'scan it', tools: [], createdAt },
    { id: 'm1', role: 'assistant', text: 'Scanning.', tools: [{ id: 't1', tool: 'Bash', input: '{"command":"nmap"}', output: '22 open', status: 'done' }], createdAt },
    { id: 'm2', role: 'assistant', text: '', tools: [{ id: 't2', tool: 'Bash', input: '{}', output: '', status: 'error', error: 'Stopped' }], createdAt },
  ])
})
