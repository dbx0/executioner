import { randomBytes } from 'node:crypto'
import { beforeEach, describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { CredentialRepository, openDatabase } from '@exe/db'
import { dispatchRpc } from '../mcp/rpc.js'
import { PROFILE_TOOLS, type ProjectToolset } from '../mcp/toolset.js'
import { CredentialVault } from '../vault/vault.js'
import { credentialRoutes } from './credentials.js'

const SECRET = 'hunter2-secret'
const draft = { name: 'staging', kind: 'basic' as const, host: 'staging.example.com', username: 'admin', secret: SECRET }

let vault: CredentialVault
let app: Hono

const json = (method: string, path: string, body?: unknown): Promise<Response> =>
  Promise.resolve(app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))

beforeEach(() => {
  const key = randomBytes(32)
  vault = new CredentialVault({ repo: new CredentialRepository(openDatabase(':memory:')), key: () => key })
  app = new Hono().route('/', credentialRoutes(vault))
})

describe('credential routes', () => {
  it('saves a credential and never returns its secret, on create or on list', async () => {
    const created = await json('POST', '/credentials', draft)
    expect(created.status).toBe(200)
    const listed = await json('GET', '/credentials')
    const text = (await created.text()) + (await listed.text())
    expect(text).toContain('staging.example.com')
    expect(text).not.toContain(SECRET)
    expect(text).not.toContain('secret')
  })

  it("answers a refused write with the reason, in words the operator can act on", async () => {
    const res = await json('POST', '/credentials', { ...draft, host: 'not a host' })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toMatch(/host/)
  })

  it('replaces the secret on edit only when one is sent', async () => {
    const { id } = (await (await json('POST', '/credentials', draft)).json()) as { id: string }
    await json('PUT', `/credentials/${id}`, { username: 'root', secret: '' })
    expect(vault.headersFor('staging.example.com', 443)[0]).toMatchObject({ username: 'root', secret: SECRET })
    await json('PUT', `/credentials/${id}`, { secret: 'rotated-secret' })
    expect(vault.headersFor('staging.example.com', 443)[0]?.secret).toBe('rotated-secret')
  })

  it("lists a pending ask and unblocks the agent's call when the operator answers", async () => {
    const pending = vault.request('s1', { name: 'staging', kind: 'basic', host: 'staging.example.com', reason: '401' })
    const asks = (await (await json('GET', '/credential-asks')).json()) as { id: string }[]
    expect(asks).toHaveLength(1)
    const res = await json('POST', `/credential-asks/${asks[0]!.id}/answer`, { decision: 'save', persist: true, ...draft })
    expect(res.status).toBe(204)
    expect(await pending).toMatchObject({ status: 'saved', name: 'staging' })
    expect((await json('POST', `/credential-asks/${asks[0]!.id}/answer`, { decision: 'deny' })).status).toBe(409)
  })
})

describe('credentials and the MCP boundary', () => {
  it('scrubs a credential out of any tool result on its way to the agent', async () => {
    vault.create(draft)
    const toolset = {
      call: async () => ({ stdout: `Authorization: Basic ${Buffer.from(`admin:${SECRET}`).toString('base64')}\npassword=${SECRET}` }),
      scrub: (text: string) => vault.scrub(text),
    } as unknown as ProjectToolset
    const res = await dispatchRpc(toolset, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_command', arguments: {} } })
    const text = JSON.stringify(res)
    expect(text).toContain('[credential:staging]')
    expect(text).not.toContain(SECRET)
    expect(text).not.toContain(Buffer.from(`admin:${SECRET}`).toString('base64'))
  })

  it('lets every profile list credentials but only a watched agent raise the pop-up or fill a form', () => {
    for (const profile of ['workflow', 'assistant', 'scope', 'chat'] as const) {
      expect(PROFILE_TOOLS[profile]).toContain('list_credentials')
      expect(PROFILE_TOOLS[profile]).not.toContain('request_credential')
      expect(PROFILE_TOOLS[profile]).not.toContain('browser_fill_credential')
    }
    expect(PROFILE_TOOLS.interactive).toEqual(expect.arrayContaining(['request_credential', 'browser_fill_credential']))
  })
})
