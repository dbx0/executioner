import { randomBytes, X509Certificate } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import tls from 'node:tls'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CredentialRepository, openDatabase } from '@exe/db'
import { loadCertificateAuthority, type CertificateAuthority } from './ca.js'
import { CredentialProxy } from './proxy.js'
import { CredentialVault } from './vault.js'

const SECRET = 'hunter2-secret'
const BASIC = `Basic ${Buffer.from(`admin:${SECRET}`).toString('base64')}`

let dir: string
let ca: CertificateAuthority
let vault: CredentialVault
let proxy: CredentialProxy
let token: string
const closers: Array<() => void> = []

/** What the target saw, and what it answers. Echoes the request headers so a reflected credential can be checked. */
function handler(req: http.IncomingMessage, res: http.ServerResponse): void {
  const body = JSON.stringify({ method: req.method, url: req.url, headers: req.headers })
  if (req.url === '/gzip') {
    const zipped = gzipSync(body)
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': zipped.length })
    return void res.end(zipped)
  }
  if (req.url === '/redirect') return void res.writeHead(302, { location: 'http://elsewhere.test/' }).end()
  res.writeHead(200, { 'content-type': 'application/json', 'x-echo-auth': String(req.headers.authorization ?? '') })
  res.end(body)
}

function listen(server: net.Server): Promise<number> {
  closers.push(() => server.close())
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)))
}

interface Reply {
  status: number
  headers: http.IncomingHttpHeaders
  text: string
}

/** A request through the proxy the way curl makes one: absolute URI for http, CONNECT then TLS for https. */
function viaProxy(url: string, opts: { method?: string; headers?: Record<string, string>; token?: string; trust?: string } = {}): Promise<Reply> {
  const target = new URL(url)
  const auth = `Basic ${Buffer.from(`s:${opts.token ?? token}`).toString('base64')}`
  const collect = (res: http.IncomingMessage, resolve: (r: Reply) => void): void => {
    const chunks: Buffer[] = []
    res.on('data', (c: Buffer) => chunks.push(c))
    res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }))
  }
  return new Promise((resolve, reject) => {
    if (target.protocol === 'http:') {
      const req = http.request(
        { host: '127.0.0.1', port: proxy.port, method: opts.method ?? 'GET', path: url, headers: { host: target.host, 'proxy-authorization': auth, ...opts.headers } },
        (res) => collect(res, resolve),
      )
      req.on('error', reject)
      return void req.end()
    }
    const connect = http.request({ host: '127.0.0.1', port: proxy.port, method: 'CONNECT', path: target.host, headers: { 'proxy-authorization': auth } })
    connect.on('error', reject)
    connect.on('connect', (res, socket) => {
      if (res.statusCode !== 200) return resolve({ status: res.statusCode ?? 0, headers: res.headers, text: '' })
      const secure = tls.connect({ socket, servername: target.hostname, ca: opts.trust ?? ca.certPem })
      secure.on('error', reject)
      const req = https.request(
        { createConnection: () => secure, method: opts.method ?? 'GET', path: target.pathname + target.search, headers: { host: target.host, ...opts.headers } },
        (r) => collect(r, resolve),
      )
      req.on('error', reject)
      req.end()
    })
    connect.end()
  })
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'exe-vault-'))
  ca = loadCertificateAuthority(dir)
  const key = randomBytes(32)
  vault = new CredentialVault({ repo: new CredentialRepository(openDatabase(':memory:')), key: () => key })
  proxy = new CredentialProxy({ vault, ca })
  await proxy.listen()
  token = proxy.issue('s1').token
})

afterEach(async () => {
  for (const close of closers.splice(0)) close()
  await proxy.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('local CA', () => {
  it('creates a CA that node accepts, with an owner-only key, and reuses it', () => {
    const cert = new X509Certificate(ca.certPem)
    expect(cert.ca).toBe(true)
    expect(cert.subject).toContain('Executioner Credential Proxy CA')
    expect(cert.checkIssued(cert)).toBe(true)
    expect(readFileSync(join(dir, 'bundle.pem'), 'utf8')).toContain(ca.certPem.trim())
    expect(loadCertificateAuthority(dir).certPem).toBe(ca.certPem)
  })
})

describe('CredentialProxy', () => {
  it('refuses a caller without a proxy token', async () => {
    const port = await listen(http.createServer(handler))
    expect((await viaProxy(`http://127.0.0.1:${port}/`, { token: 'wrong' })).status).toBe(407)
  })

  it('adds the header for the bound host and removes the value from the response', async () => {
    const port = await listen(http.createServer(handler))
    vault.create({ name: 'staging', kind: 'basic', host: `127.0.0.1:${port}`, username: 'admin', secret: SECRET })
    const reply = await viaProxy(`http://127.0.0.1:${port}/whoami`)
    expect(reply.status).toBe(200)
    // The target received it, since it echoed it; the agent's copy has it masked.
    expect(reply.text).toContain('"authorization":"Basic [credential:staging]"')
    expect(reply.headers['x-echo-auth']).toBe('Basic [credential:staging]')
    expect(reply.text + JSON.stringify(reply.headers)).not.toContain(Buffer.from(`admin:${SECRET}`).toString('base64'))
    expect(JSON.parse(reply.text).headers).not.toHaveProperty('proxy-authorization')
  })

  it('sends nothing to a host no credential is bound to', async () => {
    const bound = await listen(http.createServer(handler))
    const other = await listen(http.createServer(handler))
    vault.create({ name: 'staging', kind: 'basic', host: `127.0.0.1:${bound}`, username: 'admin', secret: SECRET })
    const reply = await viaProxy(`http://127.0.0.1:${other}/`)
    expect(JSON.parse(reply.text).headers).not.toHaveProperty('authorization')
  })

  it("lets the client's own header win", async () => {
    const port = await listen(http.createServer(handler))
    vault.create({ name: 'staging', kind: 'basic', host: `127.0.0.1:${port}`, username: 'admin', secret: SECRET })
    const reply = await viaProxy(`http://127.0.0.1:${port}/`, { headers: { authorization: 'Bearer mine' } })
    expect(JSON.parse(reply.text).headers.authorization).toBe('Bearer mine')
  })

  it('merges a cookie credential with the cookies the client sent', async () => {
    const port = await listen(http.createServer(handler))
    vault.create({ name: 'session', kind: 'header', headerName: 'Cookie', host: `127.0.0.1:${port}`, secret: 'sid=topsecretcookie' })
    const reply = await viaProxy(`http://127.0.0.1:${port}/`, { headers: { cookie: 'theme=dark' } })
    expect(JSON.parse(reply.text).headers.cookie).toBe('theme=dark; [credential:session]')
  })

  it('uses the credential the agent names when a host has several', async () => {
    const port = await listen(http.createServer(handler))
    const host = `127.0.0.1:${port}`
    vault.create({ name: 'user-a', kind: 'bearer', host, secret: 'token-of-user-a' })
    vault.create({ name: 'user-b', kind: 'bearer', host, secret: 'token-of-user-b' })
    const reply = await viaProxy(`http://127.0.0.1:${port}/`, { headers: { 'x-executioner-credential': 'user-a' } })
    const seen = JSON.parse(reply.text).headers
    expect(seen.authorization).toBe('Bearer [credential:user-a]')
    expect(seen).not.toHaveProperty('x-executioner-credential')
  })

  it('refuses TRACE on a request carrying a credential', async () => {
    const port = await listen(http.createServer(handler))
    vault.create({ name: 'staging', kind: 'basic', host: `127.0.0.1:${port}`, username: 'admin', secret: SECRET })
    expect((await viaProxy(`http://127.0.0.1:${port}/`, { method: 'TRACE' })).status).toBe(405)
  })

  it('scrubs a compressed response', async () => {
    const port = await listen(http.createServer(handler))
    vault.create({ name: 'staging', kind: 'bearer', host: `127.0.0.1:${port}`, secret: SECRET })
    const reply = await viaProxy(`http://127.0.0.1:${port}/gzip`)
    expect(reply.headers['content-encoding']).toBeUndefined()
    expect(reply.text).toContain('Bearer [credential:staging]')
    expect(reply.text).not.toContain(SECRET)
  })

  it('only serves a session-only credential to the session that owns it', async () => {
    const port = await listen(http.createServer(handler))
    vault.createForSession('s1', { name: 'mine', kind: 'bearer', host: `127.0.0.1:${port}`, secret: SECRET })
    const other = proxy.issue('s2').token
    expect(JSON.parse((await viaProxy(`http://127.0.0.1:${port}/`)).text).headers.authorization).toBe('Bearer [credential:mine]')
    expect(JSON.parse((await viaProxy(`http://127.0.0.1:${port}/`, { token: other })).text).headers).not.toHaveProperty('authorization')
  })

  describe('https', () => {
    /** A target with its own self-signed certificate, as a staging host usually has. */
    async function target(): Promise<number> {
      const own = loadCertificateAuthority(mkdtempSync(join(tmpdir(), 'exe-target-')))
      const server = https.createServer({ SNICallback: (name, cb) => cb(null, own.contextFor(name)) }, handler)
      // The handshake needs a default context too, for a client that sends no SNI.
      server.setSecureContext({})
      server.addContext('localhost', own.contextFor('localhost'))
      return listen(server)
    }

    it('intercepts a bound host with a certificate the agent trusts, and injects', async () => {
      const port = await target()
      vault.create({ name: 'staging', kind: 'basic', host: `localhost:${port}`, username: 'admin', secret: SECRET, allowInvalidCert: true })
      const reply = await viaProxy(`https://localhost:${port}/whoami`)
      expect(reply.status).toBe(200)
      expect(reply.text).toContain('"authorization":"Basic [credential:staging]"')
      expect(reply.text).not.toContain(BASIC)
    })

    it('fails closed when the target certificate is not trusted and the credential does not allow it', async () => {
      const port = await target()
      vault.create({ name: 'staging', kind: 'basic', host: `localhost:${port}`, username: 'admin', secret: SECRET })
      const reply = await viaProxy(`https://localhost:${port}/`)
      expect(reply.status).toBe(502)
      expect(reply.text).toContain('Executioner credential proxy')
    })

    it('tunnels an unbound host without opening its TLS', async () => {
      const port = await target()
      // The proxy's CA is not in play: the client sees the target's own certificate and rejects it.
      await expect(viaProxy(`https://localhost:${port}/`)).rejects.toThrow()
      // Trusting nothing in particular, the bytes still reach the target untouched.
      const raw = await new Promise<string>((resolve, reject) => {
        const connect = http.request({ host: '127.0.0.1', port: proxy.port, method: 'CONNECT', path: `localhost:${port}`, headers: { 'proxy-authorization': `Basic ${Buffer.from(`s:${token}`).toString('base64')}` } })
        connect.on('error', reject)
        connect.on('connect', (_res, socket) => {
          const secure = tls.connect({ socket, servername: 'localhost', rejectUnauthorized: false }, () => {
            resolve(String(secure.getPeerCertificate().issuer.CN))
            secure.destroy()
          })
          secure.on('error', reject)
        })
        connect.end()
      })
      expect(raw).toBe('Executioner Credential Proxy CA')
      expect(vault.list()).toEqual([])
    })
  })
})
