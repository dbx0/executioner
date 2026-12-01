import { asc, eq } from 'drizzle-orm'
import { isoNow, newId } from '@exe/protocol'
import type { ProjectDatabase } from './orm.js'
import { credentials } from './tables.js'

/**
 * - `basic`: HTTP basic auth (username + password), sent as an Authorization header.
 * - `bearer`: a token sent as `Authorization: Bearer`.
 * - `header`: a value sent under a named header (an API key, a cookie).
 * - `login`: username + password for a login form; never sent as a header.
 * - `code`: a one-time code (MFA, SMS, email) typed into a form field. Used
 *   once and never stored: it only ever lives in the engine's memory.
 */
export const CREDENTIAL_KINDS = ['basic', 'bearer', 'header', 'login', 'code'] as const
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number]

export type CredentialSource = 'operator' | 'agent-request'

/** A stored credential. `secret` is ciphertext; this layer never decrypts it. */
export interface CredentialRecord {
  id: string
  name: string
  kind: CredentialKind
  /** Hostname, optionally with `:port`. Lowercase. */
  host: string
  includeSubdomains: boolean
  username: string
  headerName: string
  secret: string
  allowInvalidCert: boolean
  source: CredentialSource
  createdAt: string
  updatedAt: string
  lastUsedAt: string | null
}

export interface CredentialInput {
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

/** The fields an edit may change. An absent `secret` keeps the stored one. */
export type CredentialPatch = Partial<Omit<CredentialInput, 'source'>>

/**
 * The engagement's credential vault rows. Values arrive already encrypted
 * (the engine's CredentialVault owns the key), so nothing read from this table
 * is usable on its own.
 */
export class CredentialRepository {
  private readonly orm: ProjectDatabase['orm']

  constructor(db: ProjectDatabase) {
    this.orm = db.orm
  }

  list(): CredentialRecord[] {
    return this.orm.select().from(credentials).orderBy(asc(credentials.name)).all() as CredentialRecord[]
  }

  get(id: string): CredentialRecord | undefined {
    return this.orm.select().from(credentials).where(eq(credentials.id, id)).get() as CredentialRecord | undefined
  }

  getByName(name: string): CredentialRecord | undefined {
    return this.orm.select().from(credentials).where(eq(credentials.name, name)).get() as CredentialRecord | undefined
  }

  create(input: CredentialInput): CredentialRecord {
    const now = isoNow()
    const record: CredentialRecord = {
      id: newId(),
      name: input.name,
      kind: input.kind,
      host: input.host,
      includeSubdomains: input.includeSubdomains ?? false,
      username: input.username ?? '',
      headerName: input.headerName ?? '',
      secret: input.secret,
      allowInvalidCert: input.allowInvalidCert ?? false,
      source: input.source ?? 'operator',
      createdAt: now,
      updatedAt: now,
      lastUsedAt: null,
    }
    this.orm.insert(credentials).values(record).run()
    return record
  }

  update(id: string, patch: CredentialPatch): CredentialRecord | undefined {
    const current = this.get(id)
    if (current === undefined) return undefined
    const next: CredentialRecord = {
      ...current,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
      ...(patch.host !== undefined ? { host: patch.host } : {}),
      ...(patch.includeSubdomains !== undefined ? { includeSubdomains: patch.includeSubdomains } : {}),
      ...(patch.username !== undefined ? { username: patch.username } : {}),
      ...(patch.headerName !== undefined ? { headerName: patch.headerName } : {}),
      ...(patch.secret !== undefined ? { secret: patch.secret } : {}),
      ...(patch.allowInvalidCert !== undefined ? { allowInvalidCert: patch.allowInvalidCert } : {}),
      updatedAt: isoNow(),
    }
    this.orm.update(credentials).set(next).where(eq(credentials.id, id)).run()
    return next
  }

  /** Stamp a use. Not an edit, so `updatedAt` is left alone. */
  touch(id: string): void {
    this.orm.update(credentials).set({ lastUsedAt: isoNow() }).where(eq(credentials.id, id)).run()
  }

  remove(id: string): void {
    this.orm.delete(credentials).where(eq(credentials.id, id)).run()
  }
}
