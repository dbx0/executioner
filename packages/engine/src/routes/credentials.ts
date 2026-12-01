import { Hono } from 'hono'
import { z } from 'zod'
import { CREDENTIAL_KINDS } from '@exe/db'
import type { CredentialVault } from '../vault/vault.js'
import { readVaultConfig, writeVaultConfig } from '../vault/config.js'

const draftSchema = z.object({
  name: z.string(),
  kind: z.enum(CREDENTIAL_KINDS),
  host: z.string(),
  includeSubdomains: z.boolean().optional(),
  username: z.string().optional(),
  headerName: z.string().optional(),
  secret: z.string(),
  allowInvalidCert: z.boolean().optional(),
})

const patchSchema = draftSchema.partial()

const answerSchema = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('deny') }),
  draftSchema.extend({ decision: z.literal('save'), persist: z.boolean() }),
])

/** Drop the keys zod left `undefined`, which exactOptionalPropertyTypes does not accept as absent. */
function defined<T extends Record<string, unknown>>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> }
}

/**
 * The operator's side of the credential vault: the Credentials screen and the
 * pop-up an agent's `request_credential` raises. Mounted under the
 * bearer-guarded /api router, and not in the agent route allow-list.
 *
 * Unlike /secrets, nothing here returns a stored value: a credential can be
 * written and replaced, never read back.
 */
export function credentialRoutes(vault: CredentialVault): Hono {
  const app = new Hono()

  app.get('/credentials', (c) => c.json(vault.list()))

  app.post('/credentials', async (c) => {
    const parsed = draftSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'invalid credential' }, 400)
    try {
      return c.json(vault.create(defined(parsed.data)))
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400)
    }
  })

  app.put('/credentials/:id', async (c) => {
    const parsed = patchSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'invalid credential' }, 400)
    try {
      const updated = vault.update(c.req.param('id'), defined(parsed.data))
      if (updated === undefined) return c.json({ error: 'unknown credential' }, 404)
      return c.json(updated)
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400)
    }
  })

  app.delete('/credentials/:id', (c) => {
    vault.remove(c.req.param('id'))
    return c.body(null, 204)
  })

  app.get('/credential-asks', (c) => c.json(vault.pendingAsks()))

  /** The operator answered the pop-up; unblocks the agent's request_credential call. */
  app.post('/credential-asks/:id/answer', async (c) => {
    const parsed = answerSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'invalid answer' }, 400)
    try {
      const answer = parsed.data.decision === 'deny' ? parsed.data : defined(parsed.data)
      if (!vault.answer(c.req.param('id'), answer)) return c.json({ error: 'nothing pending' }, 409)
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400)
    }
    return c.body(null, 204)
  })

  /** The vault settings: whether new agent terminals are routed through the injecting proxy. */
  app.get('/vault-config', (c) => c.json(readVaultConfig()))

  app.put('/vault-config', async (c) => {
    const parsed = z.object({ proxy: z.boolean() }).safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'invalid settings' }, 400)
    return c.json(writeVaultConfig(parsed.data))
  })

  return app
}
