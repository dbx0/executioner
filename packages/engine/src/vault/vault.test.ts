import { randomBytes } from 'node:crypto'
import { beforeEach, describe, expect, it } from 'vitest'
import { CredentialRepository, openDatabase } from '@exe/db'
import { EventBus, type EngineEvent } from '../transport/events.js'
import { decryptSecret, encryptSecret } from './crypto.js'
import { hostMatch, normaliseHost } from './host.js'
import { CredentialVault, credentialHeader } from './vault.js'

const key = randomBytes(32)
let repo: CredentialRepository
let vault: CredentialVault
let events: EngineEvent[]

beforeEach(() => {
  repo = new CredentialRepository(openDatabase(':memory:'))
  const bus = new EventBus()
  events = []
  bus.subscribe((e) => events.push(e))
  vault = new CredentialVault({ repo, key: () => key, bus, scopeOf: () => 'in-scope' })
})

const basic = { name: 'staging-basic', kind: 'basic' as const, host: 'staging.example.com', username: 'admin', secret: 'hunter2-secret' }

describe('vault crypto', () => {
  it('round-trips a value and never stores it in the clear', () => {
    const blob = encryptSecret(key, 'p@ss wörd')
    expect(blob).not.toContain('p@ss')
    expect(decryptSecret(key, blob)).toBe('p@ss wörd')
  })

  it('uses a fresh nonce, so the same value encrypts differently each time', () => {
    expect(encryptSecret(key, 'same')).not.toBe(encryptSecret(key, 'same'))
  })

  it('refuses a value encrypted under another key', () => {
    expect(() => decryptSecret(randomBytes(32), encryptSecret(key, 'x'))).toThrow(/cannot be decrypted/)
  })
})

describe('host binding', () => {
  it('reduces what was typed to a hostname and optional port', () => {
    expect(normaliseHost('https://Admin:pw@Staging.Example.com:8443/login?x=1')).toBe('staging.example.com:8443')
    expect(normaliseHost(' example.com ')).toBe('example.com')
    expect(normaliseHost('*.example.com')).toBeNull()
    expect(normaliseHost('')).toBeNull()
  })

  it('matches the exact host on any port, or only the named port', () => {
    expect(hostMatch('example.com', false, 'example.com', 8080)).toBe(2)
    expect(hostMatch('example.com:8443', false, 'example.com', 8443)).toBe(3)
    expect(hostMatch('example.com:8443', false, 'example.com', 443)).toBe(0)
  })

  it('matches a subdomain only when allowed, and never a lookalike', () => {
    expect(hostMatch('example.com', false, 'api.example.com', 443)).toBe(0)
    expect(hostMatch('example.com', true, 'api.example.com', 443)).toBe(1)
    expect(hostMatch('example.com', true, 'evilexample.com', 443)).toBe(0)
    expect(hostMatch('example.com', true, 'example.com.evil.net', 443)).toBe(0)
  })
})

describe('CredentialVault', () => {
  it('stores ciphertext and lists a credential without its secret', () => {
    const view = vault.create(basic)
    expect(view).not.toHaveProperty('secret')
    expect(JSON.stringify(vault.list())).not.toContain('hunter2')
    expect(repo.list()[0]?.secret).not.toContain('hunter2')
  })

  it('resolves the header for the bound host and nothing for another', () => {
    vault.create(basic)
    const [cred] = vault.headersFor('staging.example.com', 443)
    expect(cred === undefined ? undefined : credentialHeader(cred)).toEqual({
      name: 'Authorization',
      value: `Basic ${Buffer.from('admin:hunter2-secret').toString('base64')}`,
    })
    expect(vault.headersFor('other.example.com', 443)).toEqual([])
    expect(vault.covers('example.com', 443)).toBe(false)
  })

  it('never sends a login credential as a header', () => {
    vault.create({ ...basic, name: 'form', kind: 'login' })
    expect(vault.headersFor('staging.example.com', 443)).toEqual([])
    expect(vault.findFor('login', 'staging.example.com', 443)?.secret).toBe('hunter2-secret')
  })

  it('prefers the closer host binding when two credentials set the same header', () => {
    vault.create({ ...basic, name: 'wide', host: 'example.com', includeSubdomains: true, secret: 'wide-secret' })
    vault.create({ ...basic, name: 'exact', secret: 'exact-secret' })
    expect(vault.headersFor('staging.example.com', 443).map((c) => c.name)).toEqual(['exact'])
  })

  it('keeps a session-only credential to its own session and drops it when the session ends', () => {
    vault.createForSession('s1', basic)
    expect(vault.covers('staging.example.com', 443, 's1')).toBe(true)
    expect(vault.covers('staging.example.com', 443, 's2')).toBe(false)
    expect(vault.covers('staging.example.com', 443)).toBe(false)
    expect(repo.list()).toEqual([])
    vault.endSession('s1')
    expect(vault.covers('staging.example.com', 443, 's1')).toBe(false)
  })

  it('rejects a draft the operator has to correct', () => {
    expect(() => vault.create({ ...basic, host: 'not a host' })).toThrow(/host/)
    expect(() => vault.create({ ...basic, username: '' })).toThrow(/username/)
    expect(() => vault.create({ ...basic, kind: 'header', headerName: 'bad header' })).toThrow(/header/)
    vault.create(basic)
    expect(() => vault.create(basic)).toThrow(/already exists/)
  })

  it('keeps the stored secret when an edit does not send one', () => {
    const view = vault.create(basic)
    vault.update(view.id, { username: 'root' })
    const [cred] = vault.headersFor('staging.example.com', 443)
    expect(cred?.username).toBe('root')
    expect(cred?.secret).toBe('hunter2-secret')
  })

  describe('scrub', () => {
    it('masks the raw value and the forms it comes back in', () => {
      vault.create({ ...basic, secret: 'p@ss "w" ord&1' })
      const secret = 'p@ss "w" ord&1'
      const forms = [
        secret,
        JSON.stringify(secret).slice(1, -1),
        encodeURIComponent(secret),
        Buffer.from(secret).toString('base64'),
        Buffer.from(`admin:${secret}`).toString('base64'),
      ]
      for (const form of forms) {
        const out = vault.scrub(`before ${form} after`)
        expect(out).toBe('before [credential:staging-basic] after')
      }
    })

    it('leaves other text alone and skips values too short to mask safely', () => {
      vault.create({ ...basic, secret: 'abc' })
      expect(vault.scrub('abc is ordinary text')).toBe('abc is ordinary text')
    })

    it('forgets a value once its credential is removed', () => {
      const view = vault.create(basic)
      vault.remove(view.id)
      expect(vault.scrub('hunter2-secret')).toBe('hunter2-secret')
    })
  })

  describe('request', () => {
    const ask = { name: 'staging-basic', kind: 'basic' as const, host: 'https://staging.example.com/', reason: 'GET / returned 401' }

    it('raises one ask, and gives the agent a name but never the secret', async () => {
      const pending = vault.request('s1', ask)
      const [raised] = vault.pendingAsks()
      expect(raised).toMatchObject({ name: 'staging-basic', host: 'staging.example.com', scopeStatus: 'in-scope' })
      expect(events.filter((e) => e.type === 'credential' && e.nodeId === 'ask')).toHaveLength(1)
      vault.answer(raised!.id, { decision: 'save', persist: true, ...basic })
      const result = await pending
      expect(result).toEqual({ status: 'saved', name: 'staging-basic', kind: 'basic', host: 'staging.example.com', username: 'admin' })
      expect(JSON.stringify(result)).not.toContain('hunter2')
      expect(repo.list()[0]?.source).toBe('agent-request')
      expect(vault.pendingAsks()).toEqual([])
    })

    it('reports pending on a timeout and joins the same ask on the next call', async () => {
      const ctrl = new AbortController()
      const first = vault.request('s1', ask, ctrl.signal)
      ctrl.abort()
      const waiting = await first
      expect(waiting).toMatchObject({ status: 'pending' })
      // The agent is told to keep waiting itself, not to hand the wait to the operator.
      expect(JSON.stringify(waiting)).toMatch(/Call request_credential again now/)
      const second = vault.request('s1', ask)
      expect(vault.pendingAsks()).toHaveLength(1)
      expect(events.filter((e) => e.nodeId === 'ask')).toHaveLength(1)
      vault.answer(vault.pendingAsks()[0]!.id, { decision: 'deny' })
      expect(await second).toEqual({ status: 'denied' })
    })

    it('returns an existing credential at once, and asks again only for a replacement', async () => {
      vault.create(basic)
      expect(await vault.request('s1', { ...ask, name: 'another' })).toMatchObject({ status: 'exists', name: 'staging-basic' })
      expect(vault.pendingAsks()).toEqual([])

      const pending = vault.request('s1', { ...ask, replace: true })
      const [raised] = vault.pendingAsks()
      expect(raised?.replacesId).toBe(repo.list()[0]?.id)
      vault.answer(raised!.id, { decision: 'save', persist: true, ...basic, secret: 'corrected-secret' })
      expect(await pending).toMatchObject({ status: 'saved' })
      expect(repo.list()).toHaveLength(1)
      expect(vault.headersFor('staging.example.com', 443)[0]?.secret).toBe('corrected-secret')
    })

    it('carries what the agent decided about subdomains and certificates to the pop-up', () => {
      void vault.request('s1', { ...ask, includeSubdomains: true, allowInvalidCert: true })
      expect(vault.pendingAsks()[0]).toMatchObject({ includeSubdomains: true, allowInvalidCert: true })
    })

    describe('a one-time code', () => {
      const code = { name: 'mfa', kind: 'code' as const, host: 'staging.example.com', reason: 'the page asks for a 6-digit code' }
      const typed = { name: 'mfa', kind: 'code' as const, host: 'staging.example.com', secret: '493817' }

      it('is never written to disk, even when the answer asks to save it', async () => {
        expect(() => vault.create(typed)).toThrow(/never saved/)
        const pending = vault.request('s1', { ...code, digits: 6 })
        expect(vault.pendingAsks()[0]).toMatchObject({ kind: 'code', digits: 6 })
        vault.answer(vault.pendingAsks()[0]!.id, { decision: 'save', persist: true, ...typed })
        expect(await pending).toMatchObject({ status: 'saved', name: 'mfa', kind: 'code' })
        expect(repo.list()).toEqual([])
        expect(vault.byName('mfa', 's1')?.secret).toBe('493817')
        // Another session cannot use it, and it is never sent as a header.
        expect(vault.byName('mfa', 's2')).toBeUndefined()
        expect(vault.headersFor('staging.example.com', 443, 's1')).toEqual([])
      })

      it('is asked for again every time, and an unused one from before is dropped', async () => {
        const first = vault.request('s1', code)
        vault.answer(vault.pendingAsks()[0]!.id, { decision: 'save', persist: false, ...typed })
        await first
        const second = vault.request('s1', code)
        expect(vault.pendingAsks()).toHaveLength(1)
        expect(vault.byName('mfa', 's1')).toBeUndefined()
        vault.answer(vault.pendingAsks()[0]!.id, { decision: 'save', persist: false, ...typed, secret: '112233' })
        await second
        expect(vault.byName('mfa', 's1')?.secret).toBe('112233')
      })

      it('keeps the number of boxes within what a pop-up can draw', () => {
        void vault.request('s1', { ...code, digits: 40 })
        expect(vault.pendingAsks()[0]?.digits).toBe(10)
      })
    })

    it('keeps a session-only answer out of the database', async () => {
      const pending = vault.request('s1', ask)
      vault.answer(vault.pendingAsks()[0]!.id, { decision: 'save', persist: false, ...basic })
      expect(await pending).toMatchObject({ status: 'saved' })
      expect(repo.list()).toEqual([])
      expect(vault.covers('staging.example.com', 443, 's1')).toBe(true)
    })

    it('leaves the pop-up up when the answer is rejected', () => {
      void vault.request('s1', ask)
      const id = vault.pendingAsks()[0]!.id
      expect(() => vault.answer(id, { decision: 'save', persist: true, ...basic, host: '' })).toThrow()
      expect(vault.pendingAsks()).toHaveLength(1)
    })
  })
})
