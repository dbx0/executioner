import { describe, expect, it, vi } from 'vitest'
import type { BrowserCredential } from '@exe/protocol'
import { CdpDriver, type Cdp, type Dyn } from './cdp-driver'

type Handler = (params?: Record<string, unknown>, sessionId?: string) => Dyn

class FakeCdp implements Cdp {
  calls: { method: string; params?: Record<string, unknown> | undefined }[] = []
  handlers = new Map<string, Handler>()
  private listeners = new Map<string, Set<(p: Dyn, sessionId?: string) => void>>()

  async send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<Dyn> {
    this.calls.push({ method, params })
    const h = this.handlers.get(method)
    return h ? h(params, sessionId) : {}
  }
  on(event: string, cb: (p: Dyn, sessionId?: string) => void): () => void {
    const set = this.listeners.get(event) ?? new Set()
    set.add(cb)
    this.listeners.set(event, set)
    return () => set.delete(cb)
  }
  emit(event: string, params: Dyn): void {
    for (const cb of this.listeners.get(event) ?? []) cb(params, '')
  }
  sent(prefix: string) {
    return this.calls.filter((c) => c.method.startsWith(prefix))
  }
}

const SECRET = 'hunter2-secret'
const cred = (over: Partial<BrowserCredential> = {}): BrowserCredential => ({
  name: 'staging',
  kind: 'basic',
  host: 'app.test',
  includeSubdomains: false,
  username: 'admin',
  headerName: '',
  secret: SECRET,
  ...over,
})

/** A login page: a username textbox (backend node 41) and a password input (42). */
const tree = {
  nodes: [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Login' }, childIds: ['2', '3'], backendDOMNodeId: 1 },
    { nodeId: '2', parentId: '1', role: { value: 'textbox' }, name: { value: 'Email' }, backendDOMNodeId: 41 },
    { nodeId: '3', parentId: '1', role: { value: 'textbox' }, name: { value: 'Password' }, backendDOMNodeId: 42 },
  ],
}

async function setup(opts: { fieldUrl?: string; isPassword?: boolean; isCodeField?: boolean } = {}) {
  const cdp = new FakeCdp()
  const state = { stillHoldsSecret: true }
  cdp.handlers.set('Accessibility.getFullAXTree', () => tree)
  cdp.handlers.set('Runtime.evaluate', () => ({ result: { value: ['https://app.test/login', 'Login'] } }))
  cdp.handlers.set('DOM.resolveNode', () => ({ object: { objectId: 'obj' } }))
  cdp.handlers.set('Runtime.callFunctionOn', (p) => {
    const fn = String(p?.functionDeclaration ?? '')
    if (fn.includes('location.href')) return { result: { value: opts.fieldUrl ?? 'https://app.test/login' } }
    if (fn.includes("['text','tel','number','password','']")) return { result: { value: opts.isCodeField ?? true } }
    if (fn.includes("this.type === 'password'")) return { result: { value: opts.isPassword ?? true } }
    if (fn.includes('this.value === s')) return { result: { value: state.stillHoldsSecret } }
    return {}
  })
  const driver = new CdpDriver(cdp, { askOperator: vi.fn(async () => ({ accept: true })) })
  await driver.start()
  cdp.emit('Page.frameNavigated', { frame: { id: 'main', url: 'https://app.test/login' } })
  return { cdp, driver, state }
}

const paused = (url: string, headers: Record<string, string> = {}): Dyn => ({
  requestId: 'P1',
  resourceType: 'XHR',
  request: { url, method: 'GET', headers },
})

describe('CdpDriver vault credentials', () => {
  it('intercepts only the hosts a credential is bound to, and auth challenges only when one could answer', async () => {
    const { cdp, driver } = await setup()
    await driver.run('credentials', { credentials: [cred({ includeSubdomains: true }), cred({ name: 'form', kind: 'login', host: 'other.test' })] })
    const params = cdp.sent('Fetch.enable').at(-1)?.params as { patterns: { urlPattern: string }[]; handleAuthRequests?: boolean }
    expect(params.handleAuthRequests).toBe(true)
    const patterns = params.patterns.map((p) => p.urlPattern)
    expect(patterns).toEqual(expect.arrayContaining(['*://app.test/*', '*://app.test:*/*', '*://*.app.test/*']))
    // A login credential only fills a form, so its host is not intercepted.
    expect(patterns.some((p) => p.includes('other.test'))).toBe(false)
  })

  it('answers a basic auth challenge for the bound host, once, and leaves other hosts to the browser', async () => {
    const { cdp, driver } = await setup()
    await driver.run('credentials', { credentials: [cred()] })
    const answers = () => cdp.sent('Fetch.continueWithAuth').map((c) => c.params)

    cdp.emit('Fetch.authRequired', { requestId: 'A1', authChallenge: { source: 'Server', origin: 'https://app.test', scheme: 'basic' } })
    await vi.waitFor(() => expect(answers()).toHaveLength(1))
    expect(answers()[0]).toEqual({ requestId: 'A1', authChallengeResponse: { response: 'ProvideCredentials', username: 'admin', password: SECRET } })

    // The same request challenged again means the credential was rejected: do not loop.
    cdp.emit('Fetch.authRequired', { requestId: 'A1', authChallenge: { source: 'Server', origin: 'https://app.test', scheme: 'basic' } })
    await vi.waitFor(() => expect(answers()).toHaveLength(2))
    expect(answers()[1]).toEqual({ requestId: 'A1', authChallengeResponse: { response: 'Default' } })

    cdp.emit('Fetch.authRequired', { requestId: 'A2', authChallenge: { source: 'Server', origin: 'https://evil.test', scheme: 'basic' } })
    await vi.waitFor(() => expect(answers()).toHaveLength(3))
    expect(answers()[2]).toEqual({ requestId: 'A2', authChallengeResponse: { response: 'Default' } })
  })

  it('adds a header credential to a request for its host only, and never over a header the page sent', async () => {
    const { cdp, driver } = await setup()
    await driver.run('credentials', { credentials: [cred({ kind: 'bearer', username: '' })] })
    const continued = () => cdp.sent('Fetch.continueRequest').map((c) => c.params)

    cdp.emit('Fetch.requestPaused', paused('https://app.test/api'))
    await vi.waitFor(() => expect(continued()).toHaveLength(1))
    expect(continued()[0]).toEqual({ requestId: 'P1', headers: [{ name: 'Authorization', value: `Bearer ${SECRET}` }] })

    cdp.emit('Fetch.requestPaused', paused('https://app.test/api', { authorization: 'Bearer mine' }))
    await vi.waitFor(() => expect(continued()).toHaveLength(2))
    expect(continued()[1]).toEqual({ requestId: 'P1' })

    cdp.emit('Fetch.requestPaused', paused('https://evil.test/api'))
    await vi.waitFor(() => expect(continued()).toHaveLength(3))
    expect(JSON.stringify(continued()[2])).not.toContain(SECRET)
  })

  describe('fill_credential', () => {
    const login = cred({ name: 'form', kind: 'login' })

    it('types the username and password in the host, submits, and returns no value', async () => {
      const { cdp, driver } = await setup()
      await driver.run('snapshot', {})
      const result = await driver.run('fill_credential', { credential: login, usernameRef: 'g2e2', passwordRef: 'g2e3' })
      expect(cdp.sent('Input.insertText').map((c) => c.params)).toEqual([{ text: 'admin' }, { text: SECRET }])
      expect(cdp.sent('Input.dispatchKeyEvent').some((c) => c.params?.key === 'Enter')).toBe(true)
      expect(result).toMatchObject({ filled: true })
      expect(JSON.stringify(result)).not.toContain(SECRET)
    })

    it('refuses a page that is not on the credential host', async () => {
      const { cdp, driver } = await setup()
      await driver.run('snapshot', {})
      await expect(driver.run('fill_credential', { credential: cred({ kind: 'login', host: 'other.test' }), passwordRef: 'g2e3' })).rejects.toThrow(/not on other\.test/)
      expect(cdp.sent('Input.insertText')).toHaveLength(0)
    })

    it('refuses a password field framed from another site', async () => {
      const { cdp, driver } = await setup({ fieldUrl: 'https://evil.test/frame' })
      await driver.run('snapshot', {})
      await expect(driver.run('fill_credential', { credential: login, passwordRef: 'g2e3' })).rejects.toThrow(/frame that is not on app\.test/)
      expect(cdp.sent('Input.insertText')).toHaveLength(0)
    })

    it('refuses a field that is not a password input', async () => {
      const { cdp, driver } = await setup({ isPassword: false })
      await driver.run('snapshot', {})
      await expect(driver.run('fill_credential', { credential: login, passwordRef: 'g2e2' })).rejects.toThrow(/password input/)
      expect(cdp.sent('Input.insertText')).toHaveLength(0)
    })

    it('types a one-time code into an ordinary text field, and nothing else', async () => {
      // The code field is a text input, which a password would be refused for.
      const { cdp, driver } = await setup({ isPassword: false })
      await driver.run('snapshot', {})
      const code = cred({ name: 'mfa', kind: 'code', username: '', secret: '493817' })
      const result = await driver.run('fill_credential', { credential: code, passwordRef: 'g2e2' })
      expect(cdp.sent('Input.insertText').map((c) => c.params)).toEqual([{ text: '493817' }])
      expect(JSON.stringify(result)).not.toContain('493817')
    })

    it('refuses a code for a field that is not a text input', async () => {
      const { cdp, driver } = await setup({ isCodeField: false })
      await driver.run('snapshot', {})
      const code = cred({ name: 'mfa', kind: 'code', username: '', secret: '493817' })
      await expect(driver.run('fill_credential', { credential: code, passwordRef: 'g2e2' })).rejects.toThrow(/text input the code goes in/)
      expect(cdp.sent('Input.insertText')).toHaveLength(0)
    })

    it('refuses once the agent has evaluated script on the page, until it navigates', async () => {
      const { cdp, driver } = await setup()
      await driver.run('eval', { expression: '1' })
      await driver.run('snapshot', {})
      await expect(driver.run('fill_credential', { credential: login, passwordRef: 'g2e3' })).rejects.toThrow(/Script was evaluated/)
      cdp.emit('Page.frameNavigated', { frame: { id: 'main', url: 'https://app.test/login' } })
      await driver.run('snapshot', {})
      await expect(driver.run('fill_credential', { credential: login, passwordRef: 'g3e3' })).resolves.toMatchObject({ filled: true })
    })

    it('refuses script and screenshots while the value sits in the field, and allows them once it is gone', async () => {
      const { driver, state } = await setup()
      await driver.run('snapshot', {})
      await driver.run('fill_credential', { credential: login, passwordRef: 'g2e3', submit: false })
      await expect(driver.run('eval', { expression: 'document.forms[0].password.value' })).rejects.toThrow(/vault credential is in a form field/)
      await expect(driver.run('screenshot', {})).rejects.toThrow(/vault credential is in a form field/)
      state.stillHoldsSecret = false
      await expect(driver.run('eval', { expression: '1' })).resolves.toBeDefined()
    })
  })
})
