import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import WebSocket from 'ws'
import { ChatRepository, openDatabase, type ProjectDatabase } from '@exe/db'
import type { ChatEvent, ChatSession } from '@exe/pty'
import { attachChatSocket, persistChatEvents, publishChatStatus } from './chat-ws.js'
import { EventBus } from './events.js'

class FakeSession {
  listeners: Array<(e: ChatEvent) => void> = []
  sent: string[] = []
  interrupted = 0
  onEvent(l: (e: ChatEvent) => void) {
    this.listeners.push(l)
    return { dispose: () => (this.listeners = this.listeners.filter((x) => x !== l)) }
  }
  sendMessage(t: string) {
    this.sent.push(t)
  }
  interrupt() {
    this.interrupted++
  }
  state = 'working'
  resumeId: string | undefined = 'r1'
  model = { selected: 'm1', effort: null, using: null }
  picked: unknown[] = []
  selectModel(...pick: unknown[]) {
    this.picked.push(pick)
  }
  onClose() {}
  pendingApprovals = () => [{ id: 'a1', tool: 'run_command', input: '{}' }]
  answers: unknown[] = []
  answerApproval(...answer: unknown[]) {
    this.answers.push(answer)
  }
  emit(e: ChatEvent) {
    for (const l of [...this.listeners]) l(e)
  }
}

const token = 'test-token'

describe('attachChatSocket', () => {
  let http: Server
  let port: number
  let db: ProjectDatabase
  let store: ChatRepository
  let sessions: Map<string, ChatSession>

  beforeEach(async () => {
    http = createServer()
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
    port = (http.address() as AddressInfo).port
    db = openDatabase(':memory:')
    store = new ChatRepository(db)
    sessions = new Map()
    attachChatSocket(http, sessions, store, token, '/nowhere')
  })
  afterEach(() => {
    http.closeAllConnections()
    http.close()
    db.close()
  })

  const closeCode = (ws: WebSocket) => new Promise<number>((r) => ws.on('close', r))

  it('rejects a wrong token', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/chat/fake?token=wrong`)
    expect(await closeCode(ws)).toBe(4401)
  })

  it('rejects an unknown session', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/chat/unknown?token=${token}`)
    expect(await closeCode(ws)).toBe(4404)
  })

  /** Collects frames from the moment the socket exists, so none is missed. */
  const open = (id: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/chat/${id}?token=${token}`)
    const frames: ChatEvent[] = []
    ws.on('message', (d) => frames.push(JSON.parse(String(d)) as ChatEvent))
    return { ws, frames }
  }

  it('opens with the history so far, the conversation id and the state', async () => {
    const fake = new FakeSession()
    sessions.set('s1', fake as unknown as ChatSession)
    persistChatEvents('s1', 'claude', fake as unknown as ChatSession, store)
    fake.emit({ type: 'message-delta', id: 'm1', text: 'par' })
    fake.emit({ type: 'message-delta', id: 'm1', text: 'tial' })
    const { frames } = open('s1')
    await vi.waitFor(() => expect(frames).toHaveLength(5))
    expect(frames).toMatchObject([
      { type: 'history', messages: [{ id: 'm1', role: 'assistant', text: 'partial' }] },
      { type: 'session', resumeId: 'r1' },
      { type: 'model', selected: 'm1', effort: null, using: null },
      { type: 'state', state: 'working' },
      { type: 'approval-request', approval: { id: 'a1' } },
    ])
  })

  it('forwards events and routes input to the session', async () => {
    const fake = new FakeSession()
    sessions.set('s2', fake as unknown as ChatSession)
    const { ws, frames } = open('s2')
    await vi.waitFor(() => expect(frames).toHaveLength(5))
    fake.emit({ type: 'state', state: 'idle' })
    await vi.waitFor(() => expect(frames.at(-1)).toEqual({ type: 'state', state: 'idle' }))
    ws.send(JSON.stringify({ type: 'message', text: 'hi' }))
    ws.send('garbage')
    ws.send(JSON.stringify({ type: 'message', text: ' ' }))
    for (const model of ['a/b:c', '--flag', null]) ws.send(JSON.stringify({ type: 'model', model, effort: 'high' }))
    ws.send(JSON.stringify({ type: 'model', model: 'a', effort: '"x' }))
    ws.send(JSON.stringify({ type: 'approval', id: 'a1', decision: 'yes' }))
    ws.send(JSON.stringify({ type: 'approval', id: 'a1', decision: 'allow' }))
    ws.send(JSON.stringify({ type: 'interrupt' }))
    await vi.waitFor(() => expect(fake.interrupted).toBe(1))
    expect(fake.sent).toEqual(['hi'])
    expect(fake.picked).toEqual([['a/b:c', 'high'], [null, 'high']])
    expect(fake.answers).toEqual([['a1', 'allow']])
  })

  it('keeps the session when its socket goes, so a later one picks it up', async () => {
    const fake = new FakeSession()
    sessions.set('s3', fake as unknown as ChatSession)
    const first = open('s3')
    await vi.waitFor(() => expect(first.frames).toHaveLength(5))
    first.ws.close()
    await vi.waitFor(() => expect(fake.listeners).toHaveLength(0))
    const second = open('s3')
    await vi.waitFor(() => expect(second.frames).toHaveLength(5))
  })
})

describe('publishChatStatus', () => {
  it('reports prompts and state under the hook event names', () => {
    const bus = new EventBus()
    const publish = vi.spyOn(bus, 'publish')
    const fake = new FakeSession()
    publishChatStatus('s', fake as unknown as ChatSession, bus)
    fake.emit({ type: 'user-message', id: 'u', text: 'scan it' })
    fake.emit({ type: 'state', state: 'working' })
    fake.emit({ type: 'state', state: 'idle' })
    expect(publish.mock.calls.map(([e]) => [e.executionId, e.nodeId, e.data])).toEqual([
      ['s', 'UserPromptSubmit', '{"prompt":"scan it"}'],
      ['s', 'PreToolUse', '{}'],
      ['s', 'Stop', '{}'],
    ])
  })
})

describe('persistChatEvents', () => {
  it('stores the whole conversation, each tool under its own message', () => {
    const db = openDatabase(':memory:')
    const store = new ChatRepository(db)
    const fake = new FakeSession()
    persistChatEvents('s', 'claude', fake as unknown as ChatSession, store)
    fake.emit({ type: 'user-message', id: 'u1', text: 'go' })
    fake.emit({ type: 'message-delta', id: 'm', text: 'x' })
    // A follow-up queued mid-turn must not take over the running turn's tools.
    fake.emit({ type: 'user-message', id: 'u2', text: 'also' })
    fake.emit({ type: 'tool-start', id: 't1', messageId: 'm', tool: 'Bash', input: '{}' })
    fake.emit({ type: 'tool-start', id: 't2', messageId: 'm', tool: 'Bash', input: '{}' })
    fake.emit({ type: 'tool-end', id: 't1', output: 'ok' })
    fake.emit({ type: 'tool-end', id: 't2', output: '', error: 'no' })
    fake.emit({ type: 'error', id: 'e1', message: 'boom' })
    const history = store.history('s')
    expect(history.map((m) => [m.role, m.text])).toEqual([['user', 'go'], ['assistant', 'x'], ['user', 'also'], ['system', 'boom']])
    expect(history[1]?.tools).toEqual([
      { id: 't1', tool: 'Bash', input: '{}', output: 'ok', status: 'done' },
      { id: 't2', tool: 'Bash', input: '{}', output: '', status: 'error', error: 'no' },
    ])
    db.close()
  })
})
