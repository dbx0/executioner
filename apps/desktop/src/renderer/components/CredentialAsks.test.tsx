import type { AxiosInstance } from 'axios'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useApp } from '../store.js'
import type { OpenEngagement } from '../store/types.js'
import { CredentialAsks } from './CredentialAsks.js'

/** The engine's event socket, held so a test can push an event through it. */
class FakeSocket {
  static last: FakeSocket | undefined
  onmessage: ((m: { data: string }) => void) | null = null
  constructor(readonly url: string) {
    FakeSocket.last = this
  }
  close(): void {}
}

const ask = {
  id: 'ask-1',
  sessionId: 't1',
  name: 'staging-basic',
  kind: 'basic',
  host: 'staging.example.com',
  username: '',
  headerName: '',
  reason: 'GET / returned 401 with WWW-Authenticate: Basic',
  includeSubdomains: false,
  allowInvalidCert: true,
  scopeStatus: 'in-scope',
  askedAt: 1,
}

let client: { get: ReturnType<typeof vi.fn>; post: ReturnType<typeof vi.fn> }

beforeEach(() => {
  vi.stubGlobal('WebSocket', FakeSocket)
  client = { get: vi.fn().mockResolvedValue({ data: [ask] }), post: vi.fn().mockResolvedValue({ data: null }) }
  const engagement = {
    root: '/eng',
    name: 'Acme',
    connection: { port: 1, token: 't', projectRoot: '/eng' },
    client: client as unknown as AxiosInstance,
    sessions: [{ id: 't1', label: 'claude 1', agent: 'claude', title: 'web-hunter' }],
  } as unknown as OpenEngagement
  useApp.setState({ open: [engagement] })
})

afterEach(() => {
  vi.unstubAllGlobals()
  useApp.setState({ open: [] })
})

describe('CredentialAsks', () => {
  it('asks only for the username and the secret, under a generic title, and sends what the agent decided', async () => {
    render(<CredentialAsks />)
    expect(await screen.findByText('Login requested')).toBeTruthy()
    // The session title is the agent's first prompt, which has no place in a dialog title.
    expect(screen.queryByText('web-hunter')).toBeNull()
    expect(screen.getByText('staging.example.com')).toBeTruthy()
    expect(screen.getByText(/returned 401/)).toBeTruthy()
    // Two fields and nothing else: the name, type and host are the agent's call.
    expect(document.querySelectorAll('input')).toHaveLength(2)
    expect(document.querySelectorAll('[role="checkbox"]')).toHaveLength(0)

    const password = document.querySelector('input[type="password"]') as HTMLInputElement
    expect(password.value).toBe('')
    // A basic credential needs a username and a password before it can be saved.
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)

    const username = [...document.querySelectorAll('input')].find((i) => i.getAttribute('autocomplete') === 'off') as HTMLInputElement
    fireEvent.change(username, { target: { value: 'admin' } })
    fireEvent.change(password, { target: { value: 'hunter2-secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(client.post).toHaveBeenCalledTimes(1))
    expect(client.post).toHaveBeenCalledWith('/credential-asks/ask-1/answer', expect.objectContaining({
      decision: 'save',
      persist: true,
      name: 'staging-basic',
      host: 'staging.example.com',
      username: 'admin',
      secret: 'hunter2-secret',
      allowInvalidCert: true,
    }))
    await waitFor(() => expect(screen.queryByText('Login requested')).toBeNull())
  })

  it('draws a box per digit for a one-time code, takes a pasted code, and offers nothing to save', async () => {
    client.get.mockResolvedValue({ data: [{ ...ask, id: 'ask-2', name: 'mfa', kind: 'code', digits: 6, reason: 'The page asks for a 6-digit code' }] })
    render(<CredentialAsks />)
    expect(await screen.findByText('Verification code requested')).toBeTruthy()
    expect(screen.getByText(/the 6-digit code/)).toBeTruthy()
    const boxes = [...document.querySelectorAll('input')]
    expect(boxes).toHaveLength(6)
    expect(screen.queryByRole('button', { name: 'Options' })).toBeNull()
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)

    // Typing fills one box and moves on; pasting fills the rest from where it lands.
    fireEvent.change(boxes[0]!, { target: { value: '4' } })
    expect(document.activeElement).toBe(boxes[1])
    fireEvent.paste(boxes[1]!, { clipboardData: { getData: () => '93 817' } })
    expect(boxes.map((b) => b.value).join('')).toBe('493817')

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(client.post).toHaveBeenCalledWith('/credential-asks/ask-2/answer', expect.objectContaining({ kind: 'code', secret: '493817' })))
  })

  it('names an API key for what it is and labels the field with its header', async () => {
    client.get.mockResolvedValue({ data: [{ ...ask, id: 'ask-3', name: 'api', kind: 'header', headerName: 'X-Api-Key', reason: 'missing or invalid X-Api-Key header' }] })
    render(<CredentialAsks />)
    expect(await screen.findByText('API key requested')).toBeTruthy()
    expect(screen.getByText('X-Api-Key')).toBeTruthy()
    expect(document.querySelectorAll('input')).toHaveLength(1)
  })

  it('shows the rest of the fields only when the operator asks for the options', async () => {
    render(<CredentialAsks />)
    fireEvent.click(await screen.findByRole('button', { name: 'Options' }))
    expect(screen.getByText('Host')).toBeTruthy()
    expect(screen.getByText('Include subdomains')).toBeTruthy()
    expect(screen.getByRole('radiogroup', { name: 'Where to keep it' })).toBeTruthy()
  })

  it('keeps an unanswered request reachable after the dialog is put aside, and can deny it', async () => {
    render(<CredentialAsks />)
    await screen.findByText('Login requested')
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    fireEvent.click(await screen.findByRole('button', { name: /1 credential request/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Deny' }))
    await waitFor(() => expect(client.post).toHaveBeenCalledWith('/credential-asks/ask-1/answer', { decision: 'deny' }))
  })

  it('raises an ask that arrives over the event socket and drops it when it is answered elsewhere', async () => {
    client.get.mockResolvedValue({ data: [] })
    render(<CredentialAsks />)
    await waitFor(() => expect(FakeSocket.last).toBeDefined())
    const event = (nodeId: string): { data: string } => ({
      data: JSON.stringify({ type: 'credential', executionId: 'ask-1', nodeId, data: JSON.stringify(ask), seq: 1, at: '' }),
    })
    act(() => FakeSocket.last?.onmessage?.(event('ask')))
    expect(await screen.findByText('staging.example.com')).toBeTruthy()
    act(() => FakeSocket.last?.onmessage?.(event('answered')))
    await waitFor(() => expect(screen.queryByText('staging.example.com')).toBeNull())
  })
})
