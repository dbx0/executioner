import { execFile, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CredentialRepository, openDatabase } from '@exe/db'
import { loadCertificateAuthority } from './ca.js'
import { CredentialProxy } from './proxy.js'
import { CredentialVault } from './vault.js'

const hasCurl = (() => {
  try {
    execFileSync('curl', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

/**
 * The claim the whole feature rests on, checked with a real tool: an agent
 * runs plain `curl https://host/` with nothing but the environment its terminal
 * was launched with, and the request arrives authenticated while curl's own
 * output never contains the credential.
 */
describe.skipIf(!hasCurl)('curl through the credential proxy', () => {
  const SECRET = 'hunter2-secret'
  let dir: string
  let proxy: CredentialProxy
  let target: https.Server
  let port: number
  let env: NodeJS.ProcessEnv
  const seen: string[] = []

  const curl = (args: string[]): Promise<{ stdout: string; stderr: string; code: number }> =>
    new Promise((resolve) => {
      execFile('curl', ['-sS', '-v', '--max-time', '10', ...args], { env }, (error, stdout, stderr) => {
        resolve({ stdout, stderr, code: error === null ? 0 : Number(error.code ?? 1) })
      })
    })

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'exe-curl-'))
    const ca = loadCertificateAuthority(join(dir, 'ca'))
    const key = randomBytes(32)
    const vault = new CredentialVault({ repo: new CredentialRepository(openDatabase(':memory:')), key: () => key })
    proxy = new CredentialProxy({ vault, ca })
    await proxy.listen()

    // A staging host with a certificate nothing trusts.
    const own = loadCertificateAuthority(join(dir, 'target'))
    target = https.createServer({ SNICallback: (name, cb) => cb(null, own.contextFor(name)) }, (req, res) => {
      seen.push(String(req.headers.authorization ?? ''))
      if (req.headers.authorization === undefined) return void res.writeHead(401, { 'www-authenticate': 'Basic realm="staging"' }).end('denied\n')
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(`welcome, you sent ${req.headers.authorization}\n`)
    })
    target.addContext('localhost', own.contextFor('localhost'))
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve))
    port = (target.address() as AddressInfo).port

    vault.create({ name: 'staging', kind: 'basic', host: `localhost:${String(port)}`, username: 'admin', secret: SECRET, allowInvalidCert: true })
    // NO_PROXY covers localhost for real agents, so the engine is never proxied; the target here is on localhost, so lift it.
    env = { ...process.env, ...proxy.envFor(proxy.issue('s1').token), NO_PROXY: '', no_proxy: '' }
  })

  afterAll(async () => {
    target.close()
    await proxy.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('authenticates a plain request and keeps the value out of everything curl prints', async () => {
    const out = await curl([`https://localhost:${String(port)}/`])
    expect(out.code).toBe(0)
    expect(out.stdout).toContain('welcome, you sent Basic [credential:staging]')
    // The target really received the credential.
    expect(seen.at(-1)).toBe(`Basic ${Buffer.from(`admin:${SECRET}`).toString('base64')}`)
    // Verbose output shows every header curl sent and received: the credential is in none of it.
    const everything = out.stdout + out.stderr
    expect(everything).not.toContain(SECRET)
    expect(everything).not.toContain(Buffer.from(`admin:${SECRET}`).toString('base64'))
  })

  it('goes unauthenticated when the agent bypasses the proxy', async () => {
    const out = await curl(['-k', '--noproxy', '*', `https://localhost:${String(port)}/`])
    expect(out.stdout).toContain('denied')
    expect(seen.at(-1)).toBe('')
  })
})
