import { randomBytes, timingSafeEqual } from 'node:crypto'
import http, { type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http'
import https from 'node:https'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import tls from 'node:tls'
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib'
import { engineLog, errorFields } from '../infra/log.js'
import type { CertificateAuthority } from './ca.js'
import { credentialHeader, type CredentialVault, type ResolvedCredential } from './vault.js'

/**
 * The injecting proxy: how tools in an agent's own shell use a credential the
 * agent never holds.
 *
 * Every agent terminal is launched with HTTP_PROXY/HTTPS_PROXY pointing here.
 * For a host a credential is bound to, the proxy adds the header on the way out
 * and takes the value back out of the response. For every other host it is a
 * blind tunnel: bytes pass untouched and TLS is never opened, which is the path
 * an agent's traffic to its own model provider always takes.
 *
 * The value never enters the agent's process, and because injection is decided
 * per request by host, it cannot be sent anywhere else: not by a redirect, and
 * not by an agent naming another destination.
 */

/** A request header naming which credential to use when a host has several. Removed before forwarding. */
export const SELECT_HEADER = 'x-executioner-credential'

/** Bodies up to this size are buffered and scrubbed; larger ones stream through as they are. */
const SCRUB_BODY_LIMIT = 8 * 1024 * 1024
/** `lastUsedAt` is stamped at most this often per credential, so a fuzzing run is not a write per request. */
const TOUCH_INTERVAL_MS = 30_000
const CONNECT_TIMEOUT_MS = 30_000

/** Hop-by-hop headers, which describe one connection and are never forwarded. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

const TEXTUAL = /^(text\/|application\/(json|xml|javascript|x-www-form-urlencoded|[\w.+-]*\+(json|xml)))/i

interface Target {
  protocol: 'http:' | 'https:'
  hostname: string
  port: number
  sessionId: string
}

export interface UpstreamProxy {
  hostname: string
  port: number
  /** A ready `Proxy-Authorization` value, when the upstream proxy needs one. */
  authorization?: string
}

export interface CredentialProxyOptions {
  vault: CredentialVault
  ca: CertificateAuthority
  /** The proxy the operator already routes through (Burp, a corporate proxy). The vault proxy chains to it. */
  upstream?: UpstreamProxy
}

/** Read the operator's own proxy from the environment the engine was started with. */
export function upstreamFromEnv(env: NodeJS.ProcessEnv = process.env): UpstreamProxy | undefined {
  const raw = env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy ?? env.ALL_PROXY ?? env.all_proxy
  if (raw === undefined || raw === '') return undefined
  try {
    const url = new URL(raw.includes('://') ? raw : `http://${raw}`)
    if (url.protocol !== 'http:') return undefined
    const authorization =
      url.username === ''
        ? undefined
        : `Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString('base64')}`
    return {
      hostname: url.hostname,
      port: url.port === '' ? 80 : Number(url.port),
      ...(authorization === undefined ? {} : { authorization }),
    }
  } catch {
    return undefined
  }
}

function hostHeaderValue(target: Target): string {
  const standard = (target.protocol === 'https:' && target.port === 443) || (target.protocol === 'http:' && target.port === 80)
  return standard ? target.hostname : `${target.hostname}:${String(target.port)}`
}

function splitAuthority(authority: string, fallbackPort: number): { hostname: string; port: number } | undefined {
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d{1,5}))?$/.exec(authority.trim())
  if (match === null) return undefined
  const hostname = (match[1] ?? '').toLowerCase()
  const port = match[2] === undefined ? fallbackPort : Number(match[2])
  if (hostname === '' || port < 1 || port > 65535) return undefined
  return { hostname, port }
}

/** Add a credential's cookies to the ones the client sent, leaving any cookie the client already set. */
function mergeCookies(sent: string, added: string): string {
  const names = new Set(sent.split(';').map((pair) => pair.split('=')[0]?.trim().toLowerCase() ?? ''))
  const extra = added.split(';').map((pair) => pair.trim()).filter((pair) => pair !== '' && !names.has(pair.split('=')[0]?.trim().toLowerCase() ?? ''))
  return extra.length === 0 ? sent : [sent.trim().replace(/;$/, ''), ...extra].filter((p) => p !== '').join('; ')
}

function decode(body: Buffer, encoding: string): Buffer | undefined {
  try {
    switch (encoding.trim().toLowerCase()) {
      case '':
      case 'identity':
        return body
      case 'gzip':
      case 'x-gzip':
        return gunzipSync(body)
      case 'deflate':
        return inflateSync(body)
      case 'br':
        return brotliDecompressSync(body)
      default:
        return undefined
    }
  } catch {
    return undefined
  }
}

export class CredentialProxy {
  private readonly server: http.Server
  /** Serves the requests of connections whose TLS the proxy terminated. Never listens. */
  private readonly intercepted: http.Server
  private readonly targets = new WeakMap<Duplex, Target>()
  /** proxy token → agent session. */
  private readonly tokens = new Map<string, string>()
  private readonly touched = new Map<string, number>()
  private readonly sockets = new Set<Duplex>()
  private readonly keepAlive = { http: new http.Agent({ keepAlive: true }), strict: new https.Agent({ keepAlive: true }), lax: new https.Agent({ keepAlive: true, rejectUnauthorized: false }) }
  private boundPort = 0

  constructor(private readonly options: CredentialProxyOptions) {
    this.server = http.createServer((req, res) => void this.onProxyRequest(req, res))
    this.server.on('connect', (req: IncomingMessage, socket: Duplex, head: Buffer) => this.onConnect(req, socket, head))
    this.server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const target = this.absoluteTarget(req)
      if (target === undefined) return void socket.destroy()
      this.onUpgrade(req, socket, head, target)
    })
    this.intercepted = http.createServer((req, res) => {
      const target = this.targets.get(req.socket)
      if (target === undefined) return void res.writeHead(502).end()
      void this.forward(req, res, target, req.url ?? '/')
    })
    this.intercepted.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const target = this.targets.get(req.socket)
      if (target === undefined) return void socket.destroy()
      this.onUpgrade(req, socket, head, target)
    })
    for (const server of [this.server, this.intercepted]) {
      server.on('clientError', (_err, socket) => socket.destroy())
    }
    this.server.on('connection', (socket) => this.track(socket))
  }

  get port(): number {
    return this.boundPort
  }

  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(0, '127.0.0.1', () => {
        const address = this.server.address()
        this.boundPort = typeof address === 'object' && address !== null ? address.port : 0
        resolve(this.boundPort)
      })
    })
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy()
    for (const agent of Object.values(this.keepAlive)) agent.destroy()
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
  }

  /**
   * A proxy token for one agent session. It opens the proxy and nothing else,
   * and tells the proxy whose session-only credentials apply.
   */
  issue(sessionId: string): { token: string; revoke: () => void } {
    const token = randomBytes(24).toString('base64url')
    this.tokens.set(token, sessionId)
    return { token, revoke: () => this.tokens.delete(token) }
  }

  /** The environment that routes a process through this proxy and makes it trust the local CA. */
  envFor(token: string): Record<string, string> {
    const url = `http://s:${token}@127.0.0.1:${String(this.boundPort)}`
    const none = 'localhost,127.0.0.1,::1'
    const { bundlePath, certPath } = this.options.ca
    return {
      HTTP_PROXY: url,
      HTTPS_PROXY: url,
      http_proxy: url,
      https_proxy: url,
      NO_PROXY: none,
      no_proxy: none,
      SSL_CERT_FILE: bundlePath,
      CURL_CA_BUNDLE: bundlePath,
      REQUESTS_CA_BUNDLE: bundlePath,
      NODE_EXTRA_CA_CERTS: certPath,
    }
  }

  // ---- who is calling -------------------------------------------------------

  private sessionOf(headers: IncomingHttpHeaders): string | undefined {
    const header = headers['proxy-authorization']
    if (typeof header !== 'string' || !header.toLowerCase().startsWith('basic ')) return undefined
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8')
    const presented = decoded.slice(decoded.indexOf(':') + 1)
    for (const [token, sessionId] of this.tokens) {
      const a = Buffer.from(token)
      const b = Buffer.from(presented)
      if (a.length === b.length && timingSafeEqual(a, b)) return sessionId
    }
    return undefined
  }

  private track(socket: Duplex): void {
    this.sockets.add(socket)
    socket.once('close', () => this.sockets.delete(socket))
    socket.on('error', () => socket.destroy())
  }

  private absoluteTarget(req: IncomingMessage): Target | undefined {
    const sessionId = this.sessionOf(req.headers)
    if (sessionId === undefined) return undefined
    try {
      const url = new URL(req.url ?? '')
      if (url.protocol !== 'http:') return undefined
      return { protocol: 'http:', hostname: url.hostname.toLowerCase(), port: url.port === '' ? 80 : Number(url.port), sessionId }
    } catch {
      return undefined
    }
  }

  // ---- plain HTTP -----------------------------------------------------------

  private async onProxyRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.sessionOf(req.headers) === undefined) {
      res.writeHead(407, { 'proxy-authenticate': 'Basic realm="Executioner credential proxy"', 'content-type': 'text/plain' })
      res.end('Executioner credential proxy: this proxy only serves agent sessions started by Executioner.\n')
      return
    }
    const target = this.absoluteTarget(req)
    if (target === undefined) {
      res.writeHead(400, { 'content-type': 'text/plain' })
      res.end('Executioner credential proxy: expected an absolute http:// URL.\n')
      return
    }
    const url = new URL(req.url ?? '')
    await this.forward(req, res, target, `${url.pathname}${url.search}`)
  }

  // ---- CONNECT --------------------------------------------------------------

  private onConnect(req: IncomingMessage, client: Duplex, head: Buffer): void {
    this.track(client)
    const sessionId = this.sessionOf(req.headers)
    if (sessionId === undefined) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Executioner credential proxy"\r\nContent-Length: 0\r\n\r\n')
      return
    }
    const authority = splitAuthority(req.url ?? '', 443)
    if (authority === undefined) {
      client.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n')
      return
    }
    const { hostname, port } = authority

    if (!this.options.vault.covers(hostname, port, sessionId)) {
      // Nothing of ours belongs on this connection: tunnel it and look at nothing.
      this.dial(hostname, port).then(
        (upstream) => {
          this.track(upstream)
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          if (head.length > 0) upstream.write(head)
          upstream.pipe(client)
          client.pipe(upstream)
          upstream.once('close', () => client.destroy())
          client.once('close', () => upstream.destroy())
        },
        (e: unknown) => {
          engineLog.debug('vault', 'Tunnel failed', { host: hostname, ...errorFields(e) })
          client.end(`HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nExecutioner credential proxy: could not reach ${hostname}.\n`)
        },
      )
      return
    }

    // A credential is bound here. Answer the CONNECT ourselves, then look at the
    // first byte to tell a TLS handshake from plain HTTP sent through a tunnel.
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length > 0) client.unshift(head)
    const begin = (first: Buffer): void => {
      client.unshift(first)
      if (first[0] === 0x16) {
        const secure = new tls.TLSSocket(client as net.Socket, {
          isServer: true,
          secureContext: this.options.ca.contextFor(hostname),
          ALPNProtocols: ['http/1.1'],
        })
        this.track(secure)
        secure.on('error', () => secure.destroy())
        this.targets.set(secure, { protocol: 'https:', hostname, port, sessionId })
        this.intercepted.emit('connection', secure)
      } else {
        this.targets.set(client, { protocol: 'http:', hostname, port, sessionId })
        this.intercepted.emit('connection', client)
      }
    }
    const onReadable = (): void => {
      const first = client.read() as Buffer | null
      if (first === null) return
      client.off('readable', onReadable)
      begin(first)
    }
    client.on('readable', onReadable)
  }

  /** Open a TCP connection to a host, through the operator's own proxy when there is one. */
  private dial(hostname: string, port: number): Promise<net.Socket> {
    const upstream = this.options.upstream
    const host = hostname.replace(/^\[|\]$/g, '')
    return new Promise((resolve, reject) => {
      const socket = upstream === undefined ? net.connect(port, host) : net.connect(upstream.port, upstream.hostname)
      const timer = setTimeout(() => socket.destroy(new Error('connect timed out')), CONNECT_TIMEOUT_MS)
      const fail = (e: Error): void => {
        clearTimeout(timer)
        reject(e)
      }
      socket.once('error', fail)
      socket.once('connect', () => {
        if (upstream === undefined) {
          clearTimeout(timer)
          socket.off('error', fail)
          return resolve(socket)
        }
        const auth = upstream.authorization === undefined ? '' : `Proxy-Authorization: ${upstream.authorization}\r\n`
        socket.write(`CONNECT ${hostname}:${String(port)} HTTP/1.1\r\nHost: ${hostname}:${String(port)}\r\n${auth}\r\n`)
        let buffered = Buffer.alloc(0)
        const onData = (chunk: Buffer): void => {
          buffered = Buffer.concat([buffered, chunk])
          const end = buffered.indexOf('\r\n\r\n')
          if (end === -1) return
          socket.off('data', onData)
          clearTimeout(timer)
          socket.off('error', fail)
          if (!/^HTTP\/1\.[01] 2\d\d/.test(buffered.toString('latin1', 0, 12))) {
            socket.destroy()
            return reject(new Error('the upstream proxy refused the connection'))
          }
          const rest = buffered.subarray(end + 4)
          if (rest.length > 0) socket.unshift(rest)
          resolve(socket)
        }
        socket.on('data', onData)
      })
    })
  }

  // ---- forwarding -----------------------------------------------------------

  /**
   * Decide what goes on a request to `target`. The client's own header always
   * wins, so an agent testing other credentials is never overridden; cookies are
   * the exception and are merged, since a browser-like client always sends some.
   */
  private prepare(headers: IncomingHttpHeaders, target: Target): { headers: OutgoingHttpHeaders; injected: ResolvedCredential[]; bound: ResolvedCredential[] } {
    const out: OutgoingHttpHeaders = {}
    const connectionTokens = new Set(String(headers.connection ?? '').split(',').map((t) => t.trim().toLowerCase()))
    for (const [name, value] of Object.entries(headers)) {
      if (value === undefined || HOP_BY_HOP.has(name) || connectionTokens.has(name) || name === SELECT_HEADER) continue
      out[name] = value
    }
    out.host = hostHeaderValue(target)

    const vault = this.options.vault
    const bound = vault.headersFor(target.hostname, target.port, target.sessionId)
    const selected = headers[SELECT_HEADER]
    let candidates = bound
    if (typeof selected === 'string' && selected.trim() !== '') {
      const named = vault.namedFor(selected, target.hostname, target.port, target.sessionId)
      candidates = named === undefined || named.kind === 'login' ? [] : [named]
    }

    const injected: ResolvedCredential[] = []
    for (const cred of candidates) {
      const header = credentialHeader(cred)
      if (header === undefined) continue
      const slot = header.name.toLowerCase()
      const sent = out[slot]
      if (sent === undefined) {
        out[slot] = header.value
      } else if (slot === 'cookie') {
        const merged = mergeCookies(String(sent), header.value)
        if (merged === String(sent)) continue
        out[slot] = merged
      } else {
        continue
      }
      injected.push(cred)
    }
    return { headers: out, injected, bound }
  }

  private used(creds: ResolvedCredential[], target: Target): void {
    const now = Date.now()
    for (const cred of creds) {
      if (now - (this.touched.get(cred.id) ?? 0) < TOUCH_INTERVAL_MS) continue
      this.touched.set(cred.id, now)
      try {
        this.options.vault.touch(cred)
      } catch (e) {
        engineLog.debug('vault', 'Could not stamp a credential use', errorFields(e))
      }
      engineLog.debug('vault', 'Credential applied', { credential: cred.name, host: target.hostname, session: target.sessionId })
    }
  }

  private async requestOptions(target: Target, bound: ResolvedCredential[]): Promise<http.RequestOptions & https.RequestOptions> {
    const lax = bound.some((c) => c.allowInvalidCert)
    const host = target.hostname.replace(/^\[|\]$/g, '')
    if (this.options.upstream === undefined) {
      return {
        host,
        port: target.port,
        agent: target.protocol === 'https:' ? (lax ? this.keepAlive.lax : this.keepAlive.strict) : this.keepAlive.http,
        ...(target.protocol === 'https:' && net.isIP(host) === 0 ? { servername: host } : {}),
      }
    }
    // Through the operator's proxy: one tunnel per request, TLS opened inside it.
    const socket = await this.dial(target.hostname, target.port)
    this.track(socket)
    const stream: Duplex =
      target.protocol === 'https:'
        ? tls.connect({ socket, rejectUnauthorized: !lax, ALPNProtocols: ['http/1.1'], ...(net.isIP(host) === 0 ? { servername: host } : {}) })
        : socket
    return { host, port: target.port, agent: false, createConnection: () => stream as net.Socket }
  }

  private fail(res: ServerResponse, target: Target, error: unknown): void {
    engineLog.debug('vault', 'Proxied request failed', { host: target.hostname, ...errorFields(error) })
    if (res.headersSent) return void res.destroy()
    const reason = error instanceof Error ? error.message : 'unknown error'
    res.writeHead(502, { 'content-type': 'text/plain', connection: 'close' })
    res.end(`Executioner credential proxy: could not reach ${target.hostname} (${this.options.vault.scrub(reason)}).\n`)
  }

  private async forward(req: IncomingMessage, res: ServerResponse, target: Target, path: string): Promise<void> {
    const { headers, injected, bound } = this.prepare(req.headers, target)
    if (injected.length > 0 && req.method === 'TRACE') {
      // TRACE echoes the request, credential included, straight back to the agent.
      res.writeHead(405, { 'content-type': 'text/plain' })
      res.end('Executioner credential proxy: TRACE is refused on a request carrying a vault credential. Bypass the proxy to send it without one.\n')
      return
    }
    // Ask for an unencoded body when it will be scrubbed; an encoded one is still decoded below.
    if (injected.length > 0) headers['accept-encoding'] = 'identity'

    let options: http.RequestOptions & https.RequestOptions
    try {
      options = await this.requestOptions(target, bound)
    } catch (e) {
      return this.fail(res, target, e)
    }
    // Plain HTTP inside a tunnel is always spoken as http, even when the tunnel wraps TLS we opened ourselves.
    const tunnelled = options.createConnection !== undefined
    const lib = target.protocol === 'https:' && !tunnelled ? https : http
    const upstream = lib.request({ ...options, method: req.method, path, headers, setHost: false }, (upstreamRes) => {
      this.used(injected, target)
      this.respond(upstreamRes, res, injected.length > 0, req.method ?? 'GET')
    })
    upstream.on('error', (e) => this.fail(res, target, e))
    res.on('close', () => {
      if (!res.writableEnded) upstream.destroy()
    })
    req.pipe(upstream)
  }

  /** Send the target's response back, with every credential form taken out when one was injected. */
  private respond(upstreamRes: IncomingMessage, res: ServerResponse, scrub: boolean, method: string): void {
    const vault = this.options.vault
    const headers: OutgoingHttpHeaders = {}
    for (const [name, value] of Object.entries(upstreamRes.headers)) {
      if (value === undefined || HOP_BY_HOP.has(name)) continue
      headers[name] = !scrub ? value : Array.isArray(value) ? value.map((v) => vault.scrub(v)) : vault.scrub(value)
    }
    const status = upstreamRes.statusCode ?? 502
    const length = Number(upstreamRes.headers['content-length'] ?? NaN)
    const type = String(upstreamRes.headers['content-type'] ?? '')
    const bodyless = method === 'HEAD' || status === 204 || status === 304 || status < 200
    const scrubBody =
      scrub &&
      !bodyless &&
      (type === '' || TEXTUAL.test(type)) &&
      !/text\/event-stream/i.test(type) &&
      !(length > SCRUB_BODY_LIMIT)

    if (!scrubBody) {
      res.writeHead(status, upstreamRes.statusMessage, headers)
      upstreamRes.pipe(res)
      return
    }

    const chunks: Buffer[] = []
    let size = 0
    let streaming = false
    upstreamRes.on('data', (chunk: Buffer) => {
      if (streaming) return void res.write(chunk)
      chunks.push(chunk)
      size += chunk.length
      if (size > SCRUB_BODY_LIMIT) {
        // Larger than can be held: pass it through as it is rather than stall the tool.
        streaming = true
        res.writeHead(status, upstreamRes.statusMessage, headers)
        res.write(Buffer.concat(chunks))
        chunks.length = 0
      }
    })
    upstreamRes.on('error', () => res.destroy())
    upstreamRes.on('end', () => {
      if (streaming) return void res.end()
      const raw = Buffer.concat(chunks)
      const decoded = decode(raw, String(upstreamRes.headers['content-encoding'] ?? ''))
      if (decoded === undefined) {
        res.writeHead(status, upstreamRes.statusMessage, headers)
        return void res.end(raw)
      }
      // Scrub as UTF-8 when the body is UTF-8; otherwise byte for byte, so a body
      // in another charset comes back exactly as it was apart from the masked spans.
      const text = decoded.toString('utf8')
      const isUtf8 = Buffer.from(text, 'utf8').equals(decoded)
      const body = isUtf8 ? Buffer.from(vault.scrub(text), 'utf8') : Buffer.from(vault.scrub(decoded.toString('latin1')), 'latin1')
      delete headers['content-encoding']
      headers['content-length'] = body.length
      res.writeHead(status, upstreamRes.statusMessage, headers)
      res.end(body)
    })
  }

  // ---- upgrades (WebSocket) -------------------------------------------------

  private onUpgrade(req: IncomingMessage, client: Duplex, head: Buffer, target: Target): void {
    this.track(client)
    const { headers, injected, bound } = this.prepare(req.headers, target)
    headers.connection = 'Upgrade'
    headers.upgrade = req.headers.upgrade ?? 'websocket'
    const path = target.protocol === 'http:' && /^http:\/\//i.test(req.url ?? '') ? new URL(req.url ?? '').pathname + new URL(req.url ?? '').search : (req.url ?? '/')
    void this.requestOptions(target, bound).then(
      (options) => {
        const tunnelled = options.createConnection !== undefined
        const lib = target.protocol === 'https:' && !tunnelled ? https : http
        const upstream = lib.request({ ...options, agent: tunnelled ? false : undefined, method: req.method, path, headers, setHost: false })
        upstream.on('upgrade', (upstreamRes, socket, upstreamHead) => {
          this.used(injected, target)
          this.track(socket)
          const lines = [`HTTP/1.1 ${String(upstreamRes.statusCode ?? 101)} ${upstreamRes.statusMessage ?? 'Switching Protocols'}`]
          for (let i = 0; i < upstreamRes.rawHeaders.length; i += 2) {
            lines.push(`${upstreamRes.rawHeaders[i] ?? ''}: ${this.options.vault.scrub(upstreamRes.rawHeaders[i + 1] ?? '')}`)
          }
          client.write(`${lines.join('\r\n')}\r\n\r\n`)
          if (upstreamHead.length > 0) client.write(upstreamHead)
          if (head.length > 0) socket.write(head)
          socket.pipe(client)
          client.pipe(socket)
          socket.once('close', () => client.destroy())
          client.once('close', () => socket.destroy())
        })
        upstream.on('response', (upstreamRes) => {
          // The target declined the upgrade: relay its answer and close.
          client.write(`HTTP/1.1 ${String(upstreamRes.statusCode ?? 502)} ${upstreamRes.statusMessage ?? ''}\r\nConnection: close\r\n\r\n`)
          upstreamRes.pipe(client)
        })
        upstream.on('error', () => client.destroy())
        upstream.end()
      },
      () => client.destroy(),
    )
  }
}
