import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatSession, type ChatSessionOptions } from './chat-session.js'
import type { ChatDriver, ChatEvent } from './chat-drivers/types.js'

class MockProc extends EventEmitter {
  stdout = new PassThrough()
  stderr = new PassThrough()
  kill = vi.fn((_sig?: string) => true)
}

const procs: MockProc[] = []
const spawnMock = vi.fn((..._args: unknown[]) => {
  const p = new MockProc()
  procs.push(p)
  return p
})
vi.mock('node:child_process', () => ({ spawn: (...a: unknown[]) => spawnMock(...a) }))
// The session resolves what it spawns the way a terminal does (see resolveLaunch); a test can answer otherwise.
const resolveMock = vi.fn((command: string, args: string[], _env: Record<string, string | undefined>) => ({ command, args }))
vi.mock('./windows-launch.js', () => ({
  resolveLaunch: (command: string, args: string[], env: Record<string, string | undefined>) => resolveMock(command, args, env),
}))

const driver: ChatDriver = {
  createParser: () => (line) => {
    const [kind, value = ''] = line.split(':')
    if (kind === 'init') return [{ type: 'session', resumeId: value }]
    if (kind === 'text') return [{ type: 'message-delta', id: 'm', text: value }]
    if (kind === 'tool') return [{ type: 'tool-start', id: value, messageId: 'm', tool: 'x', input: '{}' }]
    if (kind === 'using') return [{ type: 'using-model', model: value }]
    if (kind === 'fail') return [{ type: 'failure', message: value }]
    return []
  },
  staleResume: /gone/,
}

const tick = () => new Promise((r) => setImmediate(r))
const cleanup = vi.fn()

function make(options: Partial<ChatSessionOptions> = {}) {
  const session = new ChatSession({
    driver,
    cwd: '/tmp',
    launch: ({ text, model, effort }, resume) => ({
      argv: ['agent', text, ...(model === undefined ? [] : ['--model', model]), ...(effort === undefined ? [] : ['--effort', effort]), ...(resume === undefined ? [] : ['--resume', resume])],
      env: { OWN: '1' }, cleanup }),
    ...options,
  })
  const events: ChatEvent[] = []
  session.onEvent((e) => events.push(e))
  return { session, events, errors: () => events.flatMap((e) => (e.type === 'error' ? [e.message] : [])) }
}

async function finish(proc: MockProc, code: number | null, stdout = '', stderr = ''): Promise<void> {
  proc.stdout.write(stdout)
  proc.stderr.write(stderr)
  await tick()
  proc.stdout.end()
  await tick()
  proc.emit('close', code)
}
const argsOf = (call: number) => spawnMock.mock.calls[call]![1]

beforeEach(() => {
  procs.length = 0
  spawnMock.mockClear()
  resolveMock.mockClear()
  resolveMock.mockImplementation((command, args) => ({ command, args }))
  cleanup.mockClear()
})
afterEach(() => void vi.unstubAllEnvs())

describe('ChatSession', () => {
  it('runs a turn: the message, the work, the reply, then idle', async () => {
    const { session, events } = make()
    session.sendMessage('hi')
    expect(session.state).toBe('working')
    await finish(procs[0]!, 0, 'init:abc\ntext:hello\nnoise\n')
    expect(events).toEqual([
      { type: 'user-message', id: expect.any(String), text: 'hi' },
      { type: 'state', state: 'working' },
      { type: 'session', resumeId: 'abc' },
      { type: 'message-delta', id: 'm', text: 'hello' },
      { type: 'state', state: 'idle' },
    ])
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  it('resumes the conversation on the next turn, and one from an earlier run on the first', async () => {
    const { session } = make({ resumeId: 'old' })
    session.sendMessage('one')
    expect(argsOf(0)).toEqual(['one', '--resume', 'old'])
    await finish(procs[0]!, 0, 'init:new\ntext:x\n')
    session.sendMessage('two')
    expect(argsOf(1)).toEqual(['two', '--resume', 'new'])
  })

  it('shows a queued message at once and runs it after the current turn', async () => {
    const { session, events } = make()
    session.sendMessage('one')
    session.sendMessage('two')
    expect(events.filter((e) => e.type === 'user-message')).toHaveLength(2)
    expect(spawnMock).toHaveBeenCalledTimes(1)
    await finish(procs[0]!, 0, 'text:x\n')
    expect(argsOf(1)).toEqual(['two'])
    expect(session.state).toBe('working')
  })

  it('reports why a turn failed, preferring the agent’s own message', async () => {
    const { session, errors } = make()
    session.sendMessage('a')
    await finish(procs[0]!, 1, 'fail:no quota\n', 'noise')
    session.sendMessage('b')
    await finish(procs[1]!, 1, '', 'boom')
    session.sendMessage('c')
    await finish(procs[2]!, 0)
    expect(errors()).toEqual(['no quota', 'boom', 'The agent finished without a reply'])
    expect(session.state).toBe('idle')
  })

  it('ignores a passing error in a turn that ends well', async () => {
    const { session, errors } = make()
    session.sendMessage('a')
    await finish(procs[0]!, 0, 'fail:reconnecting\ntext:ok\n')
    expect(errors()).toEqual([])
  })

  it('starts over when the conversation to resume is gone', async () => {
    const { session, errors } = make({ resumeId: 'old' })
    session.sendMessage('hi')
    await finish(procs[0]!, 1, '', 'conversation gone')
    expect(argsOf(1)).toEqual(['hi'])
    await finish(procs[1]!, 0, 'init:new\ntext:x\n')
    expect(errors()).toEqual([])
    expect(session.resumeId).toBe('new')
  })

  it('interrupts the turn without an error, ending its running tools', async () => {
    const { session, events, errors } = make()
    session.sendMessage('hi')
    procs[0]!.stdout.write('tool:t1\n')
    await tick()
    session.interrupt()
    expect(procs[0]!.kill).toHaveBeenCalledWith('SIGINT')
    await finish(procs[0]!, 130)
    expect(events).toContainEqual({ type: 'tool-end', id: 't1', output: '', error: 'Stopped' })
    expect(errors()).toEqual([])
    expect(events.at(-1)).toEqual({ type: 'state', state: 'idle' })
  })

  it('reports an agent that cannot be launched and stays usable', async () => {
    const { session, errors } = make({
      launch: () => {
        throw new Error('no config')
      },
    })
    session.sendMessage('hi')
    expect(errors()).toEqual(['Could not start the agent: no config'])
    expect(session.state).toBe('idle')

    const missing = make()
    missing.session.sendMessage('hi')
    procs[0]!.emit('error', new Error('ENOENT'))
    expect(missing.errors()).toEqual(['Could not start the agent: ENOENT'])
    expect(missing.session.state).toBe('idle')
  })

  it('passes the launch environment without the variables it must not see', () => {
    vi.stubEnv('MARKER', 'x')
    make({ unsetEnv: ['MARKER'] }).session.sendMessage('hi')
    const { env } = spawnMock.mock.calls[0]![2] as { env: Record<string, string> }
    expect(env.OWN).toBe('1')
    expect(env).not.toHaveProperty('MARKER')
  })

  it('spawns the command a terminal would, so an npm shim starts on Windows too', async () => {
    // What resolveLaunch makes of a shim: node with the shim's script, then the arguments.
    resolveMock.mockImplementationOnce((command, args) => ({ command: 'node.exe', args: ['cli.js', command, ...args] }))
    const { session } = make()
    session.sendMessage('hi')
    // The bare command, the arguments after it, and the environment it will run with.
    expect(resolveMock).toHaveBeenCalledWith('agent', ['hi'], expect.any(Object))
    expect(spawnMock.mock.calls[0]!.slice(0, 2)).toEqual(['node.exe', ['cli.js', 'agent', 'hi']])
    await finish(procs[0]!, 0, 'text:x\n')
  })

  it('close stops the agent and releases the launch right away', () => {
    const { session } = make()
    const closed = vi.fn()
    session.onClose(closed)
    session.sendMessage('hi')
    session.close()
    expect(procs[0]!.kill).toHaveBeenCalledWith('SIGTERM')
    expect(cleanup).toHaveBeenCalled()
    expect(closed).toHaveBeenCalledTimes(1)
  })

  it('runs a turn on the model picked by the time it starts, and reports the one in use', async () => {
    const { session, events } = make({ model: 'first' })
    session.sendMessage('one')
    session.sendMessage('two')
    session.selectModel('second', 'high')
    // This turn still runs on the model it started with.
    await finish(procs[0]!, 0, 'using:first-1\ntext:x\n')
    expect([argsOf(0), argsOf(1)]).toEqual([['one', '--model', 'first'], ['two', '--model', 'second', '--effort', 'high']])
    await finish(procs[1]!, 0, 'using:second-1\ntext:x\n')
    expect(events.filter((e) => e.type === 'model')).toEqual([
      { type: 'model', selected: 'second', effort: 'high', using: null },
      { type: 'model', selected: 'second', effort: 'high', using: 'second-1' },
    ])
    session.selectModel(null, null)
    session.sendMessage('three')
    expect(argsOf(2)).toEqual(['three'])
  })

  describe('approvals', () => {
    const asked = (events: ChatEvent[]) => events.flatMap((e) => (e.type === 'approval-request' ? [e.approval] : []))
    const start = () => {
      const chat = make()
      chat.session.sendMessage('hi')
      return chat
    }

    it('waits for the operator and passes on the answer', async () => {
      const { session, events } = start()
      const first = session.requestApproval({ tool: 'run_command', input: '{"command":"id"}' })
      const second = session.requestApproval({ tool: 'run_command', input: '{"command":"ls"}' })
      expect(session.pendingApprovals()).toEqual(asked(events))
      session.answerApproval(asked(events)[0]!.id, 'allow')
      session.answerApproval(asked(events)[1]!.id, 'deny')
      expect(await Promise.all([first, second])).toEqual(['allowed', 'denied'])
      // Allowing one call allows that call only.
      void session.requestApproval({ tool: 'run_command', input: '{"command":"id"}' })
      expect(session.pendingApprovals()).toHaveLength(1)
    })

    it('allows the rest of the chat when asked to', async () => {
      const { session, events } = start()
      const waiting = [session.requestApproval({ tool: 'x', input: '1' }), session.requestApproval({ tool: 'x', input: '2' })]
      session.answerApproval(asked(events)[0]!.id, 'always')
      expect(await Promise.all(waiting)).toEqual(['allowed', 'allowed'])
      expect(await session.requestApproval({ tool: 'x', input: '3' })).toBe('allowed')
      expect(session.pendingApprovals()).toEqual([])
    })

    it('keeps the question, and an answer given between calls, for the agent’s next identical call', async () => {
      const { session, events } = start()
      const hangUp = new AbortController()
      const first = session.requestApproval({ tool: 'x', input: '1' }, hangUp.signal)
      hangUp.abort()
      expect(await first).toBe('pending')
      session.answerApproval(asked(events)[0]!.id, 'allow')
      expect(await session.requestApproval({ tool: 'x', input: '1' })).toBe('allowed')
      expect(asked(events)).toHaveLength(1)
    })

    it('denies what is still waiting when the turn stops, and anything asked outside one', async () => {
      const { session, events } = start()
      const waiting = session.requestApproval({ tool: 'x', input: '1' })
      session.interrupt()
      expect(await waiting).toBe('denied')
      expect(events).toContainEqual({ type: 'approval-end', id: asked(events)[0]!.id })
      await finish(procs[0]!, 130)
      expect(await session.requestApproval({ tool: 'x', input: '1' })).toBe('denied')
    })
  })
})
