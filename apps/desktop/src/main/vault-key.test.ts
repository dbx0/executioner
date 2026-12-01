import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveVaultKey, type KeyWrapper } from './vault-key.js'

/** A stand-in keychain: reversible, and recognisably not the plain key. */
const keychain = (available = true, backend = 'gnome_libsecret'): KeyWrapper => ({
  isEncryptionAvailable: () => available,
  getSelectedStorageBackend: () => backend,
  encryptString: (plain) => Buffer.from(`wrapped(${plain})`),
  decryptString: (encrypted) => {
    const text = encrypted.toString()
    if (!text.startsWith('wrapped(')) throw new Error('not ours')
    return text.slice(8, -1)
  },
})

let dir: string
let path: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'exe-vault-key-'))
  path = join(dir, 'vault.key')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('resolveVaultKey', () => {
  it('creates a 32-byte key, stores it wrapped, and returns the same key next time', () => {
    const key = resolveVaultKey(keychain(), path)
    expect(Buffer.from(key ?? '', 'base64')).toHaveLength(32)
    const stored = readFileSync(path, 'utf8')
    expect(stored.startsWith('safe1:')).toBe(true)
    expect(stored).not.toContain(key)
    expect(resolveVaultKey(keychain(), path)).toBe(key)
  })

  it('stores the key raw when there is no keychain, or only the fixed-password one', () => {
    const key = resolveVaultKey(keychain(false), path)
    expect(readFileSync(path, 'utf8').trim()).toBe(`raw1:${key ?? ''}`)
    rmSync(path)
    resolveVaultKey(keychain(true, 'basic_text'), path)
    expect(readFileSync(path, 'utf8').startsWith('raw1:')).toBe(true)
  })

  it('wraps a raw key once a keychain is available, keeping the key', () => {
    const key = resolveVaultKey(keychain(false), path)
    expect(resolveVaultKey(keychain(), path)).toBe(key)
    expect(readFileSync(path, 'utf8').startsWith('safe1:')).toBe(true)
  })

  it('returns nothing, and overwrites nothing, when a wrapped key cannot be unwrapped', () => {
    writeFileSync(path, `safe1:${Buffer.from('from another keychain').toString('base64')}\n`)
    const before = readFileSync(path, 'utf8')
    expect(resolveVaultKey(keychain(), path)).toBeUndefined()
    expect(readFileSync(path, 'utf8')).toBe(before)
  })
})
