import { randomUUID } from 'node:crypto'
import {
  CREDENTIAL_KINDS,
  type CredentialKind,
  type CredentialRecord,
  type CredentialRepository,
  type CredentialSource,
} from '@exe/db'
import { isoNow } from '@exe/protocol'
import type { EventBus } from '../transport/events.js'
import { decryptSecret, encryptSecret } from './crypto.js'
import { hostMatch, normaliseHost } from './host.js'

/** A credential as anything outside the vault sees it: never the secret. */
export interface CredentialView {
  id: string
  name: string
  kind: CredentialKind
  host: string
  includeSubdomains: boolean
  username: string
  headerName: string
  allowInvalidCert: boolean
  source: CredentialSource
  /** Held in memory for one agent session and gone when it ends. */
  sessionOnly: boolean
  createdAt: string
  updatedAt: string
  lastUsedAt: string | null
}

/** A credential with its value, for the proxy and the browser to apply. Never serialised. */
export interface ResolvedCredential extends CredentialView {
  secret: string
}

export interface CredentialDraft {
  name: string
  kind: CredentialKind
  host: string
  includeSubdomains?: boolean
  username?: string
  headerName?: string
  secret: string
  allowInvalidCert?: boolean
  source?: CredentialSource
}

/** What an agent asked for, as the operator's pop-up shows it. */
export interface CredentialAsk {
  id: string
  sessionId: string
  name: string
  kind: CredentialKind
  host: string
  username: string
  headerName: string
  reason: string
  /** What the agent judged the credential should cover; the operator can change either under the pop-up's options. */
  includeSubdomains: boolean
  allowInvalidCert: boolean
  /** For a one-time code: how many characters the agent saw the form expect, so the pop-up can draw that many boxes. */
  digits?: number
  /** The credential this ask replaces, when the agent reported a stored one as not working. */
  replacesId?: string
  /** in-scope / out-of-scope / unknown, when the engagement can judge the host. */
  scopeStatus?: string
  askedAt: number
}

export interface CredentialAskInput {
  name: string
  kind: CredentialKind
  host: string
  username?: string
  headerName?: string
  reason: string
  includeSubdomains?: boolean
  allowInvalidCert?: boolean
  digits?: number
  /** Ask again although a credential already covers the host: the stored one was rejected by the target. */
  replace?: boolean
}

/** The operator's answer to an ask. `persist: false` keeps it for the asking session only. */
export type CredentialAnswer =
  | { decision: 'deny' }
  | ({ decision: 'save'; persist: boolean } & Omit<CredentialDraft, 'source'>)

export type CredentialRequestResult =
  | { status: 'saved' | 'exists'; name: string; kind: CredentialKind; host: string; username: string }
  | { status: 'denied' }
  | { status: 'pending'; next: string }

export interface VaultDeps {
  repo: CredentialRepository
  /** Loaded on first use, so an engagement that never touches the vault never needs the key. */
  key: () => Buffer
  bus?: EventBus
  /** The scope verdict for a host, shown beside it in the pop-up. */
  scopeOf?: (host: string) => string | undefined
}

/** Header kinds travel on a request; `login` only ever fills a form. */
const HEADER_KINDS: readonly CredentialKind[] = ['basic', 'bearer', 'header']

/** Shorter values are not scrubbed: they would shred ordinary output. */
const MIN_SCRUB_LENGTH = 4
/** How long a denial is remembered for the agent's next identical request. */
const DENIAL_MS = 30 * 60_000

/** Told to the agent with every `pending`, so it keeps waiting itself instead of handing the wait to the operator. */
const PENDING_NEXT =
  'The operator has not answered yet and the pop-up is still open. Call request_credential again now with the same arguments to keep waiting, and keep calling until the status is saved, exists or denied. Do not end your turn and do not ask the operator to tell you when they are done.'

const NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/
/** RFC 7230 token: what a header name may be made of. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

export function isCredentialKind(value: unknown): value is CredentialKind {
  return typeof value === 'string' && (CREDENTIAL_KINDS as readonly string[]).includes(value)
}

/** The header a credential puts on a request, or undefined for a `login`. */
export function credentialHeader(c: ResolvedCredential): { name: string; value: string } | undefined {
  switch (c.kind) {
    case 'basic':
      return { name: 'Authorization', value: `Basic ${Buffer.from(`${c.username}:${c.secret}`, 'utf8').toString('base64')}` }
    case 'bearer':
      return { name: 'Authorization', value: `Bearer ${c.secret}` }
    case 'header':
      return { name: c.headerName, value: c.secret }
    default:
      return undefined
  }
}

interface SessionCredential extends ResolvedCredential {
  sessionId: string
}

/**
 * The engagement's credential vault: what agents use without reading.
 *
 * Everything that needs a value (the injecting proxy, the embedded browser)
 * resolves it here, by host. Everything that describes a credential (the MCP
 * tools, the REST routes, events) gets a {@link CredentialView}, which has no
 * secret to leak. The vault also owns the operator asks an agent's
 * `request_credential` call waits on, and the scrubber that takes known values
 * back out of anything on its way to an agent.
 */
export class CredentialVault {
  /** Session-only credentials, by id. */
  private readonly sessionCreds = new Map<string, SessionCredential>()
  private readonly asks = new Map<string, CredentialAsk>()
  private readonly waiters = new Map<string, Set<(answered: boolean) => void>>()
  /** `${sessionId}\n${name}` → when the operator denied it. */
  private readonly denials = new Map<string, number>()
  private scrubForms: Array<[form: string, replacement: string]> | undefined

  constructor(private readonly deps: VaultDeps) {}

  // ---- describing ---------------------------------------------------------

  /** Stored credentials, plus the session-only ones of `sessionId` (all of them when it is omitted). */
  list(sessionId?: string): CredentialView[] {
    const stored = this.deps.repo.list().map((r) => this.view(r))
    const session = [...this.sessionCreds.values()]
      .filter((c) => sessionId === undefined || c.sessionId === sessionId)
      .map((c) => stripSecret(c))
    return [...stored, ...session]
  }

  private view(r: CredentialRecord): CredentialView {
    return {
      id: r.id,
      name: r.name,
      kind: r.kind,
      host: r.host,
      includeSubdomains: r.includeSubdomains,
      username: r.username,
      headerName: r.headerName,
      allowInvalidCert: r.allowInvalidCert,
      source: r.source,
      sessionOnly: false,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      lastUsedAt: r.lastUsedAt,
    }
  }

  // ---- writing ------------------------------------------------------------

  /** Validate a draft into the shape that is stored. Throws a message fit to show the operator. */
  private checked(draft: CredentialDraft, ignoreId?: string): Required<Omit<CredentialDraft, 'source'>> {
    const name = draft.name.trim().toLowerCase()
    if (!NAME.test(name)) throw new Error('A credential name is lowercase letters, digits, dots, dashes or underscores.')
    if (!isCredentialKind(draft.kind)) throw new Error('Unknown credential type.')
    const host = normaliseHost(draft.host)
    if (host === null) throw new Error('Enter the host this credential is for, like staging.example.com.')
    if (draft.secret === '') throw new Error('The secret is empty.')
    const username = (draft.username ?? '').trim()
    if ((draft.kind === 'basic' || draft.kind === 'login') && username === '') throw new Error('This credential needs a username.')
    if (draft.kind === 'basic' && username.includes(':')) throw new Error('A basic auth username cannot contain a colon.')
    const headerName = (draft.headerName ?? '').trim()
    if (draft.kind === 'header' && !HEADER_NAME.test(headerName)) throw new Error('Enter the header this value is sent in, like X-Api-Key.')
    if (/[\r\n]/.test(draft.secret) && draft.kind !== 'login') throw new Error('A header value cannot contain a line break.')
    const clash = this.list().find((c) => c.name === name && c.id !== ignoreId)
    if (clash !== undefined) throw new Error(`A credential named ${name} already exists.`)
    return {
      name,
      kind: draft.kind,
      host,
      includeSubdomains: draft.includeSubdomains ?? false,
      username: draft.kind === 'basic' || draft.kind === 'login' ? username : '',
      headerName: draft.kind === 'header' ? headerName : '',
      secret: draft.secret,
      allowInvalidCert: draft.allowInvalidCert ?? false,
    }
  }

  create(draft: CredentialDraft): CredentialView {
    if (draft.kind === 'code') throw new Error('A one-time code is used once and never saved.')
    const c = this.checked(draft)
    const record = this.deps.repo.create({
      ...c,
      secret: encryptSecret(this.deps.key(), c.secret),
      source: draft.source ?? 'operator',
    })
    this.changed()
    return this.view(record)
  }

  /** Keep a credential in memory for one agent session only. */
  createForSession(sessionId: string, draft: CredentialDraft): CredentialView {
    const c = this.checked(draft)
    const now = isoNow()
    const cred: SessionCredential = {
      ...c,
      id: randomUUID(),
      source: draft.source ?? 'operator',
      sessionOnly: true,
      createdAt: now,
      updatedAt: now,
      lastUsedAt: null,
      sessionId,
    }
    this.sessionCreds.set(cred.id, cred)
    this.changed()
    return stripSecret(cred)
  }

  /** Edit a stored credential. An absent or empty `secret` keeps the stored one. */
  update(id: string, patch: Partial<Omit<CredentialDraft, 'source'>>): CredentialView | undefined {
    const current = this.deps.repo.get(id)
    if (current === undefined) return undefined
    const keepSecret = patch.secret === undefined || patch.secret === ''
    const c = this.checked(
      {
        name: patch.name ?? current.name,
        kind: patch.kind ?? current.kind,
        host: patch.host ?? current.host,
        includeSubdomains: patch.includeSubdomains ?? current.includeSubdomains,
        username: patch.username ?? current.username,
        headerName: patch.headerName ?? current.headerName,
        allowInvalidCert: patch.allowInvalidCert ?? current.allowInvalidCert,
        secret: keepSecret ? decryptSecret(this.deps.key(), current.secret) : (patch.secret as string),
      },
      id,
    )
    const { secret, ...rest } = c
    const record = this.deps.repo.update(id, {
      ...rest,
      ...(keepSecret ? {} : { secret: encryptSecret(this.deps.key(), secret) }),
    })
    this.changed()
    return record === undefined ? undefined : this.view(record)
  }

  remove(id: string): void {
    if (!this.sessionCreds.delete(id)) this.deps.repo.remove(id)
    this.changed()
  }

  /** Drop everything tied to an agent session that has ended. */
  endSession(sessionId: string): void {
    let dropped = false
    for (const [id, c] of this.sessionCreds) {
      if (c.sessionId === sessionId) {
        this.sessionCreds.delete(id)
        dropped = true
      }
    }
    for (const ask of [...this.asks.values()]) {
      if (ask.sessionId === sessionId) this.settle(ask.id, false)
    }
    for (const key of [...this.denials.keys()]) if (key.startsWith(`${sessionId}\n`)) this.denials.delete(key)
    if (dropped) this.changed()
  }

  /** Bumped on every change, so a holder of a copy (the browser driver) knows when its copy is stale. */
  get version(): number {
    return this.changes
  }
  private changes = 0

  private changed(): void {
    this.changes += 1
    this.scrubForms = undefined
    this.deps.bus?.publish({ type: 'credential', executionId: '', nodeId: 'changed', data: '{}' })
  }

  // ---- resolving ----------------------------------------------------------

  /** Every credential this session may use, decrypted. A row that will not decrypt is skipped. */
  private resolved(sessionId?: string): ResolvedCredential[] {
    const out: ResolvedCredential[] = []
    const stored = this.deps.repo.list()
    if (stored.length > 0) {
      const key = this.deps.key()
      for (const r of stored) {
        try {
          out.push({ ...this.view(r), secret: decryptSecret(key, r.secret) })
        } catch {
          /* written under another key (a moved engagement): unusable, and listed so the operator can replace it */
        }
      }
    }
    for (const c of this.sessionCreds.values()) {
      if (sessionId === undefined || c.sessionId === sessionId) out.push(c)
    }
    return out
  }

  /**
   * The header credentials to put on a request to `hostname:port`. One per
   * header name: when two credentials would set the same header, the closer
   * host binding wins. Session-only credentials of other sessions never match.
   */
  headersFor(hostname: string, port: number, sessionId?: string): ResolvedCredential[] {
    const best = new Map<string, { cred: ResolvedCredential; score: number }>()
    for (const cred of this.resolved(sessionId ?? '')) {
      if (!HEADER_KINDS.includes(cred.kind)) continue
      const score = hostMatch(cred.host, cred.includeSubdomains, hostname, port)
      if (score === 0) continue
      const header = credentialHeader(cred)
      if (header === undefined) continue
      const slot = header.name.toLowerCase()
      const held = best.get(slot)
      if (held === undefined || outranks(cred, score, held.cred, held.score)) best.set(slot, { cred, score })
    }
    return [...best.values()].map((b) => b.cred)
  }

  /**
   * Everything a browser owned by `sessionId` may use: the stored credentials
   * plus that session's own. A browser nobody owns gets the stored ones only.
   * Values included: this is for the desktop's browser driver, never an agent.
   */
  forBrowser(sessionId: string | null): ResolvedCredential[] {
    return this.resolved(sessionId ?? '')
  }

  /** Whether any header credential is bound to this host, which is what decides TLS interception. */
  covers(hostname: string, port: number, sessionId?: string): boolean {
    return this.headersFor(hostname, port, sessionId).length > 0
  }

  /** The best credential of one kind for a host: a browser auth challenge, or a form fill. */
  findFor(kind: CredentialKind, hostname: string, port: number, sessionId?: string): ResolvedCredential | undefined {
    let found: { cred: ResolvedCredential; score: number } | undefined
    for (const cred of this.resolved(sessionId ?? '')) {
      if (cred.kind !== kind) continue
      const score = hostMatch(cred.host, cred.includeSubdomains, hostname, port)
      if (score > 0 && (found === undefined || outranks(cred, score, found.cred, found.score))) found = { cred, score }
    }
    return found?.cred
  }

  /**
   * A named credential, when it is bound to this host. This is how an agent
   * picks one identity out of several on the same host; naming a credential
   * never sends it anywhere its binding does not allow.
   */
  namedFor(name: string, hostname: string, port: number, sessionId?: string): ResolvedCredential | undefined {
    const cred = this.byName(name, sessionId)
    if (cred === undefined) return undefined
    return hostMatch(cred.host, cred.includeSubdomains, hostname, port) > 0 ? cred : undefined
  }

  /** A credential by its name, for a tool that names one. */
  byName(name: string, sessionId?: string): ResolvedCredential | undefined {
    return this.resolved(sessionId ?? '').find((c) => c.name === name.trim().toLowerCase())
  }

  /** Record that a credential was applied. */
  touch(cred: CredentialView): void {
    const session = this.sessionCreds.get(cred.id)
    if (session !== undefined) session.lastUsedAt = isoNow()
    else this.deps.repo.touch(cred.id)
  }

  // ---- scrubbing ----------------------------------------------------------

  /**
   * Take every known credential value back out of text on its way to an agent.
   * Covers the raw value and the forms it usually comes back in: JSON-escaped,
   * URL-encoded, base64, and for basic auth the encoded `user:pass` token.
   * Exact match only: a value returned hex-encoded or split is not caught.
   */
  scrub(text: string): string {
    if (text === '') return text
    let out = text
    for (const [form, replacement] of this.forms()) {
      if (out.includes(form)) out = out.split(form).join(replacement)
    }
    return out
  }

  /** Every form of every secret, for the engine's log masks. */
  maskValues(): string[] {
    return this.forms().map(([form]) => form)
  }

  private forms(): Array<[string, string]> {
    if (this.scrubForms !== undefined) return this.scrubForms
    const forms = new Map<string, string>()
    const add = (form: string, name: string): void => {
      if (form.length >= MIN_SCRUB_LENGTH && !forms.has(form)) forms.set(form, `[credential:${name}]`)
    }
    for (const c of this.resolved()) {
      if (c.secret.length < MIN_SCRUB_LENGTH) continue
      add(c.secret, c.name)
      add(JSON.stringify(c.secret).slice(1, -1), c.name)
      add(encodeURIComponent(c.secret), c.name)
      add(new URLSearchParams({ v: c.secret }).toString().slice(2), c.name)
      add(Buffer.from(c.secret, 'utf8').toString('base64'), c.name)
      if (c.kind === 'basic' || c.kind === 'login') {
        add(Buffer.from(`${c.username}:${c.secret}`, 'utf8').toString('base64'), c.name)
      }
    }
    // Longest first, so a value never leaves the tail of a longer form behind.
    this.scrubForms = [...forms.entries()].sort((a, b) => b[0].length - a[0].length)
    return this.scrubForms
  }

  // ---- asking the operator ------------------------------------------------

  pendingAsks(): CredentialAsk[] {
    return [...this.asks.values()]
  }

  /**
   * An agent needs a credential. Returns at once when one already covers the
   * host; otherwise raises a pop-up for the operator and waits until they
   * answer or `signal` aborts. An abort leaves the ask up and reports
   * `pending`, so the agent's next identical call joins it without notifying
   * the operator again. The result never carries the secret.
   */
  async request(sessionId: string, input: CredentialAskInput, signal?: AbortSignal): Promise<CredentialRequestResult> {
    const name = input.name.trim().toLowerCase()
    if (!NAME.test(name)) throw new Error('name must be lowercase letters, digits, dots, dashes or underscores, like staging-basic.')
    if (!isCredentialKind(input.kind)) throw new Error(`kind must be one of ${CREDENTIAL_KINDS.join(', ')}.`)
    const host = normaliseHost(input.host)
    if (host === null) throw new Error('host must be a hostname, optionally with a port, like staging.example.com.')
    const headerName = (input.headerName ?? '').trim()
    if (input.kind === 'header' && !HEADER_NAME.test(headerName)) throw new Error('A header credential needs headerName, like X-Api-Key.')

    let existing = this.covering(input.kind, host, headerName, sessionId) ?? this.list(sessionId).find((c) => c.name === name)
    if (input.kind === 'code') {
      // A one-time code is never reused: one left over from an earlier attempt is spent, so ask afresh.
      for (const c of this.list(sessionId)) if (c.kind === 'code' && (c.name === name || c.id === existing?.id)) this.remove(c.id)
      if (existing?.kind === 'code') existing = undefined
    }
    if (existing !== undefined && input.replace !== true) return described('exists', existing)

    const denialKey = `${sessionId}\n${name}`
    const deniedAt = this.denials.get(denialKey)
    if (deniedAt !== undefined) {
      this.denials.delete(denialKey)
      if (Date.now() - deniedAt < DENIAL_MS) return { status: 'denied' }
    }

    let ask = [...this.asks.values()].find((a) => a.sessionId === sessionId && a.name === name)
    if (ask === undefined) {
      const scopeStatus = this.deps.scopeOf?.(host)
      ask = {
        id: randomUUID(),
        sessionId,
        name,
        kind: input.kind,
        host,
        username: (input.username ?? '').trim(),
        headerName,
        reason: input.reason.trim().slice(0, 500),
        includeSubdomains: input.includeSubdomains ?? false,
        allowInvalidCert: input.allowInvalidCert ?? false,
        ...(input.kind === 'code' ? { digits: Math.min(Math.max(Math.round(input.digits ?? 6), 4), 10) } : {}),
        ...(existing === undefined ? {} : { replacesId: existing.id }),
        ...(scopeStatus === undefined ? {} : { scopeStatus }),
        askedAt: Date.now(),
      }
      this.asks.set(ask.id, ask)
      this.publishAsk('ask', ask)
    }

    const askId = ask.id
    const answered = await new Promise<boolean | 'aborted'>((resolve) => {
      if (signal?.aborted === true) return resolve('aborted')
      const waiters = this.waiters.get(askId) ?? new Set()
      this.waiters.set(askId, waiters)
      const done = (ok: boolean): void => {
        signal?.removeEventListener('abort', onAbort)
        resolve(ok)
      }
      const onAbort = (): void => {
        waiters.delete(done)
        resolve('aborted')
      }
      waiters.add(done)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
    if (answered === 'aborted') return { status: 'pending', next: PENDING_NEXT }
    if (!answered) {
      this.denials.delete(denialKey)
      return { status: 'denied' }
    }
    // The operator may have renamed it or corrected the host, so describe what was saved.
    const saved = this.list(sessionId).find((c) => c.id === this.lastSaved.get(askId))
    this.lastSaved.delete(askId)
    return saved === undefined ? { status: 'denied' } : described('saved', saved)
  }

  /** askId → the credential the operator's answer created, until the waiting call reads it. */
  private readonly lastSaved = new Map<string, string>()

  /** A credential that already does what the agent is asking for on that host. */
  private covering(kind: CredentialKind, host: string, headerName: string, sessionId: string): CredentialView | undefined {
    const [hostname = host, portText] = host.split(/:(?=\d+$)/)
    const port = portText === undefined ? 0 : Number(portText)
    return this.list(sessionId).find((c) => {
      if (c.kind !== kind) return false
      if (kind === 'header' && c.headerName.toLowerCase() !== headerName.toLowerCase()) return false
      // A request that names no port is covered by any binding on that host.
      return portText === undefined ? hostMatch(c.host.replace(/:\d+$/, ''), c.includeSubdomains, hostname, 0) > 0 : hostMatch(c.host, c.includeSubdomains, hostname, port) > 0
    })
  }

  /**
   * The operator answered an ask. Saving validates first, so a rejected answer
   * throws and leaves the pop-up up for them to correct. Returns false when the
   * ask is no longer there.
   */
  answer(askId: string, answer: CredentialAnswer): boolean {
    const ask = this.asks.get(askId)
    if (ask === undefined) return false
    if (answer.decision === 'deny') {
      // Remembered only when nobody is waiting, for the agent's next call.
      if ((this.waiters.get(askId)?.size ?? 0) === 0) this.denials.set(`${ask.sessionId}\n${ask.name}`, Date.now())
      this.settle(askId, false)
      return true
    }
    const { decision: _decision, persist, ...draft } = answer
    // Validate before dropping the one being replaced, so a rejected answer loses nothing.
    if (ask.replacesId !== undefined) {
      this.checked(draft, ask.replacesId)
      this.remove(ask.replacesId)
    }
    // A one-time code stays in memory whatever was asked for.
    const created = persist && draft.kind !== 'code'
      ? this.create({ ...draft, source: 'agent-request' })
      : this.createForSession(ask.sessionId, { ...draft, source: 'agent-request' })
    if ((this.waiters.get(askId)?.size ?? 0) > 0) this.lastSaved.set(askId, created.id)
    this.settle(askId, true)
    return true
  }

  private settle(askId: string, ok: boolean): void {
    const ask = this.asks.get(askId)
    if (ask === undefined) return
    this.asks.delete(askId)
    const waiters = this.waiters.get(askId)
    this.waiters.delete(askId)
    this.publishAsk('answered', ask)
    for (const done of waiters ?? []) done(ok)
  }

  private publishAsk(event: 'ask' | 'answered', ask: CredentialAsk): void {
    this.deps.bus?.publish({ type: 'credential', executionId: ask.id, nodeId: event, data: JSON.stringify(ask) })
  }
}

/** Closer host binding first, then this session's own credential, then the most recently edited. */
function outranks(a: ResolvedCredential, aScore: number, b: ResolvedCredential, bScore: number): boolean {
  if (aScore !== bScore) return aScore > bScore
  if (a.sessionOnly !== b.sessionOnly) return a.sessionOnly
  return a.updatedAt > b.updatedAt
}

function stripSecret(c: ResolvedCredential & { sessionId?: string }): CredentialView {
  const { secret: _secret, sessionId: _sessionId, ...view } = c
  return view
}

function described(status: 'saved' | 'exists', c: CredentialView): CredentialRequestResult {
  return { status, name: c.name, kind: c.kind, host: c.host, username: c.username }
}
