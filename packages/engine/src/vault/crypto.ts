import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { globalLayout } from '@exe/protocol'

/**
 * The environment variable the desktop app hands the unwrapped vault key in
 * (base64). It is the engine's alone: every process the engine spawns has it
 * stripped (see agents/agent-env.ts), or an agent could read it with `env`.
 */
export const VAULT_KEY_ENV = 'EXECUTIONER_VAULT_KEY'

/** A key file the engine can read on its own: the raw key, base64. */
export const RAW_KEY_PREFIX = 'raw1:'
/** A key file wrapped by Electron's safeStorage; only the desktop app can unwrap it. */
export const WRAPPED_KEY_PREFIX = 'safe1:'

const KEY_BYTES = 32
const NONCE_BYTES = 12
const TAG_BYTES = 16
const BLOB_PREFIX = 'v1:'

/**
 * The vault key for this engine process.
 *
 * Under the desktop app it arrives in the environment, unwrapped from the OS
 * keychain by the main process. A standalone engine falls back to a raw key
 * file only its owner can read, creating it on first use. A key file the
 * desktop wrapped cannot be opened without the app, and says so.
 */
export function loadVaultKey(env: NodeJS.ProcessEnv = process.env, path: string = globalLayout.vaultKey()): Buffer {
  const fromEnv = env[VAULT_KEY_ENV]
  if (fromEnv !== undefined && fromEnv !== '') {
    const key = Buffer.from(fromEnv, 'base64')
    if (key.length !== KEY_BYTES) throw new Error('The credential vault key is malformed.')
    return key
  }
  if (existsSync(path)) {
    const text = readFileSync(path, 'utf8').trim()
    if (text.startsWith(WRAPPED_KEY_PREFIX)) {
      throw new Error('The credential vault is locked to the desktop app. Open the engagement in Executioner to use it.')
    }
    if (!text.startsWith(RAW_KEY_PREFIX)) throw new Error('The credential vault key file is not recognised.')
    const key = Buffer.from(text.slice(RAW_KEY_PREFIX.length), 'base64')
    if (key.length !== KEY_BYTES) throw new Error('The credential vault key is malformed.')
    return key
  }
  const key = randomBytes(KEY_BYTES)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, `${RAW_KEY_PREFIX}${key.toString('base64')}\n`, { mode: 0o600 })
  try {
    chmodSync(path, 0o600)
  } catch {
    /* no POSIX permissions here */
  }
  return key
}

let captured: Buffer | undefined
let cached: Buffer | undefined

/**
 * Take the key out of the environment as soon as the engine starts. Everything
 * the engine spawns inherits its environment, so a key left there would be one
 * `env` away from every agent, workflow tool and run_command. Loads nothing
 * from disk, so an engine that never uses the vault never needs a key.
 */
export function captureVaultKey(env: NodeJS.ProcessEnv = process.env): void {
  const value = env[VAULT_KEY_ENV]
  if (value === undefined) return
  delete env[VAULT_KEY_ENV]
  if (value === '') return
  const key = Buffer.from(value, 'base64')
  if (key.length === KEY_BYTES) captured = key
}

/** This engine's vault key: the one captured at start, else the key file. Cached after the first use. */
export function vaultKey(): Buffer {
  cached ??= captured ?? loadVaultKey()
  return cached
}

/** AES-256-GCM with a fresh nonce per value. The blob is `v1:` + base64(nonce | tag | ciphertext). */
export function encryptSecret(key: Buffer, plaintext: string): string {
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return BLOB_PREFIX + Buffer.concat([nonce, cipher.getAuthTag(), body]).toString('base64')
}

export function decryptSecret(key: Buffer, blob: string): string {
  if (!blob.startsWith(BLOB_PREFIX)) throw new Error('This credential was stored in a format this build does not read.')
  const raw = Buffer.from(blob.slice(BLOB_PREFIX.length), 'base64')
  if (raw.length < NONCE_BYTES + TAG_BYTES) throw new Error('This credential is corrupted.')
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, NONCE_BYTES))
  decipher.setAuthTag(raw.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES))
  try {
    return Buffer.concat([decipher.update(raw.subarray(NONCE_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8')
  } catch {
    throw new Error('This credential cannot be decrypted with the current vault key.')
  }
}
