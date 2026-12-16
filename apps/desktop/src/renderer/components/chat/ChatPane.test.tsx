import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatEvent } from '@exe/pty'
import { AxiosError, type AxiosInstance, type AxiosResponse } from 'axios'
import { useApp } from '../../store.js'
import { ChatPane } from './ChatPane.js'
import type { EngineConnection } from '../../lib/connection.js'

vi.mock('../../lib/monaco-setup.js', () => ({
  monaco: { editor: { getModel: () => null }, Uri: { parse: (v: string) => v } },
}))

class FakeSocket {
  static OPEN = 1
  static all: FakeSocket[] = []
  readyState = 1
  sent: unknown[] = []
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: ((e: { code: number }) => void) | null = null
  constructor() {
    FakeSocket.all.push(this)
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data))
  }
  close(): void {}
  push(...events: ChatEvent[]): void {
    act(() => events.forEach((e) => this.onmessage?.({ data: JSON.stringify(e) })))
  }
}

const connection = { port: 1, token: 't' } as EngineConnection
const open = (agent = 'claude'): FakeSocket => {
  render(<ChatPane connection={connection} session={{ id: 's', label: agent, agent, mode: 'chat' }} />)
  const socket = FakeSocket.all.at(-1)!
  socket.push({ type: 'history', messages: [] }, { type: 'state', state: 'idle' })
  // After the state event: with no engagement open, the store answers it by clearing the client.
  act(() => useApp.setState({ client: client as unknown as AxiosInstance }))
  return socket
}
const composer = () => screen.getByRole('textbox', { name: 'Message' })
const send = (text: string): void => {
  fireEvent.change(composer(), { target: { value: text } })
  fireEvent.keyDown(composer(), { key: 'Enter' })
}

const client = {
  post: vi.fn(async (_url: string, file: File) => ({ data: { id: `1-${file.name}`, name: file.name, image: true } })),
  get: vi.fn(async (url: string) => ({
    data:
      url === '/agent-models'
        ? {
              agent: 'claude',
              models: [
                { id: 'opus', label: 'Opus 5.5', resolves: 'claude-opus-5-5', efforts: ['low', 'high'] },
                { id: 'old', label: 'Old 1', efforts: ['low'] },
              ],
              defaultEfforts: ['low', 'high'],
              source: 'cli',
            }
        : url === '/chats/skills'
          ? [{ name: 'recon', description: 'Map it' }, { name: 'report', description: 'Write it up' }]
          : new Blob(),
  })),
}

beforeEach(() => {
  // cmdk and jsdom disagree on these.
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  // Chromium answers with a promise, which an effect must not hand back to React.
  Element.prototype.scrollIntoView = (() => Promise.resolve()) as unknown as typeof Element.prototype.scrollIntoView
  URL.createObjectURL = () => 'blob:x'
  URL.revokeObjectURL = () => undefined
  FakeSocket.all = []
  vi.stubGlobal('WebSocket', FakeSocket)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('ChatPane', () => {
  it('shows the work in the conversation and keeps the composer usable', () => {
    const socket = open('codex')
    send('one')
    socket.push({ type: 'user-message', id: 'u1', text: 'one' }, { type: 'state', state: 'working' })
    expect(screen.getAllByText('one')).toHaveLength(1)
    expect(screen.getByRole('status').textContent).toBe('Codex is working')
    send('two')
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(socket.sent).toEqual([{ type: 'message', text: 'one', attachments: [] }, { type: 'message', text: 'two', attachments: [] }, { type: 'interrupt' }])
    socket.push({ type: 'state', state: 'idle' })
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('asks before a command runs, until every request is answered', () => {
    const socket = open()
    const request = (id: string, command: string, where: string): ChatEvent => ({
      type: 'approval-request',
      approval: { id, tool: 'run_command', input: JSON.stringify({ command }), where },
    })
    socket.push({ type: 'state', state: 'working' }, request('a', 'nmap -sV 10.0.0.5', 'Kali'), request('b', 'id', 'this machine'))
    expect(screen.getByRole('status').textContent).toBe('Claude is waiting for your approval')
    expect(screen.getByText('nmap -sV 10.0.0.5')).toBeTruthy()
    expect(screen.getByText('on Kali')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: 'Allow' })[0]!)
    fireEvent.click(screen.getAllByRole('button', { name: 'Deny' })[1]!)
    expect(socket.sent).toEqual([
      { type: 'approval', id: 'a', decision: 'allow' },
      { type: 'approval', id: 'b', decision: 'deny' },
    ])
    socket.push({ type: 'approval-end', id: 'a' })
    expect(screen.getAllByRole('group', { name: 'Approval' })).toHaveLength(1)
    socket.push({ type: 'history', messages: [] })
    expect(screen.queryByRole('group', { name: 'Approval' })).toBeNull()
  })

  it('attaches a pasted image and sends it, even with no text', async () => {
    const socket = open()
    const file = new File(['x'], 'image.png', { type: 'image/png' })
    fireEvent.paste(composer(), { clipboardData: { files: [file] } })
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true)
    expect(await screen.findByRole('img', { name: 'image.png' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(socket.sent).toEqual([{ type: 'message', text: '', attachments: [{ id: '1-image.png', name: 'image.png' }] }])
    expect(screen.queryByRole('button', { name: 'Remove image.png' })).toBeNull()
  })

  it('says why a file could not be attached', async () => {
    open()
    client.post.mockRejectedValueOnce(new AxiosError('x', '404', undefined, undefined, { status: 404 } as AxiosResponse))
    fireEvent.paste(composer(), { clipboardData: { files: [new File(['x'], 'a.png')] } })
    expect((await screen.findByRole('alert')).textContent).toContain('open it again')
    expect(screen.queryByRole('button', { name: 'Remove a.png' })).toBeNull()
  })

  it('completes a skill from a slash, then sends it', async () => {
    const socket = open()
    fireEvent.change(composer(), { target: { value: '/re' } })
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['/reconMap it', '/reportWrite it up'])
    fireEvent.keyDown(composer(), { key: 'ArrowDown' })
    fireEvent.keyDown(composer(), { key: 'Enter' })
    expect((composer() as HTMLTextAreaElement).value).toBe('/report ')
    expect(socket.sent).toEqual([])
    expect(screen.queryByRole('listbox')).toBeNull()
    fireEvent.keyDown(composer(), { key: 'Enter' })
    expect(socket.sent).toEqual([{ type: 'message', text: '/report', attachments: [] }])
  })

  it('completes a skill in the middle of a sentence, leaving the rest of it', async () => {
    const socket = open()
    const box = composer() as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: 'look at it with /rep please', selectionStart: 20, selectionEnd: 20 } })
    box.setSelectionRange(20, 20)
    fireEvent.select(box)
    fireEvent.click(await screen.findByRole('option', { name: /report/ }))
    expect(box.value).toBe('look at it with /report please')
    expect(box.selectionStart).toBe('look at it with /report '.length)
    expect(screen.queryByRole('listbox')).toBeNull()
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(socket.sent).toEqual([{ type: 'message', text: 'look at it with /report please', attachments: [] }])
  })

  describe('model', () => {
    const trigger = () => screen.getByRole('button', { name: 'Model', hidden: true })
    const openPanel = () => fireEvent.keyDown(trigger(), { key: 'Enter' })
    const pickModel = async (name: string): Promise<void> => {
      fireEvent.click(await screen.findByRole('button', { name: /Change model/ }))
      fireEvent.click(await screen.findByText(name))
    }

    it('opens on the model in use and its effort, and comes back there after a pick', async () => {
      const socket = open()
      socket.push({ type: 'model', selected: null, effort: null, using: 'claude-opus-5-5' })
      expect(await screen.findByText('Opus 5.5')).toBeTruthy()
      openPanel()
      expect(screen.queryByPlaceholderText(/Search/)).toBeNull()
      fireEvent.change(await screen.findByRole('slider', { name: 'Effort' }), { target: { value: '1' } })
      expect(trigger().textContent).toBe('Opus 5.5High')

      await pickModel('Old 1')
      // Back on the panel, with the effort gone: this model has no such level.
      expect(screen.getByRole('button', { name: 'Change model, Old 1' })).toBeTruthy()
      expect(screen.getByRole('slider', { name: 'Effort' }).getAttribute('aria-valuetext')).toBe('Default')
      expect(socket.sent).toEqual([
        { type: 'model', model: null, effort: 'high' },
        { type: 'model', model: 'old', effort: null },
      ])
    })

    it('sets the level a click lands on even when the slider does not move, and goes back to the default', async () => {
      const socket = open()
      openPanel()
      fireEvent.click(await screen.findByRole('slider', { name: 'Effort' }))
      fireEvent.click(screen.getByRole('button', { name: 'Use default' }))
      expect(socket.sent).toEqual([
        { type: 'model', model: null, effort: 'low' },
        { type: 'model', model: null, effort: null },
      ])
    })

    it('folds models by provider and maker, and searches through all of them', async () => {
      const model = (id: string, group: string[]) => ({ id, label: id.toUpperCase(), group, efforts: [] })
      client.get.mockResolvedValueOnce({
        data: { agent: 'opencode', models: [model('or/a/x', ['openrouter', 'anthropic']), model('or/o/y', ['openrouter', 'openai']), model('oc/z', ['opencode'])], defaultEfforts: [], source: 'cli' },
      } as never)
      open('opencode')
      openPanel()
      fireEvent.click(await screen.findByRole('button', { name: /Change model/ }))
      fireEvent.click(await screen.findByText('OpenRouter'))
      expect(screen.queryByText('OR/A/X')).toBeNull()
      fireEvent.click(screen.getByText('anthropic'))
      expect(screen.getByText('OR/A/X')).toBeTruthy()
      fireEvent.click(screen.getByText('OpenRouter'))
      expect(screen.queryByText('OR/A/X')).toBeNull()
      fireEvent.change(screen.getByPlaceholderText(/Search/), { target: { value: 'or/o' } })
      expect(screen.getByText('OR/O/Y')).toBeTruthy()
      expect(screen.getByText('OpenRouter / openai')).toBeTruthy()
    })

    it('takes a model id that is not listed', async () => {
      const socket = open()
      openPanel()
      fireEvent.click(await screen.findByRole('button', { name: /Change model/ }))
      fireEvent.change(await screen.findByPlaceholderText(/Search/), { target: { value: 'my-model' } })
      fireEvent.click(screen.getByText('Use “my-model”'))
      expect(socket.sent).toEqual([{ type: 'model', model: 'my-model', effort: null }])
      expect(screen.queryByRole('slider')).toBeNull()
    })
  })

  it('keeps the thinking folded until asked', () => {
    const socket = open()
    socket.push({ type: 'thinking-delta', id: 'm', text: 'First look.\nThen decide.' }, { type: 'message-delta', id: 'm', text: 'Done' })
    expect(screen.queryByText(/Then decide/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Thinking/ }))
    expect(screen.getByText(/Then decide/)).toBeTruthy()
  })

  it('renders markdown tables and errors', () => {
    const socket = open()
    socket.push(
      { type: 'message-delta', id: 'm', text: '| Port | Service |\n| ---: | --- |\n| 22 | ssh |' },
      { type: 'error', id: 'e', message: 'no quota' },
    )
    expect(screen.getByRole('columnheader', { name: 'Port' }).style.textAlign).toBe('right')
    expect(screen.getByRole('cell', { name: 'ssh' })).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toBe('no quota')
  })

  it('keeps the text when offline, and reconnects', () => {
    vi.useFakeTimers()
    const socket = open()
    socket.readyState = 3
    act(() => socket.onclose?.({ code: 1006 }))
    send('draft')
    expect((composer() as HTMLTextAreaElement).value).toBe('draft')
    act(() => void vi.advanceTimersByTime(1000))
    expect(FakeSocket.all).toHaveLength(2)
  })

  it('does not retry a chat the engine no longer has', () => {
    vi.useFakeTimers()
    const socket = open()
    act(() => socket.onclose?.({ code: 4404 }))
    act(() => void vi.advanceTimersByTime(60_000))
    expect(FakeSocket.all).toHaveLength(1)
    expect(screen.getByText(/no longer running/)).toBeTruthy()
  })
})
